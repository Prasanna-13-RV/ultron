// Dev-only preview: renders every screen with fake data (no Firebase, no sign-in) so the UI can be reviewed.
// Open  http://127.0.0.1:5199/?preview=1#/approvals   (scene=empty | offline | legacy | paused). Not part of production builds.
import { StrictMode, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { AppDataContext, type AppData } from "../state/app";
import { ServicesContext, type Services } from "../state/services";
import { useNow, useRoute } from "../state/ui";
import { buildActivity, buildInbox } from "../lib/inbox";
import { computeLaptopStatus } from "../lib/status";
import { parseApprovalRequest, type ApprovalRequest, type CommandInfo, type DecodedEvent, type JobSummary } from "../lib/jobs";
import type { ControlOutcome } from "../lib/control";
import type { DerivedKeys } from "../lib/crypto";
import { ShellLayout } from "../ui/Shell";
import "../styles.css";

const scene = new URLSearchParams(window.location.search).get("scene") ?? "default";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rid = (n: number) => `PREVIEWPREVIEWPREV${String(n).padStart(4, "0")}`;

const WORKFLOWS = [
  {
    id: "defects-to-excel",
    name: "Defects → Excel",
    description: "Open the ticket list, copy every open defect into a new Excel sheet.",
    icon: "table",
    params: [
      { key: "url", label: "Ticket list address", type: "text", required: true, default: "" },
      { key: "folder", label: "Save the file in", type: "folder", required: false, default: "C:\\Reports" },
      { key: "limit", label: "How many tickets", type: "number", required: false, default: "50" },
      { key: "fmt", label: "Format", type: "choice", required: true, default: "xlsx", choices: ["xlsx", "csv"] },
    ],
    prompt: "…",
    tools: ["web_session", "excel_writer"],
    grants: [
      { tool: "web_session", actions: ["open", "read", "click", "scroll", "type"], risk: "write", why: "Browse the ticket site" },
      { tool: "excel_writer", risk: "write", why: "Create the Excel file" },
    ],
    mode: "auto",
  },
  { id: "inbox-digest", name: "Inbox digest", description: "Summarise today's unread mail into five lines.", icon: "mail", params: [], prompt: "…", tools: [], grants: [], mode: "local" },
  {
    id: "clean-downloads",
    name: "Clean Downloads",
    description: "Move old installers and duplicates out of Downloads.",
    icon: "file",
    params: [{ key: "days", label: "Older than (days)", type: "number", required: true, default: "30" }],
    prompt: "…",
    tools: ["file_controller"],
    grants: [{ tool: "file_controller", actions: ["move", "delete"], risk: "danger", why: "Delete files you confirm" }],
    mode: "auto",
  },
  { id: "daily-standup", name: "Daily stand-up notes", description: "", icon: "clock", params: [], prompt: "…", tools: [], grants: [], mode: "auto" },
];

function fixtures(now: number): AppData {
  const mkJob = (n: number, state: JobSummary["state"], ago: number): JobSummary => ({ id: rid(n), state, createdAt: now - ago, deviceId: "d", env: null, cancelRequested: false, errorCode: null });
  const empty = scene === "empty";
  const jobs = empty
    ? []
    : [
        mkJob(1, "awaiting_approval", 60_000),
        mkJob(2, "awaiting_approval", 2 * 60_000),
        mkJob(3, "awaiting_approval", 3 * 60_000),
        mkJob(4, "awaiting_approval", 5 * 60_000),
        mkJob(5, "done", 3_600_000),
        mkJob(6, "failed", 7_200_000),
      ];
  const texts = [
    "Organise the Downloads folder: move installers to D:\\Installers and delete duplicates",
    "workflow: Defects → Excel",
    "Wait for me to sign in to the portal, then download last month's invoice",
    "Summarise the unread mail from today",
    "Find the five largest files on C: and list them",
    "Rename the holiday photos by date",
  ];
  const commands = new Map<string, CommandInfo | null>(jobs.map((j, i) => [j.id, { text: texts[i] ?? "task", op: i === 1 ? "workflow.run" : "run" }]));

  const mk = (over: Record<string, unknown>) => parseApprovalRequest({ tool: "file_controller", risk: "write", summary: "", details: "", expiresAt: now + 4 * 60_000, ...over }) as ApprovalRequest;
  const ev = (seq: number, request: ApprovalRequest, at: number): DecodedEvent => ({ ok: true, id: String(seq).padStart(6, "0"), seq, at, kind: "approval_request", request });
  const feeds = new Map<string, { events: DecodedEvent[]; responses: Map<string, "approve" | "deny"> }>();
  const prog = (seq: number, kind: "progress" | "tool", text: string, at: number): DecodedEvent => ({ ok: true, id: String(seq).padStart(6, "0"), seq, at, kind, text });
  if (!empty) {
    feeds.set(rid(1), { events: [prog(1, "progress", "Found 214 files. 12 are installers.", now - 70_000), ev(2, mk({ approvalId: rid(101), summary: "Move 12 installers to D:\\Installers", details: "mv C:\\Users\\me\\Downloads\\setup-1.exe D:\\Installers\\\nmv C:\\Users\\me\\Downloads\\setup-2.exe D:\\Installers\\\n… 10 more", scopes: ["once", "job"], step: { n: 2, of: 4, title: "Move files" } }), now - 60_000)], responses: new Map() });
    feeds.set(rid(2), { events: [ev(1, mk({ approvalId: rid(102), type: "workflow_start", tool: "workflow", summary: "Defects → Excel\nurl = https://tickets.example/open", details: "", scopes: ["once"], grants: WORKFLOWS[0]!.grants, expiresAt: now + 2 * 60_000 + 30_000 }), now - 120_000)], responses: new Map() });
    feeds.set(rid(3), { events: [ev(1, mk({ approvalId: rid(103), type: "handoff", tool: "request_user_action", summary: "Please sign in to the invoice portal in the browser window I opened, then tap Continue.", expiresAt: now + 4 * 60_000 + 20_000 }), now - 180_000)], responses: new Map() });
    feeds.set(rid(4), {
      events: [
        prog(1, "progress", "Reading your inbox…", now - 300_000),
        prog(2, "tool", 'web_search({"query": "unread mail"})', now - 290_000),
        ev(3, mk({ approvalId: rid(104), risk: "danger", tool: "file_controller", summary: "Delete 3 duplicate files", details: "del C:\\Users\\me\\Downloads\\a (1).pdf", expiresAt: now + 3 * 60_000 }), now - 280_000),
      ],
      responses: new Map(),
    });
    feeds.set(rid(5), {
      events: [
        prog(1, "progress", "Scanning C:\\ …", now - 3_500_000),
        prog(2, "tool", 'file_controller({"action":"largest","path":"C:\\\\"})', now - 3_490_000),
        ev(3, mk({ approvalId: rid(105), summary: "Write report.txt to the Desktop", expiresAt: now - 3_000_000 }), now - 3_400_000),
        { ok: true, id: "000004", seq: 4, at: now - 3_300_000, kind: "result", status: "done", text: "Top five files:\n1. pagefile.sys 12 GB\n2. hiberfil.sys 6 GB" },
      ],
      responses: new Map([[rid(105), "approve"]]),
    });
    feeds.set(rid(6), { events: [{ ok: true, id: "000001", seq: 1, at: now - 7_100_000, kind: "error", text: "Access is denied: C:\\Users\\me\\Pictures" }, { ok: false, id: "000002", seq: 2, at: now - 7_000_000 }], responses: new Map() });
  }
  const inputs = jobs.filter((j) => feeds.has(j.id)).map((job) => ({ job, title: commands.get(job.id)?.text ?? "", feed: feeds.get(job.id)! }));
  const { pending, history } = buildInbox(inputs, now);
  const activity = buildActivity(inputs.filter((i) => ["running", "done", "failed"].includes(i.job.state)));

  const offline = scene === "offline";
  const rawStatus = offline ? null : { heartbeatAt: now - 8_000, state: "busy", coreConnected: true, queueDepth: 1 };
  return {
    now,
    jobsError: null,
    tasks: jobs,
    commands,
    titleOf: (id) => commands.get(id)?.text ?? "…",
    pending,
    history,
    activity,
    activityReady: true,
    rawStatus,
    statusError: null,
    laptop: computeLaptopStatus(rawStatus, now),
    snapshot: { phase: "ready", data: { version: "0.2.0", paused: scene === "paused", voice: { enabled: true, engine: "Windows voice" }, models: { cloud: true, local: true, copilot: false }, fetchedAt: now }, error: null },
    refreshSnapshot: async () => undefined,
    setPaused: async () => ({ kind: "ok", text: "ok", data: {} }),
  };
}

const services: Services = {
  prepareJob: async (_s, text, mode, extras) => ({ jobId: rid(900), text, mode, op: extras?.op ?? "run", document: { createdAt: Date.now() } as never }),
  sendPreparedJob: async () => {
    await sleep(500);
  },
  sendApproval: async () => {
    await sleep(500);
    return "sent";
  },
  requestCancel: async () => undefined,
  runControl: async (_s, req): Promise<ControlOutcome> => {
    await sleep(600);
    if (scene === "legacy") return { kind: "update_laptop" };
    if (req.op === "workflow.list") return { kind: "ok", text: "ok", data: { workflows: scene === "empty" ? [] : WORKFLOWS } };
    if (req.op === "snapshot") return { kind: "ok", text: "ok", data: { version: "0.2.0", paused: false, voice: { enabled: true, engine: "Windows voice" }, models: { cloud: true, local: true, copilot: false } } };
    if (req.op === "workflow.save") return { kind: "error", message: "Unknown tool: nuke" };
    return { kind: "ok", text: "ok", data: { paused: req.op === "pause" } };
  },
};

function PreviewApp() {
  const now = useNow(1000);
  const route = useRoute();
  const data = useMemo(() => fixtures(now), [now]);
  const session = useMemo(() => ({ officeId: "preview", deviceId: "d".repeat(22), keys: {} as DerivedKeys }), []);
  return (
    <ServicesContext.Provider value={services}>
      <AppDataContext.Provider value={data}>
        <ShellLayout
          session={session}
          device={{ label: "Office laptop (preview)", officeId: "preview-office", deviceId: "d".repeat(22) }}
          route={route.name === "job" ? { name: "home" } : route}
          email="owner@example.com"
          actions={{ signOut: () => undefined, forget: async () => undefined }}
        />
      </AppDataContext.Provider>
    </ServicesContext.Provider>
  );
}

export function mount(): void {
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <PreviewApp />
    </StrictMode>,
  );
}
