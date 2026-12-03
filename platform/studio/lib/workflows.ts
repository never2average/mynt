// Workflow runs in Mynt Studio: the builder chat's workflow commands (/infosec-loop, /audit-fix, …), each a
// multi-step job Mynt's coding agent works on and Mynt itself judges (core: src/workflow-runs.ts, list_workflow_runs).
// The catalogue below is what the slash menu and the confirmation sheet say before Mynt is asked; Mynt's own list
// (list_workflow_runs' workflows, with the limits in force) is what the sheet shows once it's read. Pure: the routes,
// the components and the tests share it.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export const WORKFLOW_KINDS = ["infosec-loop", "audit-fix", "test-loop", "secrets-sweep", "compliance-signoff", "disclosure-check", "risk-assess", "production-ready", "go-live", "incident"] as const;
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number];
export const isWorkflowKind = (v: unknown): v is WorkflowKind => typeof v === "string" && (WORKFLOW_KINDS as readonly string[]).includes(v);

export type WorkflowInfo = {
  kind: WorkflowKind;
  title: string;
  argHint: string | null;
  /** The menu's one line. */
  description: string;
  /** What decides it's done: Mynt's own check. */
  judge: string;
  /** Only the workspace's owners and admins start it. */
  managers: boolean;
  /** For services as well as apps. */
  services: boolean;
};

export const NEVER_WORDS = ["deploy or put anything online", "promote or demote the app", "sign or approve anything", "unpublish anything"];

export const WORKFLOWS: readonly WorkflowInfo[] = [
  { kind: "infosec-loop", title: "Infosec loop", argHint: null, description: "Review, fix the verified findings, review again until no critical or high", judge: "Mynt's staging code review: no critical or high finding it verified in the source", managers: true, services: true },
  { kind: "audit-fix", title: "Audit fix", argHint: null, description: "Fix what the latest build's audit, image scan and checks found", judge: "Mynt's verification of the new build: every check the app's code can fix passes", managers: false, services: true },
  { kind: "test-loop", title: "Test loop", argHint: "<area>", description: "Write tests for an area until Mynt's tests check passes", judge: "Mynt's own tests check, run in its clean sandbox", managers: false, services: true },
  { kind: "secrets-sweep", title: "Secrets sweep", argHint: null, description: "Remove secrets and any way the app could hold or forward the Mynt key", judge: "Mynt's secrets scan, and its staging review's secrets and Mynt-route items", managers: true, services: true },
  { kind: "compliance-signoff", title: "Compliance sign-off", argHint: null, description: "Check disclosures, actions and licences, then ask a Mynt admin to sign", judge: "Mynt's disclosures check of the verified build; a Mynt admin signs", managers: true, services: false },
  { kind: "disclosure-check", title: "Disclosure check", argHint: "[fix]", description: "Report missing required disclosures; fix adds one fix round", judge: "Mynt's disclosures check of the source", managers: false, services: false },
  { kind: "risk-assess", title: "Risk assessment", argHint: null, description: "Draft risk register entries for an owner or admin to accept", judge: "Mynt keeps drafts the register would take; a person accepts each", managers: false, services: true },
  { kind: "production-ready", title: "Production ready", argHint: null, description: "Run every Production check, fix what code can, list the rest", judge: "Mynt's Production promotion checks", managers: false, services: true },
  { kind: "go-live", title: "Go live", argHint: null, description: "Idea to Staging to Production, stopping at each step for you", judge: "Mynt's promotion checks for the next stage, at every step", managers: true, services: true },
  { kind: "incident", title: "Incident", argHint: null, description: "Read the online app's status and logs, propose a fix build", judge: "Mynt's verification of the fix build; nothing is deployed", managers: false, services: true },
];
export const workflowInfo = (kind: string) => WORKFLOWS.find((w) => w.kind === kind) ?? null;

// ---- what Mynt says ----

export type RunStatus = "queued" | "running" | "waiting_for_person" | "succeeded" | "stopped" | "failed" | "capped";
export const OPEN_STATUSES: readonly RunStatus[] = ["queued", "running", "waiting_for_person"];
export const STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_for_person: "Waiting for you",
  succeeded: "Passed Mynt's checks",
  stopped: "Stopped",
  failed: "Ended without passing",
  capped: "Reached its limits",
};
export type NextAction = { label: string; action: string; toStage: "staging" | "production" | null; tab: string | null; who: string; why: string };
export type RunStep = {
  seq: number;
  kind: string;
  title: string;
  status: string;
  input: string | null;
  output: string | null;
  buildId: string | null;
  reviewId: string | null;
  costUsd: number | null;
};
export type RiskDraft = { title: string; category: string; likelihood: number; impact: number; description: string; mitigation: string };
export type WorkflowRun = {
  id: string;
  appId: string;
  kind: string;
  title: string;
  args: Record<string, unknown>;
  status: RunStatus;
  statusWords: string;
  rounds: number;
  maxRounds: number;
  capUsd: number;
  /** Null: something it started isn't measured yet (shown as "Not measured", never 0). */
  spentUsd: number | null;
  currentStep: string | null;
  endReason: string | null;
  reason: string | null;
  next: NextAction | null;
  judge: string | null;
  never: string[];
  startedBy: string | null;
  createdAt: string | null;
  finishedAt: string | null;
  steps: RunStep[];
  riskDrafts: RiskDraft[];
  person: { label: string; detail: string }[];
};
export type Limits = { capUsd: number; maxRounds: number; workspaceMonthlyUsd: number };
export type WorkflowsState = {
  runs: WorkflowRun[];
  limits: Limits | null;
  canStart: boolean;
  canStartManaged: boolean;
  available: boolean;
  usage: { usd: number; limitUsd: number; month: string } | null;
};

const isStatus = (v: unknown): v is RunStatus => typeof v === "string" && v in STATUS_LABELS;

export function runFrom(v: unknown): WorkflowRun | null {
  if (!isObj(v) || !str(v.id) || !str(v.app_id) || !isStatus(v.status)) return null;
  const next = isObj(v.next_action) && str(v.next_action.label) ? v.next_action : null;
  const out = isObj(v.output) ? v.output : {};
  return {
    id: v.id as string,
    appId: v.app_id as string,
    kind: str(v.kind) ?? "",
    title: str(v.title) ?? str(v.kind) ?? "Workflow",
    args: isObj(v.args) ? v.args : {},
    status: v.status,
    statusWords: str(v.status_words) ?? STATUS_LABELS[v.status],
    rounds: num(v.rounds) ?? 0,
    maxRounds: num(v.max_rounds) ?? 0,
    capUsd: num(v.cap_usd) ?? 0,
    spentUsd: num(v.spent_usd),
    currentStep: str(v.current_step),
    endReason: str(v.end_reason),
    reason: str(v.reason),
    next: next ? { label: next.label as string, action: str(next.action) ?? "open", toStage: next.to_stage === "staging" || next.to_stage === "production" ? next.to_stage : null, tab: str(next.tab), who: str(next.who) ?? "owner_or_admin", why: str(next.why) ?? "" } : null,
    judge: str(v.judge),
    never: arr(v.never).filter((x): x is string => typeof x === "string"),
    startedBy: isObj(v.started_by) ? str(v.started_by.name) : null,
    createdAt: str(v.created_at),
    finishedAt: str(v.finished_at),
    steps: arr(v.steps)
      .filter(isObj)
      .map((s) => ({ seq: num(s.seq) ?? 0, kind: str(s.kind) ?? "", title: str(s.title) ?? "", status: str(s.status) ?? "", input: str(s.input), output: str(s.output), buildId: str(s.build_id), reviewId: str(s.review_id), costUsd: num(s.cost_usd) })),
    riskDrafts: arr(out.risk_drafts)
      .filter(isObj)
      .map((d) => ({ title: str(d.title) ?? "", category: str(d.category) ?? "other", likelihood: num(d.likelihood) ?? 1, impact: num(d.impact) ?? 1, description: str(d.description) ?? "", mitigation: str(d.mitigation) ?? "" }))
      .filter((d) => d.title),
    person: arr(out.person)
      .map((p) => (typeof p === "string" ? { label: p, detail: "" } : isObj(p) ? { label: str(p.label) ?? "", detail: str(p.detail) ?? "" } : null))
      .filter((p): p is { label: string; detail: string } => !!p && !!p.label),
  };
}

export function workflowsFrom(v: unknown): WorkflowsState {
  const o = isObj(v) ? v : {};
  const l = isObj(o.limits) ? o.limits : null;
  const u = isObj(o.workspace_usage) ? o.workspace_usage : null;
  return {
    runs: arr(o.runs).map(runFrom).filter((r): r is WorkflowRun => !!r),
    limits: l && num(l.cap_usd) !== null ? { capUsd: num(l.cap_usd)!, maxRounds: num(l.max_rounds) ?? 0, workspaceMonthlyUsd: num(l.workspace_monthly_usd) ?? 0 } : null,
    canStart: o.can_start === true,
    canStartManaged: o.can_start_managed === true,
    available: o.available === true,
    usage: u && num(u.usd) !== null ? { usd: num(u.usd)!, limitUsd: num(u.limit_usd) ?? 0, month: str(u.month) ?? "" } : null,
  };
}

export const usd = (n: number | null) => (n === null ? "Not measured" : `US$${n.toFixed(2)}`);
export const shortId = (id: string | null) => (id ? id.slice(0, 8) : "");
/** The run's rounds for a command and its arguments: disclosure-check without fix runs none. */
export const roundsFor = (kind: string, args: Record<string, unknown>, maxRounds: number) => (kind === "disclosure-check" ? (args.fix ? 1 : 0) : kind === "risk-assess" ? 1 : maxRounds);
// Tells the builder chat's card a run started or changed, so it reads it at once rather than at its next poll.
export const WORKFLOW_RUN_EVENT = "mynt:workflow-run";
export const NO_WORKFLOWS_YET = "Workflow runs aren't available on this Mynt yet.";
