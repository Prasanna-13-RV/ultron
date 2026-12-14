// Workflow definitions as the laptop returns them (contract section 2), the form the phone generates from
// them, and the small "New workflow" builder. Pure: no Firebase / React. Everything that comes from the
// laptop is treated as untrusted text and re-validated here.
import { WORKFLOW_ID_RE, type Grant, type Mode } from "./jobs";

export const WORKFLOW_ICONS = ["table", "globe", "mail", "file", "chart", "tool", "clock"] as const;
export type WorkflowIcon = (typeof WORKFLOW_ICONS)[number];
export const PARAM_TYPES = ["text", "folder", "number", "choice"] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

export const MAX_WORKFLOWS = 50;
export const MAX_LIST_JSON_CHARS = 64_000;
export const MAX_VALUE_CHARS = 2000;
const MAX_PARAMS = 20;
const MAX_CHOICES = 50;
const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

export interface WorkflowParam {
  key: string;
  label: string;
  type: ParamType;
  required: boolean;
  default: string;
  choices: string[];
}

export interface WorkflowDef {
  id: string;
  name: string;
  description: string;
  icon: WorkflowIcon;
  params: WorkflowParam[];
  prompt: string;
  tools: string[];
  grants: Grant[];
  mode: Mode;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clip(v: unknown, max: number): string | null {
  return typeof v === "string" ? v.slice(0, max) : null;
}

function parseParam(v: unknown): WorkflowParam | null {
  if (!isObj(v)) return null;
  const key = typeof v.key === "string" ? v.key : "";
  if (!PARAM_KEY_RE.test(key)) return null;
  let type: ParamType = (PARAM_TYPES as readonly string[]).includes(v.type as string) ? (v.type as ParamType) : "text";
  const choices = Array.isArray(v.choices)
    ? v.choices.filter((c): c is string => typeof c === "string" && c.length > 0 && c.length <= 200).slice(0, MAX_CHOICES)
    : [];
  if (type === "choice" && choices.length === 0) type = "text";
  const rawDefault = typeof v.default === "number" && Number.isFinite(v.default) ? String(v.default) : clip(v.default, MAX_VALUE_CHARS);
  return {
    key,
    label: (clip(v.label, 120) ?? "").trim() || key,
    type,
    required: v.required === true,
    default: rawDefault ?? "",
    choices: type === "choice" ? choices : [],
  };
}

function parseGrant(v: unknown): Grant | null {
  if (!isObj(v)) return null;
  const tool = clip(v.tool, 80);
  if (!tool || (v.risk !== "write" && v.risk !== "danger")) return null;
  const g: Grant = { tool, risk: v.risk };
  if (Array.isArray(v.actions)) g.actions = v.actions.filter((a): a is string => typeof a === "string").slice(0, 40);
  const why = clip(v.why, 300);
  if (why) g.why = why;
  return g;
}

/** One workflow definition, or null when it is not usable. Unknown fields are ignored. */
export function parseWorkflow(v: unknown): WorkflowDef | null {
  if (!isObj(v)) return null;
  const id = typeof v.id === "string" ? v.id : "";
  if (!WORKFLOW_ID_RE.test(id)) return null;
  const name = (clip(v.name, 80) ?? "").trim();
  if (!name) return null;
  // A grant we cannot read would be approved blindly later, so a workflow with a broken grant is dropped.
  const rawGrants = Array.isArray(v.grants) ? v.grants.slice(0, 30) : [];
  const grants = rawGrants.map(parseGrant);
  if (grants.some((g) => g === null)) return null;
  const params = (Array.isArray(v.params) ? v.params.slice(0, MAX_PARAMS) : []).map(parseParam);
  if (params.some((p) => p === null)) return null;
  const keys = new Set((params as WorkflowParam[]).map((p) => p.key));
  if (keys.size !== params.length) return null;
  return {
    id,
    name,
    description: clip(v.description, 400) ?? "",
    icon: (WORKFLOW_ICONS as readonly string[]).includes(v.icon as string) ? (v.icon as WorkflowIcon) : "tool",
    params: params as WorkflowParam[],
    prompt: clip(v.prompt, 8000) ?? "",
    tools: Array.isArray(v.tools) ? v.tools.filter((t): t is string => typeof t === "string").slice(0, 40) : [],
    grants: grants as Grant[],
    mode: v.mode === "local" ? "local" : "auto",
  };
}

export type WorkflowListParse =
  | { ok: true; workflows: WorkflowDef[]; skipped: number }
  | { ok: false; reason: "missing" | "malformed" | "too_large" };

/** Reads `data` of the `workflow.list` result. "missing" means the laptop did not understand the op. */
export function parseWorkflowList(data: unknown): WorkflowListParse {
  if (!isObj(data)) return { ok: false, reason: "missing" };
  if (!("workflows" in data)) return { ok: false, reason: "missing" };
  let size = 0;
  try {
    size = JSON.stringify(data).length;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (size > MAX_LIST_JSON_CHARS) return { ok: false, reason: "too_large" };
  if (!Array.isArray(data.workflows)) return { ok: false, reason: "malformed" };
  const seen = new Set<string>();
  const workflows: WorkflowDef[] = [];
  let skipped = 0;
  for (const raw of data.workflows.slice(0, MAX_WORKFLOWS)) {
    const wf = parseWorkflow(raw);
    if (!wf || seen.has(wf.id)) {
      skipped += 1;
      continue;
    }
    seen.add(wf.id);
    workflows.push(wf);
  }
  skipped += Math.max(0, data.workflows.length - MAX_WORKFLOWS);
  workflows.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, workflows, skipped };
}

// ---------------------------------------------------------------- run form

export type FormValues = Record<string, string>;

export function initialValues(def: WorkflowDef, remembered?: FormValues | null): FormValues {
  const out: FormValues = {};
  for (const p of def.params) {
    const last = remembered?.[p.key];
    const usable = typeof last === "string" && (p.type !== "choice" || p.choices.includes(last));
    out[p.key] = usable ? last : p.default;
  }
  return out;
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;

/** key -> message; empty object means valid. */
export function validateValues(def: WorkflowDef, values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const p of def.params) {
    const v = (values[p.key] ?? "").trim();
    if (v === "") {
      if (p.required) errors[p.key] = "This is required.";
      continue;
    }
    if (v.length > MAX_VALUE_CHARS) errors[p.key] = `Keep this under ${MAX_VALUE_CHARS} characters.`;
    else if (p.type === "number" && !NUMBER_RE.test(v)) errors[p.key] = "Enter a number.";
    else if (p.type === "choice" && !p.choices.includes(v)) errors[p.key] = "Pick one of the options.";
  }
  return errors;
}

/** Values exactly as sent in `workflow.params`: every declared key, trimmed text. */
export function serializeParams(def: WorkflowDef, values: FormValues): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of def.params) out[p.key] = (values[p.key] ?? "").trim();
  return out;
}

export function runLabel(def: WorkflowDef): string {
  return `workflow: ${def.name}`.slice(0, 200);
}

export function prefKey(id: string): string {
  return `wf:${id}`;
}

// ---------------------------------------------------------------- "New workflow"

export interface ToolOption {
  id: string;
  label: string;
  /** Risk of the grant created when ticked; null = needs no approval (read-only / hand-off). */
  grant: "write" | null;
  why: string;
  icon: WorkflowIcon;
}

// Deliberately excludes tools that act as you (send_message, computer_control, run code): a workflow written
// from a phone cannot grant them.
export const WORKFLOW_TOOLS: readonly ToolOption[] = [
  { id: "web_search", label: "Search the web", grant: null, why: "", icon: "globe" },
  { id: "web_session", label: "Browse websites", grant: "write", why: "Open and read web pages", icon: "globe" },
  { id: "browser_control", label: "Control the browser", grant: "write", why: "Use your browser", icon: "globe" },
  { id: "file_controller", label: "Read and organise files", grant: "write", why: "Work with files on this laptop", icon: "file" },
  { id: "file_processor", label: "Read documents", grant: "write", why: "Read and analyse documents", icon: "file" },
  { id: "excel_writer", label: "Create Excel files", grant: "write", why: "Create the Excel file", icon: "table" },
  { id: "request_user_action", label: "Ask me to help on the laptop", grant: null, why: "", icon: "tool" },
];

const OTHER_TOOL_LABELS: Record<string, string> = {
  send_message: "Send messages",
  computer_control: "Control the computer",
  computer_settings: "Change computer settings",
  code_helper: "Run code",
  dev_agent: "Developer agent",
  copilot_code: "Edit code",
  web_search: "Search the web",
};

/** Plain-words name for a tool id; unknown tools are shown as their id with spaces. */
export function toolLabel(id: string): string {
  const known = WORKFLOW_TOOLS.find((t) => t.id === id)?.label ?? OTHER_TOOL_LABELS[id];
  return known ?? id.replace(/_/g, " ");
}

export interface DraftParam {
  label: string;
  type: ParamType;
  required: boolean;
  /** comma separated, only for type "choice" */
  choices: string;
}

export interface DraftWorkflow {
  name: string;
  description: string;
  params: DraftParam[];
  prompt: string;
  tools: string[];
  mode: Mode;
}

export function slug(text: string, sep: "-" | "_", max: number): string {
  const s = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(`^${sep}+|${sep}+$`, "g"), "");
  return s.slice(0, max).replace(new RegExp(`${sep}+$`, "g"), "");
}

/** Keys for the draft's fields, in order: derived from the labels, unique, valid identifiers. */
export function deriveParamKeys(labels: readonly string[]): string[] {
  const used = new Set<string>();
  return labels.map((label, i) => {
    let key = slug(label, "_", 30) || `field_${i + 1}`;
    if (/^[0-9]/.test(key)) key = `f_${key}`;
    for (let n = 2; used.has(key); n++) key = `${key.replace(/_\d+$/, "")}_${n}`;
    used.add(key);
    return key;
  });
}

function uniqueId(base: string, existing: ReadonlySet<string>): string {
  if (!existing.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, 40 - suffix.length) + suffix;
    if (!existing.has(candidate)) return candidate;
  }
  return base;
}

export type DraftResult = { ok: true; definition: Record<string, unknown>; id: string } | { ok: false; errors: string[] };

export function buildDefinition(draft: DraftWorkflow, existingIds: ReadonlySet<string> = new Set()): DraftResult {
  const errors: string[] = [];
  const name = draft.name.trim();
  if (name.length < 2) errors.push("Give the workflow a name.");
  if (name.length > 80) errors.push("The name is too long (80 characters max).");
  const base = slug(name, "-", 40);
  if (name.length >= 2 && base.length < 3) errors.push("The name needs at least 3 letters or digits.");
  const id = base.length >= 3 ? uniqueId(base, existingIds) : "";

  const prompt = draft.prompt.trim();
  if (!prompt) errors.push("Write what Ultron should do.");
  if (prompt.length > 4000) errors.push("The instructions are too long (4000 characters max).");
  if (draft.params.length > MAX_PARAMS) errors.push(`At most ${MAX_PARAMS} fields.`);

  const params: Array<Record<string, unknown>> = [];
  const usedKeys = new Set<string>();
  const keys = deriveParamKeys(draft.params.slice(0, MAX_PARAMS).map((p) => p.label.trim()));
  draft.params.slice(0, MAX_PARAMS).forEach((p, i) => {
    const label = p.label.trim();
    if (!label) {
      errors.push(`Field ${i + 1} needs a label.`);
      return;
    }
    const key = keys[i] ?? `field_${i + 1}`;
    usedKeys.add(key);
    const choices = p.type === "choice" ? p.choices.split(",").map((c) => c.trim()).filter(Boolean).slice(0, MAX_CHOICES) : [];
    if (p.type === "choice" && choices.length < 2) errors.push(`"${label}" needs at least two options, separated by commas.`);
    params.push({ key, label: label.slice(0, 120), type: p.type, required: p.required, default: "", choices });
  });
  for (const m of prompt.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
    if (!usedKeys.has(m[1] ?? "")) errors.push(`The instructions use {{${m[1]}}} but there is no field with that name.`);
  }

  const picked = WORKFLOW_TOOLS.filter((t) => draft.tools.includes(t.id));
  if (picked.length === 0) errors.push("Pick at least one tool.");
  if (draft.mode !== "auto" && draft.mode !== "local") errors.push("Unknown mode.");
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };

  const icon = picked.some((t) => t.id === "excel_writer") ? "table" : picked[0]?.icon ?? "tool";
  return {
    ok: true,
    id,
    definition: {
      id,
      name,
      description: draft.description.trim().slice(0, 400),
      icon,
      params,
      prompt,
      tools: picked.map((t) => t.id),
      grants: picked.filter((t) => t.grant).map((t) => ({ tool: t.id, risk: t.grant, why: t.why })),
      mode: draft.mode,
      schedule: null,
    },
  };
}
