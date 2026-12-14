import { useCallback, useEffect, useId, useRef, useState, type PointerEvent, type TouchEvent } from "react";
import { describeFirestoreError, type PreparedJob, type Session } from "../lib/jobService";
import { JobInputError } from "../lib/jobs";
import {
  cacheClear,
  cacheGet,
  cacheSet,
  controlDelete,
  controlList,
  controlRun,
  controlSave,
  isLegacyLaptop,
  LIST_TTL_MS,
  markLegacyLaptop,
  clearLegacyLaptop,
  UPDATE_LAPTOP_MESSAGE,
  type ControlOutcome,
} from "../lib/control";
import {
  buildDefinition,
  deriveParamKeys,
  initialValues,
  parseWorkflowList,
  prefKey,
  serializeParams,
  toolLabel,
  validateValues,
  WORKFLOW_TOOLS,
  type DraftParam,
  type DraftWorkflow,
  type FormValues,
  type ParamType,
  type WorkflowDef,
} from "../lib/workflows";
import { loadPref, savePref } from "../lib/store";
import { useAppData } from "../state/app";
import { useServices } from "../state/services";
import { go } from "../state/ui";
import { EmptyState, ErrorNote, RiskChip, SkeletonCards } from "./common";
import { Icon } from "./icons";
import { Sheet } from "./Sheet";

const CACHE_KEY = "workflows";

type View =
  | { phase: "loading" }
  | { phase: "ready"; workflows: WorkflowDef[]; skipped: number }
  | { phase: "update_laptop" }
  | { phase: "error"; message: string };

type SheetState =
  | { kind: "run"; def: WorkflowDef }
  | { kind: "menu"; def: WorkflowDef }
  | { kind: "delete"; def: WorkflowDef }
  | { kind: "new" };

interface Notice {
  tone: "ok" | "error" | "info";
  text: string;
}

function describeOutcome(o: Exclude<ControlOutcome, { kind: "ok" }>): string {
  switch (o.kind) {
    case "update_laptop":
      return UPDATE_LAPTOP_MESSAGE;
    case "timeout":
      return "The laptop did not answer in time. Is Ultron running on it?";
    case "error":
      return o.message;
  }
}

// ---------------------------------------------------------------- card

function WorkflowCard({ def, onOpen, onMenu }: { def: WorkflowDef; onOpen: () => void; onMenu: () => void }) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longFired = useRef(false);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  const grants = def.grants.length;
  return (
    <li className="wf-card">
      <button
        type="button"
        className="wf-main"
        onPointerDown={(e: PointerEvent) => {
          if (e.pointerType === "mouse" && e.button !== 0) return;
          longFired.current = false;
          cancel();
          timer.current = setTimeout(() => {
            timer.current = null;
            longFired.current = true;
            onMenu();
          }, 550);
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onContextMenu={(e) => {
          e.preventDefault();
          cancel();
          longFired.current = true;
          onMenu();
        }}
        onClick={() => {
          if (longFired.current) {
            longFired.current = false;
            return;
          }
          onOpen();
        }}
      >
        <span className="wf-ico" aria-hidden="true">
          <Icon name={def.icon} size={22} />
        </span>
        <span className="wf-name">{def.name}</span>
        <span className="wf-desc">{def.description || "No description."}</span>
        <span className="wf-tags">
          <span className="tag">
            <Icon name="lock" size={12} /> {grants === 0 ? "No permissions" : grants === 1 ? "1 permission" : `${grants} permissions`}
          </span>
          {def.mode === "local" && <span className="tag local">Local only</span>}
        </span>
      </button>
      <button type="button" className="wf-more icon-btn" aria-label={`More actions for ${def.name}`} onClick={onMenu}>
        <Icon name="more" size={20} />
      </button>
    </li>
  );
}

// ---------------------------------------------------------------- run sheet

function GrantList({ def }: { def: WorkflowDef }) {
  if (def.grants.length === 0) return <p className="muted small-text">It needs no extra permissions.</p>;
  return (
    <ul className="grants">
      {def.grants.map((g, i) => (
        <li key={`${g.tool}-${i}`} className={g.risk}>
          <div className="grant-head">
            <strong>{toolLabel(g.tool)}</strong>
            <RiskChip risk={g.risk} />
          </div>
          {g.why && <div className="pre-wrap">{g.why}</div>}
          {g.actions && g.actions.length > 0 && <div className="mono muted small-text">{g.actions.join(", ")}</div>}
        </li>
      ))}
    </ul>
  );
}

function RunSheet({ def, online, session, onClose }: { def: WorkflowDef; online: boolean; session: Session; onClose: () => void }) {
  const services = useServices();
  const uid = useId();
  const [values, setValues] = useState<FormValues | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const prepared = useRef<{ key: string; job: PreparedJob } | null>(null);

  useEffect(() => {
    let alive = true;
    loadPref(prefKey(def.id))
      .catch(() => null)
      .then((remembered) => {
        if (alive) setValues(initialValues(def, remembered));
      });
    return () => {
      alive = false;
    };
  }, [def]);

  const run = async () => {
    if (!values || busy) return;
    const errs = validateValues(def, values);
    setErrors(errs);
    const firstBad = def.params.find((p) => errs[p.key]);
    if (firstBad) {
      document.getElementById(`${uid}-${firstBad.key}`)?.focus();
      return;
    }
    setBusy(true);
    setSendError(null);
    try {
      const req = controlRun(def, values);
      const key = JSON.stringify(req.workflow);
      let entry = prepared.current;
      if (!entry || entry.key !== key) {
        entry = { key, job: await services.prepareJob(session, req.text, req.mode, { op: req.op, workflow: req.workflow }) };
        prepared.current = entry;
      }
      await services.sendPreparedJob(session, entry.job);
      void savePref(prefKey(def.id), serializeParams(def, values)).catch(() => undefined);
      go(`/job/${entry.job.jobId}`);
    } catch (e) {
      setSendError(e instanceof JobInputError ? e.message : describeFirestoreError(e));
      setBusy(false);
    }
  };

  return (
    <Sheet
      title={def.name}
      onClose={onClose}
      footer={
        <>
          {!online && <p className="muted small-text">Your laptop is offline. You can run this when it is back.</p>}
          <button type="button" className="btn primary wide" disabled={!online || busy || values === null} onClick={() => void run()}>
            {busy ? "Starting…" : "Run workflow"}
          </button>
        </>
      }
    >
      <div className="wf-sheet-head">
        <span className="wf-ico" aria-hidden="true">
          <Icon name={def.icon} size={22} />
        </span>
        <p className="muted pre-wrap">{def.description || "No description."}</p>
      </div>
      {def.mode === "local" && <p className="small-text"><span className="tag local">Local only</span> This workflow never uses a cloud model.</p>}

      {values === null ? (
        <div className="skel card" aria-busy="true" aria-label="Loading" />
      ) : (
        <form
          className="form wf-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
          noValidate
        >
          {def.params.map((p) => {
            const id = `${uid}-${p.key}`;
            const err = errors[p.key];
            const common = {
              id,
              value: values[p.key] ?? "",
              "aria-invalid": err ? true : undefined,
              "aria-describedby": err ? `${id}-err` : undefined,
              required: p.required,
            };
            const set = (v: string) => setValues({ ...values, [p.key]: v });
            return (
              <div key={p.key} className="field">
                <label htmlFor={id}>
                  {p.label}
                  {p.required ? <span className="req"> · required</span> : <span className="muted"> · optional</span>}
                </label>
                {p.type === "choice" ? (
                  <select {...common} onChange={(e) => set(e.target.value)}>
                    {!p.required && <option value="">—</option>}
                    {p.required && values[p.key] === "" && <option value="">Choose…</option>}
                    {p.choices.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    {...common}
                    type="text"
                    inputMode={p.type === "number" ? "decimal" : "text"}
                    placeholder={p.type === "folder" ? "C:\\Users\\you\\Documents" : undefined}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => set(e.target.value)}
                  />
                )}
                {err && (
                  <p className="field-error" id={`${id}-err`} role="alert">
                    {err}
                  </p>
                )}
              </div>
            );
          })}
          <button type="submit" className="sr-only" tabIndex={-1}>Run</button>
        </form>
      )}

      <h3 className="mini-title">What it will be allowed to do</h3>
      <GrantList def={def} />
      <p className="muted small-text">You will be asked once, on this phone, before it starts. Nothing runs until you approve.</p>
      {sendError && <ErrorNote>{sendError}</ErrorNote>}
    </Sheet>
  );
}

// ---------------------------------------------------------------- menu / delete

function MenuSheet({ def, onRun, onDelete, onClose }: { def: WorkflowDef; onRun: () => void; onDelete: () => void; onClose: () => void }) {
  return (
    <Sheet title={def.name} onClose={onClose}>
      <div className="stack-list">
        <button type="button" className="btn" onClick={onRun}>
          <Icon name="play" size={16} /> Run…
        </button>
        <button type="button" className="btn danger-outline wide" onClick={onDelete}>
          <Icon name="trash" size={16} /> Delete workflow
        </button>
      </div>
    </Sheet>
  );
}

function DeleteSheet({
  def,
  remove,
  onDone,
  onClose,
}: {
  def: WorkflowDef;
  remove: (hooks: { onNeedsApproval: () => void }) => Promise<ControlOutcome>;
  onDone: () => void;
  onClose: () => void;
}) {
  const [stage, setStage] = useState<"confirm" | "sending" | "waiting">("confirm");
  const [error, setError] = useState<string | null>(null);
  const go2 = async () => {
    setStage("sending");
    setError(null);
    const o = await remove({ onNeedsApproval: () => setStage("waiting") });
    if (o.kind === "ok") {
      onDone();
    } else {
      setError(describeOutcome(o));
      setStage("confirm");
    }
  };
  return (
    <Sheet
      title="Delete workflow?"
      onClose={onClose}
      footer={
        stage === "confirm" ? (
          <div className="row">
            <button type="button" className="btn" onClick={onClose}>Keep it</button>
            <button type="button" className="btn danger-outline" onClick={() => void go2()}>Delete</button>
          </div>
        ) : (
          <button type="button" className="btn" onClick={onClose}>Close</button>
        )
      }
    >
      <p>
        <strong>{def.name}</strong> will be removed from your laptop.
      </p>
      {stage === "confirm" && <p className="muted small-text">You will be asked to approve this on the Approvals tab.</p>}
      {stage === "sending" && <p className="muted" role="status">Sending to your laptop…</p>}
      {stage === "waiting" && (
        <p role="status">
          Waiting for your approval. <a href="#/approvals" onClick={onClose}>Open Approvals</a>
        </p>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
    </Sheet>
  );
}

// ---------------------------------------------------------------- new workflow

const EMPTY_PARAM: DraftParam = { label: "", type: "text", required: true, choices: "" };

function NewWorkflowSheet({
  existingIds,
  save,
  onSaved,
  onClose,
  online,
}: {
  existingIds: ReadonlySet<string>;
  save: (def: Record<string, unknown>, hooks: { onNeedsApproval: () => void }) => Promise<ControlOutcome>;
  onSaved: (name: string) => void;
  onClose: () => void;
  online: boolean;
}) {
  const uid = useId();
  const [draft, setDraft] = useState<DraftWorkflow>({ name: "", description: "", params: [], prompt: "", tools: [], mode: "auto" });
  const [problems, setProblems] = useState<string[]>([]);
  const [stage, setStage] = useState<"edit" | "sending" | "waiting">("edit");
  const [serverError, setServerError] = useState<string | null>(null);
  const keys = deriveParamKeys(draft.params.map((p) => p.label.trim()));

  const patch = (p: Partial<DraftWorkflow>) => setDraft((d) => ({ ...d, ...p }));
  const patchParam = (i: number, p: Partial<DraftParam>) => setDraft((d) => ({ ...d, params: d.params.map((x, j) => (j === i ? { ...x, ...p } : x)) }));

  const submit = async () => {
    const built = buildDefinition(draft, existingIds);
    if (!built.ok) {
      setProblems(built.errors);
      return;
    }
    setProblems([]);
    setServerError(null);
    setStage("sending");
    const o = await save(built.definition, { onNeedsApproval: () => setStage("waiting") });
    if (o.kind === "ok") {
      onSaved(String(built.definition.name));
    } else {
      setServerError(describeOutcome(o));
      setStage("edit");
    }
  };

  const busy = stage !== "edit";
  return (
    <Sheet
      title="New workflow"
      onClose={onClose}
      footer={
        <>
          {stage === "waiting" && (
            <p role="status" className="small-text">
              Waiting for your approval. <a href="#/approvals" onClick={onClose}>Open Approvals</a>
            </p>
          )}
          {!online && <p className="muted small-text">Your laptop is offline. Saving needs it online.</p>}
          <button type="button" className="btn primary wide" disabled={busy || !online} onClick={() => void submit()}>
            {stage === "sending" ? "Sending…" : stage === "waiting" ? "Waiting for approval…" : "Save workflow"}
          </button>
        </>
      }
    >
      <form className="form wf-form" onSubmit={(e) => e.preventDefault()} noValidate>
        <div className="field">
          <label htmlFor={`${uid}-name`}>Name</label>
          <input id={`${uid}-name`} type="text" maxLength={80} value={draft.name} disabled={busy} onChange={(e) => patch({ name: e.target.value })} placeholder="e.g. Weekly report" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-desc`}>Description <span className="muted">· optional</span></label>
          <input id={`${uid}-desc`} type="text" maxLength={400} value={draft.description} disabled={busy} onChange={(e) => patch({ description: e.target.value })} />
        </div>

        <fieldset className="fieldset" disabled={busy}>
          <legend>Fields you fill in each time</legend>
          {draft.params.length === 0 && <p className="muted small-text">None yet. Add one if the workflow needs a web address, a folder, a number…</p>}
          {draft.params.map((p, i) => (
            <div key={i} className="param-row">
              <div className="param-top">
                <input aria-label={`Field ${i + 1} label`} type="text" maxLength={120} placeholder="Label, e.g. Folder" value={p.label} onChange={(e) => patchParam(i, { label: e.target.value })} />
                <button type="button" className="icon-btn" aria-label={`Remove field ${i + 1}`} onClick={() => setDraft((d) => ({ ...d, params: d.params.filter((_, j) => j !== i) }))}>
                  <Icon name="trash" size={18} />
                </button>
              </div>
              <div className="param-bottom">
                <select aria-label={`Field ${i + 1} type`} value={p.type} onChange={(e) => patchParam(i, { type: e.target.value as ParamType })}>
                  <option value="text">Text</option>
                  <option value="folder">Folder</option>
                  <option value="number">Number</option>
                  <option value="choice">Choice</option>
                </select>
                <label className="check">
                  <input type="checkbox" checked={p.required} onChange={(e) => patchParam(i, { required: e.target.checked })} /> Required
                </label>
                {p.label.trim() && <code className="key">{`{{${keys[i] ?? ""}}}`}</code>}
              </div>
              {p.type === "choice" && (
                <input aria-label={`Field ${i + 1} options`} type="text" placeholder="Options, separated by commas" value={p.choices} onChange={(e) => patchParam(i, { choices: e.target.value })} />
              )}
            </div>
          ))}
          {draft.params.length < 20 && (
            <button type="button" className="btn small" onClick={() => setDraft((d) => ({ ...d, params: [...d.params, { ...EMPTY_PARAM }] }))}>
              <Icon name="plus" size={16} /> Add field
            </button>
          )}
        </fieldset>

        <div className="field">
          <label htmlFor={`${uid}-prompt`}>What should Ultron do?</label>
          <textarea id={`${uid}-prompt`} rows={5} maxLength={4000} value={draft.prompt} disabled={busy} onChange={(e) => patch({ prompt: e.target.value })} placeholder="Write it like a task for an assistant. Put a field's value in with {{key}}." />
          {keys.some(Boolean) && (
            <div className="insert-row">
              {keys.map((k, i) =>
                draft.params[i]?.label.trim() ? (
                  <button key={k} type="button" className="tag btn-tag" disabled={busy} onClick={() => patch({ prompt: `${draft.prompt}${draft.prompt && !/\s$/.test(draft.prompt) ? " " : ""}{{${k}}}` })}>
                    + {`{{${k}}}`}
                  </button>
                ) : null,
              )}
            </div>
          )}
        </div>

        <fieldset className="fieldset" disabled={busy}>
          <legend>Tools it may use</legend>
          {WORKFLOW_TOOLS.map((t) => (
            <label key={t.id} className="check tool-check">
              <input
                type="checkbox"
                checked={draft.tools.includes(t.id)}
                onChange={(e) => patch({ tools: e.target.checked ? [...draft.tools, t.id] : draft.tools.filter((x) => x !== t.id) })}
              />
              <span>
                {t.label}
                <span className="muted small-text">{t.grant ? " — you approve it once when it starts" : " — no approval needed"}</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="field">
          <span className="label-like" id={`${uid}-mode`}>Model</span>
          <div className="seg" role="radiogroup" aria-labelledby={`${uid}-mode`}>
            <button type="button" role="radio" aria-checked={draft.mode === "auto"} className={draft.mode === "auto" ? "on" : ""} disabled={busy} onClick={() => patch({ mode: "auto" })}>Auto</button>
            <button type="button" role="radio" aria-checked={draft.mode === "local"} className={draft.mode === "local" ? "on" : ""} disabled={busy} onClick={() => patch({ mode: "local" })}>Local only</button>
          </div>
        </div>
      </form>
      {problems.length > 0 && (
        <ul className="problems" role="alert">
          {problems.map((p) => (
            <li key={p} className="error-text">{p}</li>
          ))}
        </ul>
      )}
      {serverError && <ErrorNote>{serverError}</ErrorNote>}
      <p className="muted small-text">Saving is a change on your laptop, so it asks for your approval on this phone first.</p>
    </Sheet>
  );
}

// ---------------------------------------------------------------- page

export function Workflows({ session }: { session: Session }) {
  const services = useServices();
  const { laptop } = useAppData();
  const online = laptop.kind === "online";
  const offline = laptop.kind === "offline" || laptop.kind === "core_down";
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const [view, setView] = useState<View>(() => {
    const hit = cacheGet<{ workflows: WorkflowDef[]; skipped: number }>(CACHE_KEY, LIST_TTL_MS, Date.now());
    return hit ? { phase: "ready", ...hit } : { phase: "loading" };
  });
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [pull, setPull] = useState(0);
  const inflight = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  const load = useCallback(
    async (force: boolean) => {
      if (inflight.current) return;
      const t = Date.now();
      if (!force) {
        const hit = cacheGet<{ workflows: WorkflowDef[]; skipped: number }>(CACHE_KEY, LIST_TTL_MS, t);
        if (hit) {
          setView({ phase: "ready", ...hit });
          return;
        }
        if (isLegacyLaptop(t)) {
          setView({ phase: "update_laptop" });
          return;
        }
      } else {
        clearLegacyLaptop();
      }
      if (!onlineRef.current) return;
      inflight.current = true;
      setRefreshing(true);
      const o = await services.runControl(session, controlList());
      inflight.current = false;
      setRefreshing(false);
      let failure: View | null = null;
      if (o.kind === "ok") {
        const parsed = parseWorkflowList(o.data);
        if (parsed.ok) {
          const value = { workflows: parsed.workflows, skipped: parsed.skipped };
          cacheSet(CACHE_KEY, value, Date.now());
          clearLegacyLaptop();
          setView({ phase: "ready", ...value });
          return;
        }
        if (parsed.reason === "missing") {
          markLegacyLaptop(Date.now());
          failure = { phase: "update_laptop" };
        } else {
          failure = { phase: "error", message: parsed.reason === "too_large" ? "The laptop sent a list that is too large for the phone." : "The laptop sent a list this phone cannot read." };
        }
      } else if (o.kind === "update_laptop") {
        markLegacyLaptop(Date.now());
        failure = { phase: "update_laptop" };
      } else {
        failure = { phase: "error", message: describeOutcome(o) };
      }
      if (viewRef.current.phase === "ready") setNotice({ tone: "error", text: failure.phase === "error" ? failure.message : UPDATE_LAPTOP_MESSAGE });
      else setView(failure);
    },
    [services, session],
  );

  useEffect(() => {
    void load(false);
  }, [load, online]);

  const save = useCallback(
    (def: Record<string, unknown>, hooks: { onNeedsApproval: () => void }) =>
      services.runControl(session, controlSave(def), hooks).then((o) => {
        cacheClear(CACHE_KEY);
        return o;
      }),
    [services, session],
  );
  const remove = useCallback(
    (def: WorkflowDef) => (hooks: { onNeedsApproval: () => void }) =>
      services.runControl(session, controlDelete(def.id), hooks).then((o) => {
        cacheClear(CACHE_KEY);
        return o;
      }),
    [services, session],
  );

  const refreshNow = () => {
    setNotice(null);
    void load(true);
  };

  // Pull to refresh (touch): only when already at the top of the page.
  const pullStart = useRef<number | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    pullStart.current = window.scrollY <= 0 && !sheet ? (e.touches[0]?.clientY ?? null) : null;
  };
  const onTouchMove = (e: TouchEvent) => {
    if (pullStart.current === null) return;
    const dy = (e.touches[0]?.clientY ?? 0) - pullStart.current;
    setPull(dy > 0 ? Math.min(dy, 90) : 0);
  };
  const onTouchEnd = () => {
    if (pullStart.current !== null && pull >= 64) refreshNow();
    pullStart.current = null;
    setPull(0);
  };

  const workflows = view.phase === "ready" ? view.workflows : [];
  const existingIds = new Set(workflows.map((w) => w.id));

  return (
    <main className="screen" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
      <div className={`pull${pull >= 64 ? " ready" : ""}`} style={{ height: pull }} aria-hidden="true">
        {pull > 8 && <Icon name="refresh" size={18} />}
      </div>
      <div className="row between">
        <h1>Workflows</h1>
        <div className="row">
          <button type="button" className="icon-btn" aria-label="Refresh workflows" disabled={!online || refreshing} onClick={refreshNow}>
            <Icon name="refresh" size={20} className={refreshing ? "spin" : ""} />
          </button>
          <button type="button" className="btn small primary" disabled={!online || view.phase === "update_laptop"} onClick={() => setSheet({ kind: "new" })}>
            <Icon name="plus" size={16} /> New
          </button>
        </div>
      </div>
      <p className="muted small-text">Saved, repeatable tasks. You approve a workflow once when it starts.</p>

      {notice && (
        <p className={notice.tone === "error" ? "error-text" : notice.tone === "ok" ? "ok-text" : "muted"} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </p>
      )}

      {view.phase === "loading" && offline && (
        <EmptyState icon="laptop" title="Your laptop is offline">
          Workflows live on your laptop, so they load — and run — when it is online.
        </EmptyState>
      )}
      {view.phase === "loading" && !offline && <SkeletonCards count={4} tall />}
      {view.phase === "update_laptop" && (
        <EmptyState
          icon="info"
          title="Update Ultron on the laptop"
          action={<button type="button" className="btn small" disabled={!online} onClick={refreshNow}>Try again</button>}
        >
          This laptop runs an older Ultron that does not know workflows yet. Update it, restart Ultron, then try again.
        </EmptyState>
      )}
      {view.phase === "error" && (
        <EmptyState
          icon="danger"
          title="Could not load workflows"
          action={<button type="button" className="btn small" disabled={!online} onClick={refreshNow}>Try again</button>}
        >
          {view.message}
        </EmptyState>
      )}
      {view.phase === "ready" && offline && (
        <p className="muted small-text" role="status">Your laptop is offline: showing the last list. Running needs it online.</p>
      )}
      {view.phase === "ready" && view.workflows.length === 0 && (
        <EmptyState
          icon="workflows"
          title="No workflows yet"
          action={<button type="button" className="btn small primary" disabled={!online} onClick={() => setSheet({ kind: "new" })}>New workflow</button>}
        >
          A workflow is a saved task with fields you fill in each time. Create one here, or copy a .json file into the workflows folder next to Ultron on your laptop (see docs/WORKFLOWS.md), then pull down to refresh.
        </EmptyState>
      )}
      {view.phase === "ready" && view.workflows.length > 0 && (
        <ul className="wf-grid">
          {view.workflows.map((w) => (
            <WorkflowCard key={w.id} def={w} onOpen={() => setSheet({ kind: "run", def: w })} onMenu={() => setSheet({ kind: "menu", def: w })} />
          ))}
        </ul>
      )}
      {view.phase === "ready" && view.skipped > 0 && (
        <p className="muted small-text">{view.skipped} workflow{view.skipped === 1 ? " was" : "s were"} hidden because the phone could not read {view.skipped === 1 ? "it" : "them"}.</p>
      )}

      {sheet?.kind === "run" && <RunSheet def={sheet.def} online={online} session={session} onClose={() => setSheet(null)} />}
      {sheet?.kind === "menu" && (
        <MenuSheet
          def={sheet.def}
          onClose={() => setSheet(null)}
          onRun={() => setSheet({ kind: "run", def: sheet.def })}
          onDelete={() => setSheet({ kind: "delete", def: sheet.def })}
        />
      )}
      {sheet?.kind === "delete" && (
        <DeleteSheet
          def={sheet.def}
          remove={remove(sheet.def)}
          onClose={() => setSheet(null)}
          onDone={() => {
            setSheet(null);
            setNotice({ tone: "ok", text: `Deleted “${sheet.def.name}”.` });
            void load(true);
          }}
        />
      )}
      {sheet?.kind === "new" && (
        <NewWorkflowSheet
          existingIds={existingIds}
          online={online}
          save={save}
          onClose={() => setSheet(null)}
          onSaved={(name) => {
            setSheet(null);
            setNotice({ tone: "ok", text: `Saved “${name}”.` });
            void load(true);
          }}
        />
      )}
    </main>
  );
}
