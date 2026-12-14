import { describe, expect, it } from "vitest";
import {
  buildDefinition,
  deriveParamKeys,
  initialValues,
  parseWorkflow,
  parseWorkflowList,
  runLabel,
  serializeParams,
  toolLabel,
  validateValues,
  type DraftWorkflow,
  type WorkflowDef,
} from "./workflows";

const wf = (over: Record<string, unknown> = {}) => ({
  id: "defects-to-excel",
  name: "Defects → Excel",
  description: "Collect open defects",
  icon: "table",
  params: [
    { key: "url", label: "Ticket list address", type: "text", required: true, default: "", choices: [] },
    { key: "folder", label: "Save in", type: "folder", required: false, default: "C:\\Reports" },
    { key: "limit", label: "How many", type: "number", required: false, default: 10 },
    { key: "fmt", label: "Format", type: "choice", required: true, default: "xlsx", choices: ["xlsx", "csv"] },
  ],
  prompt: "Open {{url}}",
  tools: ["web_session", "excel_writer"],
  grants: [{ tool: "web_session", actions: ["open", "read"], risk: "write", why: "Browse the ticket site" }, { tool: "excel_writer", risk: "write" }],
  mode: "auto",
  schedule: null,
  ...over,
});

describe("workflow.list result parsing", () => {
  it("parses valid definitions and sorts by name", () => {
    const r = parseWorkflowList({ workflows: [wf({ id: "zeta-one", name: "Zeta" }), wf()] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workflows.map((w) => w.name)).toEqual(["Defects → Excel", "Zeta"]);
    const d = r.workflows[0] as WorkflowDef;
    expect(d.params[2]?.default).toBe("10"); // number defaults become text
    expect(d.grants.length).toBe(2);
    expect(d.icon).toBe("table");
    expect(r.skipped).toBe(0);
  });

  it("an empty list is valid", () => {
    expect(parseWorkflowList({ workflows: [] })).toEqual({ ok: true, workflows: [], skipped: 0 });
  });

  it("no data / no workflows key means the laptop did not understand the op", () => {
    expect(parseWorkflowList(undefined)).toEqual({ ok: false, reason: "missing" });
    expect(parseWorkflowList({ text: "hi" })).toEqual({ ok: false, reason: "missing" });
    expect(parseWorkflowList([])).toEqual({ ok: false, reason: "missing" });
  });

  it("malformed shapes are reported, bad entries are skipped and counted", () => {
    expect(parseWorkflowList({ workflows: "nope" })).toEqual({ ok: false, reason: "malformed" });
    const r = parseWorkflowList({ workflows: [wf(), 5, null, wf({ id: "BAD ID" }), wf({ name: "  " }), wf({ grants: [{ tool: "x", risk: "read" }] }), wf()] });
    expect(r.ok && r.workflows.length).toBe(1); // duplicate id dropped too
    expect(r.ok && r.skipped).toBe(6);
  });

  it("tolerates unknown icons, types and fields", () => {
    const r = parseWorkflow(wf({ icon: "rocket", mode: "weird", extra: 1, params: [{ key: "a", label: "A", type: "colour" }, { key: "b", type: "choice", choices: [] }] }));
    expect(r?.icon).toBe("tool");
    expect(r?.mode).toBe("auto");
    expect(r?.params.map((p) => p.type)).toEqual(["text", "text"]); // a choice with no choices degrades to text
    expect(r?.params[1]?.label).toBe("b");
  });

  it("rejects duplicate or invalid param keys", () => {
    expect(parseWorkflow(wf({ params: [{ key: "a" }, { key: "a" }] }))).toBeNull();
    expect(parseWorkflow(wf({ params: [{ key: "1bad" }] }))).toBeNull();
  });

  it("huge answers are refused or capped", () => {
    const huge = { workflows: [wf({ description: "d".repeat(70_000) })] };
    expect(parseWorkflowList(huge)).toEqual({ ok: false, reason: "too_large" });
    const many = { workflows: Array.from({ length: 120 }, (_, i) => wf({ id: `flow-${String(i).padStart(3, "0")}`, name: `W${i}`, params: [], grants: [], description: "" })) };
    const r = parseWorkflowList(many);
    expect(r.ok && r.workflows.length).toBe(50);
    expect(r.ok && r.skipped).toBe(70);
    const long = parseWorkflow(wf({ name: "n".repeat(500), description: "d".repeat(5000), prompt: "p".repeat(90_000) }));
    expect(long?.name.length).toBe(80);
    expect(long?.description.length).toBe(400);
    expect(long?.prompt.length).toBe(8000);
  });
});

describe("run form", () => {
  const def = parseWorkflow(wf()) as WorkflowDef;

  it("starts from defaults, then remembered values (only valid ones)", () => {
    expect(initialValues(def)).toEqual({ url: "", folder: "C:\\Reports", limit: "10", fmt: "xlsx" });
    expect(initialValues(def, { url: "https://x", fmt: "pdf", limit: "3" })).toEqual({ url: "https://x", folder: "C:\\Reports", limit: "3", fmt: "xlsx" });
  });

  it("validates required, number and choice", () => {
    expect(validateValues(def, { url: "", folder: "", limit: "", fmt: "xlsx" })).toEqual({ url: "This is required." });
    expect(validateValues(def, { url: "u", folder: "", limit: "abc", fmt: "xlsx" })).toEqual({ limit: "Enter a number." });
    expect(validateValues(def, { url: "u", folder: "", limit: "-2.5", fmt: "xlsx" })).toEqual({});
    expect(validateValues(def, { url: "u", folder: "", limit: "", fmt: "nope" })).toEqual({ fmt: "Pick one of the options." });
    expect(validateValues(def, { url: "  ", folder: "", limit: "", fmt: "" })).toEqual({ url: "This is required.", fmt: "This is required." });
    expect(validateValues(def, { url: "x".repeat(2001), folder: "", limit: "", fmt: "csv" }).url).toMatch(/under/);
  });

  it("serialises every declared key as trimmed text, ignoring extras", () => {
    expect(serializeParams(def, { url: "  https://x  ", folder: "", limit: " 5 ", fmt: "csv", rogue: "x" })).toEqual({ url: "https://x", folder: "", limit: "5", fmt: "csv" });
    expect(serializeParams(def, {})).toEqual({ url: "", folder: "", limit: "", fmt: "" });
  });

  it("labels the job after the workflow", () => {
    expect(runLabel(def)).toBe("workflow: Defects → Excel");
    expect(runLabel({ ...def, name: "n".repeat(500) }).length).toBe(200);
  });
});

describe("New workflow definition", () => {
  const draft = (over: Partial<DraftWorkflow> = {}): DraftWorkflow => ({
    name: "Weekly Report",
    description: "Make the report",
    params: [{ label: "Folder", type: "folder", required: true, choices: "" }],
    prompt: "Summarise files in {{folder}}",
    tools: ["file_controller", "excel_writer", "request_user_action"],
    mode: "auto",
    ...over,
  });

  it("builds a definition the laptop can validate", () => {
    const r = buildDefinition(draft());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.id).toBe("weekly-report");
    expect(r.definition).toMatchObject({
      id: "weekly-report",
      name: "Weekly Report",
      icon: "table",
      mode: "auto",
      schedule: null,
      tools: ["file_controller", "excel_writer", "request_user_action"],
      params: [{ key: "folder", label: "Folder", type: "folder", required: true, default: "", choices: [] }],
    });
    // grants only for tools that need approval; no danger grants can be created from the phone
    expect(r.definition.grants).toEqual([
      { tool: "file_controller", risk: "write", why: "Work with files on this laptop" },
      { tool: "excel_writer", risk: "write", why: "Create the Excel file" },
    ]);
    expect(parseWorkflow(r.definition)).not.toBeNull();
  });

  it("explains every problem at once", () => {
    const r = buildDefinition(draft({ name: "", prompt: " ", tools: [], params: [{ label: "", type: "text", required: false, choices: "" }, { label: "Pick", type: "choice", required: false, choices: "one" }] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.length).toBeGreaterThanOrEqual(5);
    expect(r.errors.join("|")).toMatch(/name/i);
    expect(r.errors.join("|")).toMatch(/at least one tool/);
  });

  it("catches placeholders that have no field", () => {
    const r = buildDefinition(draft({ prompt: "Use {{folder}} and {{nope}}" }));
    expect(!r.ok && r.errors.join("|")).toMatch(/\{\{nope\}\}/);
  });

  it("makes ids unique against existing workflows and valid for the contract", () => {
    const r = buildDefinition(draft(), new Set(["weekly-report", "weekly-report-2"]));
    expect(r.ok && r.id).toBe("weekly-report-3");
    const long = buildDefinition(draft({ name: "A".repeat(80) }));
    expect(long.ok && /^[a-z0-9-]{3,40}$/.test(long.id)).toBe(true);
    expect(buildDefinition(draft({ name: "!!" })).ok).toBe(false);
    expect(buildDefinition(draft({ name: "Ünïcode café" })).ok && (buildDefinition(draft({ name: "Ünïcode café" })) as { id: string }).id).toBe("unicode-cafe");
  });

  it("derives unique valid field keys", () => {
    expect(deriveParamKeys(["Folder", "Folder", "1st", "", "Ticket list address"])).toEqual(["folder", "folder_2", "f_1st", "field_4", "ticket_list_address"]);
  });

  it("describes tools in plain words", () => {
    expect(toolLabel("excel_writer")).toBe("Create Excel files");
    expect(toolLabel("send_message")).toBe("Send messages");
    expect(toolLabel("some_new_tool")).toBe("some new tool");
  });
});
