import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WORKSPACES_ROOT } from "./agent-host.js";
import { redact } from "./boxes.js";
import type { BuildService } from "./builds.js";
import { inTransaction, type Db } from "./db.js";
import type { HostingService } from "./hosting.js";
import { operationalSetting } from "./platform-settings.js";
import type { ProductionReviewService } from "./production-reviews.js";
import { REVIEW_ACTIVE } from "./production-review-records.js";
import { effectiveStages, requestSignoff, stageChecks, type PromotionChecks } from "./promotions.js";
import type { StagingReport } from "./staging-review.js";
import type { App, ProductRecord, Store, User } from "./store.js";
import { defaultGraceMs, failureMessage, GraceTracker } from "./transient.js";
import { serialLoop } from "./worker.js";
import { WORKFLOWS, type WorkflowDef } from "./workflow-defs.js";
import { appRole, frozenReason, isUuid, memberApp, type AppStage } from "./workspaces.js";

// Workflow runs: the multi-step jobs behind Mynt Studio's workflow commands (/infosec-loop, /audit-fix, …). A run
// asks Mynt's coding agent to fix something, then lets MYNT judge whether it is fixed, and goes round again until
// Mynt's own judge passes, the run's caps are reached, or a round makes no progress.
//
// What a run is made of: steps. A step is one thing Mynt did for the run, in order: a build it started (the coding
// agent's work, continuing from the app's latest build, then Mynt's verification of it in a clean sandbox), a staging
// code review it asked for, a read of the app's hosting, a judgement (Mynt's reading of a build, a review or its
// promotion checks: pass or not, and how many problems are left), a sign-off it asked a Mynt admin for. Every step
// links the build, review or command it made, and says what went in and what came out.
//
// Who judges: never the agent. A judgement is Mynt's own reading of its own records: the build's verification
// (readiness checks, the independent audit), the staging code review's findings (each quoted in the source), the
// promotion checks. The agent's own report is advice, read only where a workflow asks it for drafts a person
// accepts (risk-assess).
//
// What a run never does: deploy, promote, sign, unpublish or accept anything. Those stay labelled actions a person
// confirms; a run that reaches one stops and says which (waiting_for_person, with the exact action).
//
// Limits, shown before a run starts and kept on it: a USD cap (WORKFLOW_RUN_CAP_USD, default 40) counting what its
// builds and reviews cost as Mynt measured them; a number of fix rounds (WORKFLOW_MAX_ROUNDS, default 3); and a
// workspace's monthly total (WORKFLOW_WORKSPACE_MONTHLY_USD, default 200, each open run counted at its cap). A build
// is started with at most what is left of the run's cap, and a review only when its own cap fits in what is left.
//
// Steering: what the coding agent is asked to do lives in its workspace folder (workspaces/coding-build/workflows/
// <kind>.md), never here. The runner reads that brief and fills it with facts Mynt computed.

const T = "financial_products";
type Q = Pick<Db, "query">;
type Row = Record<string, unknown>;

export const WORKFLOW_RUN_STATUSES = ["queued", "running", "waiting_for_person", "succeeded", "stopped", "failed", "capped"] as const;
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];
// Still going: a worker advances it.
export const WORKFLOW_ACTIVE: WorkflowRunStatus[] = ["queued", "running"];
// Not ended: counted at its cap against the workspace's month, and stoppable.
export const WORKFLOW_OPEN: WorkflowRunStatus[] = ["queued", "running", "waiting_for_person"];
const BUILD_TERMINAL = ["succeeded", "blocked", "failed", "stopped", "over_budget"];
// The least a build may be started with (builds.ts MIN_BUILD_BUDGET_USD).
const MIN_BUILD_USD = 0.5;
// A run waiting for a person looks again this often, and gives up after this long.
const WAIT_POLL_MS = 60_000;
const WAIT_EXPIRES_MS = 14 * 24 * 3600_000;
// A hosting read the app's machine hasn't answered in this long is recorded as unanswered.
const COMMAND_WAIT_MS = 120_000;

export const WORKFLOW_RUNS_DDL = `
  -- One workflow run: a multi-step job on one app (or service) that a person started from Mynt Studio's builder chat.
  -- Its limits are kept as they were when it started; spent_usd is the sum of what its builds and reviews cost, as
  -- Mynt measured them.
  CREATE TABLE IF NOT EXISTS ${T}.workflow_runs (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL,
    workspace_id uuid,
    kind text NOT NULL,
    args jsonb NOT NULL DEFAULT '{}'::jsonb,
    status text NOT NULL CHECK (status IN (${WORKFLOW_RUN_STATUSES.map((s) => `'${s}'`).join(", ")})),
    started_by uuid NOT NULL,
    by_admin boolean NOT NULL DEFAULT false,
    cap_usd numeric NOT NULL,
    max_rounds integer NOT NULL,
    rounds integer NOT NULL DEFAULT 0,
    spent_usd numeric NOT NULL DEFAULT 0,
    current_step text,
    end_reason text,
    reason text,
    next_action jsonb,
    output jsonb,
    stopped_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS workflow_runs_app_idx ON ${T}.workflow_runs (app_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS workflow_runs_open_idx ON ${T}.workflow_runs (status) WHERE status IN ('queued', 'running', 'waiting_for_person');
  -- Each thing a run did, in order, with what went in, what came out, and the build, review or command it made.
  CREATE TABLE IF NOT EXISTS ${T}.workflow_run_steps (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL REFERENCES ${T}.workflow_runs(id) ON DELETE CASCADE,
    seq integer NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    status text NOT NULL,
    input text,
    output text,
    build_id uuid,
    review_id uuid,
    command_id text,
    pass boolean,
    measure jsonb,
    data jsonb,
    cost_usd numeric,
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    UNIQUE (run_id, seq)
  );
`;

// ---- limits ----

export interface WorkflowLimits {
  cap_usd: number;
  max_rounds: number;
  workspace_monthly_usd: number;
}
const setting = (key: string, fallback: number, env: NodeJS.ProcessEnv) => {
  const n = Number(operationalSetting(key, env));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
export function workflowLimits(env: NodeJS.ProcessEnv = process.env): WorkflowLimits {
  return {
    cap_usd: setting("WORKFLOW_RUN_CAP_USD", 40, env),
    max_rounds: Math.floor(setting("WORKFLOW_MAX_ROUNDS", 3, env)),
    workspace_monthly_usd: setting("WORKFLOW_WORKSPACE_MONTHLY_USD", 200, env),
  };
}

// ---- what the runner reads and starts: Mynt's own services, behind one interface (tests stand in for them) ----

export interface BuildFacts {
  id: string;
  app_id: string | null;
  status: string;
  cost_usd: number | null;
  cap_usd: number;
  readiness: { name: string; status: string; detail?: string }[] | null;
  maxwell: unknown;
  error: string | null;
  next_step: string | null;
  commit_sha: string | null;
  agent_report: unknown;
  created_at: string;
}
export interface ReviewFacts {
  id: string;
  build_id: string;
  status: string;
  cost_usd: number | null;
  report: StagingReport | null;
  reason: string | null;
  next_step: string | null;
}
export interface CommandFacts {
  status: "queued" | "running" | "done" | "expired";
  exit_code: number | null;
  output: string | null;
  created_at: string;
}
export interface WorkflowDeps {
  /** Builds can run on this Mynt. */
  available(): boolean;
  /** The most one build may be started with (BUILD_CAP_USD). */
  buildCapUsd(): number;
  latestBuild(appId: string, verified?: boolean): Promise<BuildFacts | null>;
  activeBuild(appId: string): Promise<{ id: string; status: string } | null>;
  build(id: string): Promise<BuildFacts | null>;
  startBuild(user: User, o: { app_id: string; goal: string; continue_from: string | null; cap_usd: number; workflow_run_id: string }): Promise<{ id: string }>;
  stopBuild(id: string, reason: string): Promise<void>;
  /** A staging code review's cap; null when reviews can't run on this Mynt. */
  reviewCapUsd(): number | null;
  requestReview(user: User, appId: string, buildId: string, admin: boolean): Promise<{ id: string }>;
  review(id: string): Promise<ReviewFacts | null>;
  stopReview(user: User, id: string, admin: boolean): Promise<void>;
  stage(app: App): Promise<AppStage>;
  checks(app: App, from: AppStage, to: "staging" | "production"): Promise<PromotionChecks>;
  requestSignoff(user: User, app: App): Promise<{ signoff: { id: string; status: string }; already: boolean }>;
  products(app: App): Promise<ProductRecord[]>;
  risks(appId: string): Promise<{ title: string }[]>;
  riskModels(): Promise<{ name: string; purpose: string; risk_area: string }[]>;
  hosted(appId: string): Promise<{ build_id: string; status: string; error: string | null } | null>;
  /** Asks the app's machine for its status or its latest logs; null when the app has no hosting to ask. */
  hostingCommand(user: User, appId: string, kind: "status" | "logs"): Promise<{ id: string } | null>;
  command(id: string): Promise<CommandFacts | null>;
}

// ---- a run's steps and what a workflow decides ----

export type StepKind = "build" | "review" | "hosting" | "judge" | "signoff" | "pack" | "person";
export type StepStatus = "running" | "passed" | "failed" | "done" | "stopped";
export interface Measure {
  metric: string; // what is counted (serious_findings, failing_checks, …): a round is compared with the last of the same
  count: number; // problems left; fewer is progress
  signature: string; // which problems: the same count with the same problems is no progress
}
export interface Step {
  id: string;
  seq: number;
  kind: StepKind;
  title: string;
  status: StepStatus;
  input: string | null;
  output: string | null;
  build_id: string | null;
  review_id: string | null;
  command_id: string | null;
  pass: boolean | null;
  measure: Measure | null;
  data: Record<string, unknown> | null;
  cost_usd: number | null;
  started_at: string;
  finished_at: string | null;
}
/** What a person does next, as Studio labels the button. A run never does it. */
export interface NextAction {
  label: string;
  // The tool the person's button calls, or open: a tab of the app to go to.
  action: "promote_app" | "deploy_app" | "request_production_review" | "request_promotion_signoff" | "set_app_target_states" | "add_risk" | "decide_promotion_signoff" | "open";
  to_stage?: "staging" | "production";
  // The app's tab where the action is (Studio's panel tabs), when it has one.
  tab?: string;
  who: "owner_or_admin" | "member" | "mynt_admin";
  why: string;
}
export type Decision =
  | { do: "build"; title: string; goal: string; input: string; continue_from: string | null }
  | { do: "review"; title: string; build_id: string; input: string }
  | { do: "hosting"; title: string; kind: "status" | "logs"; input: string }
  | { do: "record"; step: { kind: StepKind; title: string; status: StepStatus; input?: string | null; output?: string | null; pass?: boolean | null; measure?: Measure | null; data?: Record<string, unknown> | null; build_id?: string | null; review_id?: string | null } }
  | { do: "signoff"; title: string; input: string }
  | { do: "end"; status: "succeeded" | "failed" | "capped"; code: string; reason: string; next?: NextAction | null; output?: Record<string, unknown> }
  | { do: "wait"; code: string; reason: string; next: NextAction; fingerprint: string; output?: Record<string, unknown> };

export interface RunRow {
  id: string;
  app_id: string;
  workspace_id: string | null;
  kind: string;
  args: Record<string, unknown>;
  status: WorkflowRunStatus;
  started_by: string;
  by_admin: boolean;
  cap_usd: number;
  max_rounds: number;
  rounds: number;
  spent_usd: number;
  next_action: (NextAction & { fingerprint?: string; since?: string }) | null;
  output: Record<string, unknown> | null;
  updated_at: string;
  created_at: string;
}

export class WorkflowRunError extends Error {}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const short = (id: unknown) => String(id ?? "").slice(0, 8);
const num = (v: unknown) => (v == null ? null : Number(v));
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const money = (n: number) => `US$${(Math.round(n * 100) / 100).toFixed(2)}`;
const monthName = () => new Date().toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** The coding agent's brief for a workflow, from its workspace folder, with Mynt's facts in place of the placeholders. */
export function workflowBrief(kind: string, facts: Record<string, string>, root = WORKSPACES_ROOT): string {
  if (!/^[a-z][a-z-]{1,40}$/.test(kind)) throw new WorkflowRunError(`No workflow brief for '${kind}'`);
  const text = readFileSync(`${root.replace(/\/$/, "")}/coding-build/workflows/${kind}.md`, "utf8");
  // Facts are data written into the brief: scrubbed of anything key-shaped, and clipped so a goal stays readable.
  return text.replace(/\{\{([a-z_]+)\}\}/g, (_m, k: string) => {
    const v = facts[k];
    return v === undefined || v.trim() === "" ? "None" : clip(redact(v), 6000);
  });
}

/** The context a workflow decides its next step in: the run so far, the app, and Mynt's services. */
export class RunContext {
  constructor(
    readonly run: RunRow,
    readonly steps: Step[],
    readonly app: App,
    readonly user: User,
    readonly deps: WorkflowDeps,
  ) {}
  get round() {
    return this.steps.filter((s) => s.kind === "build").length;
  }
  last(kind?: StepKind) {
    return [...this.steps].reverse().find((s) => !kind || s.kind === kind) ?? null;
  }
  lastJudge() {
    return this.last("judge");
  }
  /** The latest build or review that ended after the last judgement: what is to be judged next. */
  unjudged() {
    const j = this.lastJudge();
    const s = [...this.steps].reverse().find((x) => (x.kind === "build" || x.kind === "review") && x.status !== "running");
    return s && (!j || s.seq > j.seq) ? s : null;
  }
  /** The judgement before `j` that counted the same thing, to compare a round with. */
  previousJudge(j: Step) {
    return [...this.steps].reverse().find((s) => s.kind === "judge" && s.seq < j.seq && s.measure?.metric === j.measure?.metric) ?? null;
  }
  brief(facts: Record<string, string>) {
    return workflowBrief(this.run.kind, { app: `${this.app.name} (${this.app.id})`, round: String(this.round + 1), max_rounds: String(this.run.max_rounds), ...facts });
  }
}

/** Whether `j` is no better than the judgement before it of the same thing: more problems, or the same ones. */
export function noProgress(ctx: RunContext, j: Step): Step | null {
  if (!j.measure) return null;
  const prev = ctx.previousJudge(j);
  if (!prev?.measure) return null;
  return j.measure.count > prev.measure.count || (j.measure.count === prev.measure.count && j.measure.signature === prev.measure.signature) ? prev : null;
}

// ---- views ----

const stepView = (s: Step) => ({
  seq: s.seq,
  kind: s.kind,
  title: s.title,
  status: s.status,
  input: s.input,
  output: s.output,
  // What the step made, for Studio's links: a build, a staging code review, a command on the app's machine.
  build_id: s.build_id,
  review_id: s.review_id,
  pass: s.pass,
  measure: s.measure,
  // What it cost as Mynt measured it (builds and reviews); null for a step that costs nothing or isn't measured yet.
  cost_usd: s.cost_usd,
  data: s.data,
  started_at: s.started_at,
  finished_at: s.finished_at,
});

export const STATUS_WORDS: Record<WorkflowRunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_for_person: "Waiting for you",
  succeeded: "Passed Mynt's checks",
  stopped: "Stopped",
  failed: "Ended without passing",
  capped: "Reached its limits",
};

export function kindView(def: WorkflowDef, limits: WorkflowLimits) {
  return {
    kind: def.kind,
    title: def.title,
    arg_hint: def.argHint ?? null,
    summary: def.summary,
    judge: def.judge,
    never: def.never,
    owners_and_admins_only: def.managers,
    reviews: def.reviews,
    kinds: def.appKinds,
    max_rounds: def.maxRounds(limits.max_rounds, {}),
  };
}

// ---- the service ----

export class WorkflowRunService {
  static TRANSIENT_GRACE_MS = defaultGraceMs();
  private transient = new GraceTracker(() => WorkflowRunService.TRANSIENT_GRACE_MS);
  private timer: NodeJS.Timeout | null = null;
  limits: () => WorkflowLimits = () => workflowLimits();

  private constructor(
    private readonly db: Db,
    private readonly store: Store,
    readonly deps: WorkflowDeps,
  ) {}

  static async open(db: Db, store: Store, deps: WorkflowDeps) {
    await db.exec(WORKFLOW_RUNS_DDL);
    return new WorkflowRunService(db, store, deps);
  }

  private async one(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows[0] as Row | undefined;
  }
  private async all(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows as Row[];
  }

  /** What a workspace's runs have used of its month: ended runs at what they spent, open ones at their cap. */
  async usage(q: Q, workspaceId: string) {
    const r = (
      await q.query(
        `SELECT COALESCE(sum(CASE WHEN status = ANY($2) THEN cap_usd ELSE spent_usd END), 0)::float AS usd, count(*)::int AS runs
         FROM ${T}.workflow_runs WHERE workspace_id::text = $1 AND created_at >= date_trunc('month', now())`,
        [workspaceId, WORKFLOW_OPEN],
      )
    ).rows[0] as { usd: number; runs: number };
    return { month: monthName(), runs: Number(r.runs), usd: Math.round(Number(r.usd) * 100) / 100, limit_usd: this.limits().workspace_monthly_usd };
  }

  // The app, for someone who may start a run on it: a member of its workspace; for a workflow kept to owners and
  // admins (it asks for reviews on Mynt's budget, a sign-off, or walks the app to Production), an owner or admin.
  private async appFor(user: User, appId: string, def: WorkflowDef) {
    const app = await memberApp(this.store, user, appId);
    if (!app) throw new WorkflowRunError(`No app of yours with id '${appId}'`);
    const role = await appRole(this.store, user, app);
    if (def.managers && role !== "owner" && role !== "admin")
      throw new WorkflowRunError(`Only the workspace's owners and admins start /${def.kind}: ${def.managersWhy}. Members read its runs (list_workflow_runs) and ask them`);
    return { app, role };
  }

  async start(user: User, appId: string, kind: string, rawArgs: Record<string, unknown> | undefined, o: { admin: boolean }) {
    const def = WORKFLOWS[kind];
    if (!def) throw new WorkflowRunError(`There's no workflow '${kind}'. The workflows are: ${Object.keys(WORKFLOWS).join(", ")}`);
    const { app } = await this.appFor(user, appId, def);
    if (!def.appKinds.includes(app.kind)) throw new WorkflowRunError(`/${def.kind} is for ${def.appKinds.map((k) => `${k}s`).join(" and ")}, and this is ${app.kind === "service" ? "a service" : "an app"}`);
    if (!this.deps.available()) throw new WorkflowRunError("Workflow runs can't run on this Mynt yet: they need its coding-agent builds");
    if (def.reviews && this.deps.reviewCapUsd() === null) throw new WorkflowRunError(`/${def.kind} needs Mynt's staging code reviews, which can't run on this Mynt yet`);
    const args = def.parseArgs(rawArgs ?? {});
    const limits = this.limits();
    // Whatever the workflow, it can't start what it can't judge: the checks each needs before its first step.
    await def.precheck?.({ app, deps: this.deps, args });
    const active = await this.deps.activeBuild(app.id);
    if (active) throw new WorkflowRunError(`Build ${short(active.id)} of this app is ${active.status}: wait for it to end, or stop it, before a workflow starts builds of its own`);
    const id = randomUUID();
    const maxRounds = def.maxRounds(limits.max_rounds, args);
    await inTransaction(this.db, async (tx) => {
      if (app.workspace_id) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`mynt.workflow_runs:${app.workspace_id}`]);
        const why = await frozenReason(tx, app.workspace_id);
        if (why) throw new WorkflowRunError(`${why}; no workflow starts in it meanwhile`);
      }
      const running = (await tx.query(`SELECT id, kind, status FROM ${T}.workflow_runs WHERE app_id = $1 AND status = ANY($2) LIMIT 1`, [app.id, WORKFLOW_ACTIVE])).rows[0] as Row | undefined;
      if (running) throw new WorkflowRunError(`/${running.kind} is already ${running.status} for this app (${running.id}): wait for it, or stop it first (stop_workflow_run)`);
      if (app.workspace_id) {
        const used = await this.usage(tx, app.workspace_id);
        if (used.usd + limits.cap_usd > limits.workspace_monthly_usd)
          throw new WorkflowRunError(
            `This workspace's workflow runs have used ${money(used.usd)} of its ${money(limits.workspace_monthly_usd)} for ${used.month} (a run that hasn't ended counts at its cap), and one more may spend up to ${money(limits.cap_usd)} (WORKFLOW_WORKSPACE_MONTHLY_USD). It starts again on the 1st; before then, ask a Mynt admin to raise the limit`,
          );
      }
      await tx.query(
        `INSERT INTO ${T}.workflow_runs (id, app_id, workspace_id, kind, args, status, started_by, by_admin, cap_usd, max_rounds, current_step)
         VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8, $9, 'Queued')`,
        [id, app.id, app.workspace_id, def.kind, JSON.stringify(args), user.id, o.admin, limits.cap_usd, maxRounds],
      );
    });
    await this.store.audit(user.id, "start_workflow_run", app.id, { app_id: app.id, workspace_id: app.workspace_id, run_id: id, kind: def.kind, args, cap_usd: limits.cap_usd, max_rounds: maxRounds });
    return this.view(id);
  }

  private async row(id: string) {
    return isUuid(id) ? this.one(`SELECT r.*, a.name AS app_name, u.name AS started_by_name FROM ${T}.workflow_runs r LEFT JOIN ${T}.apps a ON a.id = r.app_id LEFT JOIN ${T}.users u ON u.id = r.started_by WHERE r.id = $1`, [id]) : undefined;
  }
  private async steps(runId: string): Promise<Step[]> {
    return (await this.all(`SELECT * FROM ${T}.workflow_run_steps WHERE run_id = $1 ORDER BY seq`, [runId])).map(toStep);
  }
  private async view(id: string) {
    const r = (await this.row(id))!;
    return runView(r, await this.steps(id), this.limits());
  }

  // A run, for a member of its app's workspace (any member reads), or a Mynt admin.
  private async readable(user: User, id: string, admin: boolean) {
    const r = await this.row(id);
    if (!r || !(admin || (await memberApp(this.store, user, r.app_id as string)))) throw new WorkflowRunError(`No workflow run of yours with id '${id}'`);
    return r;
  }

  async read(user: User, id: string, o: { admin: boolean }) {
    await this.readable(user, id, o.admin);
    return this.view(id);
  }

  async list(user: User, f: { appId?: string; status?: WorkflowRunStatus; limit?: number }, o: { admin: boolean }) {
    const where: string[] = [];
    const params: unknown[] = [];
    const p = (v: unknown) => `$${params.push(v)}`;
    let app: App | undefined;
    if (f.appId !== undefined) {
      app = o.admin && isUuid(f.appId) ? await this.store.getApp(f.appId) : await memberApp(this.store, user, f.appId);
      if (!app) throw new WorkflowRunError(`No app of yours with id '${f.appId}'`);
      where.push(`r.app_id = ${p(app.id)}`);
    } else if (!o.admin) where.push(`r.workspace_id IN (SELECT workspace_id FROM ${T}.workspace_members WHERE user_id = ${p(user.id)})`);
    if (f.status) where.push(`r.status = ${p(f.status)}`);
    const rows = await this.all(
      `SELECT r.*, a.name AS app_name, u.name AS started_by_name FROM ${T}.workflow_runs r LEFT JOIN ${T}.apps a ON a.id = r.app_id LEFT JOIN ${T}.users u ON u.id = r.started_by
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY r.created_at DESC LIMIT ${p(Math.min(Math.max(f.limit ?? 50, 1), 200))}`,
      params,
    );
    const limits = this.limits();
    const role = app ? await appRole(this.store, user, app) : null;
    const runs = await Promise.all(rows.map(async (r) => runView(r, await this.steps(r.id as string), limits)));
    return {
      runs,
      // What a run started now would run with, and each workflow: what it does, who judges, what it never does.
      limits,
      workflows: Object.values(WORKFLOWS).map((d) => kindView(d, limits)),
      available: this.deps.available(),
      ...(app ? { app_kind: app.kind, can_start: !!role || o.admin, can_start_managed: role === "owner" || role === "admin" } : {}),
      ...(app?.workspace_id ? { workspace_usage: await this.usage(this.db, app.workspace_id) } : {}),
    };
  }

  async stop(user: User, id: string, o: { admin: boolean }) {
    const r = await this.readable(user, id, o.admin);
    if (!WORKFLOW_OPEN.includes(r.status as WorkflowRunStatus)) throw new WorkflowRunError(`This run has already ended (${r.status})`);
    if (!o.admin && r.started_by !== user.id) {
      const app = await this.store.getApp(r.app_id as string);
      const role = app ? await appRole(this.store, user, app) : null;
      if (role !== "owner" && role !== "admin") throw new WorkflowRunError("Only whoever started a run, or the workspace's owners and admins, stop it");
    }
    // What it started stops with it: the build or review under way. What they found and spent is kept.
    const open = (await this.steps(id)).filter((s) => s.status === "running");
    const starter = (await this.store.getUser(r.started_by as string)) ?? user;
    for (const s of open) {
      if (s.build_id) await this.deps.stopBuild(s.build_id, "Its workflow run was stopped").catch(() => undefined);
      if (s.review_id) await this.deps.stopReview(starter, s.review_id, true).catch(() => undefined);
      await this.db.query(`UPDATE ${T}.workflow_run_steps SET status = 'stopped', output = COALESCE(output, 'Stopped with the run'), finished_at = now() WHERE id = $1`, [s.id]);
    }
    await this.measure(id);
    const who = o.admin && r.started_by !== user.id ? "a Mynt admin" : ((await this.store.getUser(user.id))?.name ?? "someone");
    const ended = await this.finish(id, "stopped", { code: "stopped", reason: `Stopped by ${who} before it ended`, stopped_by: user.id });
    if (!ended) throw new WorkflowRunError("This run ended while it was being stopped");
    await this.store.audit(user.id, "stop_workflow_run", r.app_id as string, { app_id: r.app_id, workspace_id: r.workspace_id, run_id: id, kind: r.kind, by_mynt_admin: o.admin });
    return this.view(id);
  }

  // ---- the worker ----

  startWorker(intervalMs = Number(process.env.WORKFLOW_RUN_POLL_MS ?? 15000)) {
    if (this.timer) return;
    this.timer = serialLoop(() => this.tick(), intervalMs, "workflow run worker");
  }
  stopWorker() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Tests call tick() directly.
  async tick(now = Date.now()) {
    for (const r of await this.all(`SELECT * FROM ${T}.workflow_runs WHERE status = ANY($1) ORDER BY created_at`, [WORKFLOW_OPEN])) {
      try {
        await this.advance(r, now);
        this.transient.clear(r.id as string);
      } catch (e) {
        // A passing problem (the database or a service briefly away) is ridden out for a while; anything else ends it.
        if (this.transient.rideOut(r.id as string, e)) continue;
        const message = clip(redact(failureMessage(e)), 600);
        await this.finish(r.id as string, "failed", { code: "error", reason: `The run couldn't go on: ${message}` });
      }
    }
  }

  private async finish(id: string, status: WorkflowRunStatus, f: { code: string; reason: string; next?: NextAction | null; output?: Record<string, unknown>; stopped_by?: string }) {
    const done = await this.one(
      `UPDATE ${T}.workflow_runs SET status = $3, end_reason = $4, reason = $5, next_action = $6, output = COALESCE($7, output), stopped_by = COALESCE($8, stopped_by), current_step = NULL, finished_at = now(), updated_at = now()
       WHERE id = $1 AND status = ANY($2) RETURNING *`,
      [id, WORKFLOW_OPEN, status, f.code, clip(f.reason, 2000), f.next ? JSON.stringify(f.next) : null, f.output ? JSON.stringify(f.output) : null, f.stopped_by ?? null],
    );
    if (done && status !== "stopped")
      await this.store.audit(null, "workflow_run_finished", done.app_id as string, { app_id: done.app_id, workspace_id: done.workspace_id, run_id: id, kind: done.kind, status, end_reason: f.code, rounds: done.rounds, spent_usd: num(done.spent_usd) });
    return !!done;
  }

  private async addStep(runId: string, s: Partial<Step> & { kind: StepKind; title: string; status: StepStatus }) {
    const seq = Number((await this.one(`SELECT COALESCE(max(seq), 0) + 1 AS n FROM ${T}.workflow_run_steps WHERE run_id = $1`, [runId]))!.n);
    const done = s.status !== "running";
    await this.db.query(
      `INSERT INTO ${T}.workflow_run_steps (id, run_id, seq, kind, title, status, input, output, build_id, review_id, command_id, pass, measure, data, cost_usd, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, ${done ? "now()" : "NULL"})`,
      [
        randomUUID(),
        runId,
        seq,
        s.kind,
        clip(s.title, 300),
        s.status,
        s.input ? clip(s.input, 4000) : null,
        s.output ? clip(s.output, 4000) : null,
        s.build_id ?? null,
        s.review_id ?? null,
        s.command_id ?? null,
        s.pass ?? null,
        s.measure ? JSON.stringify(s.measure) : null,
        s.data ? JSON.stringify(s.data) : null,
        s.cost_usd ?? null,
      ],
    );
    await this.db.query(`UPDATE ${T}.workflow_runs SET current_step = $2, rounds = (SELECT count(*) FROM ${T}.workflow_run_steps WHERE run_id = $1 AND kind = 'build'), updated_at = now() WHERE id = $1`, [runId, clip(s.title, 300)]);
  }

  // The run's spend: what its builds and reviews cost, as Mynt measured them (a running one so far).
  private async measure(runId: string) {
    await this.db.query(`UPDATE ${T}.workflow_runs SET spent_usd = (SELECT COALESCE(sum(cost_usd), 0) FROM ${T}.workflow_run_steps WHERE run_id = $1 AND kind IN ('build', 'review')) WHERE id = $1`, [runId]);
  }

  // A step under way: has what it waits for ended? True when it has (or it was recorded as ended now).
  private async poll(run: RunRow, s: Step, now: number): Promise<boolean> {
    if (s.kind === "build" && s.build_id) {
      const b = await this.deps.build(s.build_id);
      if (!b) {
        await this.endStep(s.id, "failed", "Mynt has no record of this build any more", null);
        return true;
      }
      if (!BUILD_TERMINAL.includes(b.status)) {
        await this.db.query(`UPDATE ${T}.workflow_run_steps SET cost_usd = $2 WHERE id = $1`, [s.id, b.cost_usd]);
        return false;
      }
      const failing = (b.readiness ?? []).filter((c) => c.status === "fail").map((c) => c.name);
      await this.endStep(
        s.id,
        b.status === "succeeded" ? "passed" : "failed",
        b.status === "succeeded" ? `Build ${short(b.id)} passed Mynt's verification` : `Build ${short(b.id)} ended ${b.status}${failing.length ? `: failing ${failing.join(", ")}` : b.error ? `: ${clip(redact(b.error), 300)}` : ""}`,
        b.cost_usd,
      );
      return true;
    }
    if (s.kind === "review" && s.review_id) {
      const r = await this.deps.review(s.review_id);
      if (!r) {
        await this.endStep(s.id, "failed", "Mynt has no record of this review any more", null);
        return true;
      }
      if ((REVIEW_ACTIVE as string[]).includes(r.status)) {
        await this.db.query(`UPDATE ${T}.workflow_run_steps SET cost_usd = $2 WHERE id = $1`, [s.id, r.cost_usd]);
        return false;
      }
      const c = r.report?.counts;
      await this.endStep(
        s.id,
        r.status === "complete" ? "passed" : "failed",
        r.status === "complete" && c ? `Complete: ${c.critical} critical, ${c.high} high, ${c.medium} medium, ${c.low} low verified finding(s)` : `The review ended ${r.status}${r.reason ? `: ${clip(redact(r.reason), 400)}` : ""}`,
        r.cost_usd,
      );
      return true;
    }
    if (s.kind === "hosting" && s.command_id) {
      const c = await this.deps.command(s.command_id);
      const waited = now - Date.parse(s.started_at);
      if (c && (c.status === "queued" || c.status === "running") && waited < COMMAND_WAIT_MS) return false;
      const ok = c?.status === "done";
      await this.db.query(`UPDATE ${T}.workflow_run_steps SET status = $2, output = $3, data = $4, finished_at = now() WHERE id = $1`, [
        s.id,
        ok ? "done" : "failed",
        ok ? `The app's machine answered (exit ${c!.exit_code ?? "?"})` : "The app's machine didn't answer in time: it may be offline",
        JSON.stringify({ output: ok ? clip(redact(c!.output ?? ""), 12000) : null }),
      ]);
      return true;
    }
    // A step with nothing to wait for (or one this runner no longer knows): ended as it stands.
    await this.endStep(s.id, "failed", "Nothing to wait for", null);
    void run;
    return true;
  }
  private async endStep(id: string, status: StepStatus, output: string, cost: number | null) {
    await this.db.query(`UPDATE ${T}.workflow_run_steps SET status = $2, output = $3, cost_usd = COALESCE($4, cost_usd), finished_at = now() WHERE id = $1`, [id, status, clip(output, 4000), cost]);
  }

  private async advance(r: Row, now: number) {
    const id = r.id as string;
    let run = toRun(r);
    const app = await this.store.getApp(run.app_id);
    if (!app) return void (await this.finish(id, "failed", { code: "error", reason: "Its app no longer exists" }));
    const user = await this.store.getUser(run.started_by);
    if (!user) return void (await this.finish(id, "failed", { code: "error", reason: "Whoever started it is no longer on Mynt" }));
    // Whoever started it must still be in the app's workspace: a run acts with their access, never more.
    if (!(await memberApp(this.store, user, app.id))) return void (await this.finish(id, "stopped", { code: "left_workspace", reason: "Whoever started it left the app's workspace" }));
    const def = WORKFLOWS[run.kind];
    if (!def) return void (await this.finish(id, "failed", { code: "error", reason: `This Mynt no longer has the workflow '${run.kind}'` }));

    if (run.status === "waiting_for_person") {
      if (now - Date.parse(run.updated_at) < WAIT_POLL_MS) return;
      // How long it has waited for this step: from when it stopped for it (each look moves updated_at on).
      const since = Date.parse(run.next_action?.since ?? run.updated_at);
      if (now - since > WAIT_EXPIRES_MS)
        return void (await this.finish(id, "stopped", { code: "expired", reason: `Nobody took the next step (${run.next_action?.label ?? "the person's action"}) for 14 days, so the run ended. Start it again when you're ready` }));
      // Has the person acted? The workflow looks at Mynt's records again; the same wait as before is no change.
      const ctx = new RunContext(run, await this.steps(id), app, user, this.deps);
      const fp = def.waitFingerprint ? await def.waitFingerprint(ctx) : null;
      if (fp === null || fp === run.next_action?.fingerprint) {
        await this.db.query(`UPDATE ${T}.workflow_runs SET updated_at = now() WHERE id = $1`, [id]);
        return;
      }
      if (await this.one(`SELECT 1 FROM ${T}.workflow_runs WHERE app_id = $1 AND status = ANY($2) AND id <> $3`, [app.id, WORKFLOW_ACTIVE, id])) return;
      await this.db.query(`UPDATE ${T}.workflow_runs SET status = 'running', next_action = NULL, updated_at = now() WHERE id = $1`, [id]);
      // On the timeline: what it waited for, and that Mynt's records have moved since. The workflow judges again.
      await this.addStep(id, { kind: "person", title: `Resumed after: ${run.next_action?.label ?? "the person's step"}`, status: "done", output: "Mynt's records changed since the run stopped for this; it checks again", data: { waited_for: run.next_action?.label ?? null } });
      run = { ...run, status: "running", next_action: null };
    }
    if (run.status === "queued") {
      await this.db.query(`UPDATE ${T}.workflow_runs SET status = 'running', started_at = now(), updated_at = now() WHERE id = $1 AND status = 'queued'`, [id]);
      run = { ...run, status: "running" };
    }

    // At most a few decisions a tick: records are instant, anything that starts work waits for the next tick.
    for (let i = 0; i < 8; i++) {
      const steps = await this.steps(id);
      const open = steps.find((s) => s.status === "running");
      if (open) {
        const ended = await this.poll(run, open, now);
        await this.measure(id);
        if (!ended) return;
        continue;
      }
      const fresh = (await this.one(`SELECT * FROM ${T}.workflow_runs WHERE id = $1`, [id]))!;
      if (fresh.status !== "running") return; // stopped meanwhile
      run = toRun(fresh);
      const ctx = new RunContext(run, steps, app, user, this.deps);
      const d = await def.next(ctx);
      if (!(await this.act(run, ctx, d))) return;
    }
  }

  // Carries out a decision. True when the next decision can be taken at once (it recorded something).
  private async act(run: RunRow, ctx: RunContext, d: Decision): Promise<boolean> {
    const id = run.id;
    const left = Math.max(0, run.cap_usd - run.spent_usd);
    switch (d.do) {
      case "record":
        await this.addStep(id, d.step);
        return true;
      case "build": {
        if (ctx.round >= run.max_rounds)
          { await this.finish(id, "capped", { code: "rounds", reason: `Ran all ${run.max_rounds} of its fix rounds, and Mynt's checks still don't pass: ${lastWords(ctx)}`, next: null }); return false; }
        const cap = Math.floor(Math.min(this.deps.buildCapUsd(), left) * 100) / 100;
        if (cap < MIN_BUILD_USD)
          { await this.finish(id, "capped", { code: "budget", reason: `Spent ${money(run.spent_usd)} of its ${money(run.cap_usd)} cap: too little is left for another build. ${lastWords(ctx)}` }); return false; }
        let started: { id: string };
        try {
          started = await this.deps.startBuild(ctx.user, { app_id: run.app_id, goal: d.goal, continue_from: d.continue_from, cap_usd: cap, workflow_run_id: id });
        } catch (e) {
          await this.finish(id, "failed", { code: "error", reason: `Mynt couldn't start the next build: ${clip(redact((e as Error).message), 600)}` });
          return false;
        }
        await this.addStep(id, { kind: "build", title: d.title, status: "running", input: d.input, build_id: started.id, cost_usd: 0, data: { goal: clip(d.goal, 8000), cap_usd: cap, continue_from: d.continue_from } });
        return false;
      }
      case "review": {
        const reviewCap = this.deps.reviewCapUsd();
        if (reviewCap === null) { await this.finish(id, "failed", { code: "unavailable", reason: "Staging code reviews can't run on this Mynt" }); return false; }
        if (reviewCap > left)
          { await this.finish(id, "capped", { code: "budget", reason: `Spent ${money(run.spent_usd)} of its ${money(run.cap_usd)} cap: a staging code review may cost up to ${money(reviewCap)}, more than is left. ${lastWords(ctx)}` }); return false; }
        let asked: { id: string };
        try {
          asked = await this.deps.requestReview(ctx.user, run.app_id, d.build_id, false);
        } catch (e) {
          await this.finish(id, "failed", { code: "error", reason: `Mynt couldn't ask for the staging code review: ${clip(redact((e as Error).message), 600)}` });
          return false;
        }
        await this.addStep(id, { kind: "review", title: d.title, status: "running", input: d.input, build_id: d.build_id, review_id: asked.id, cost_usd: 0, data: { cap_usd: reviewCap } });
        return false;
      }
      case "hosting": {
        const asked = await this.deps.hostingCommand(ctx.user, run.app_id, d.kind).catch(() => null);
        if (!asked) {
          await this.addStep(id, { kind: "hosting", title: d.title, status: "failed", input: d.input, output: "The app has no hosting Mynt can ask", data: { output: null } });
          return true;
        }
        await this.addStep(id, { kind: "hosting", title: d.title, status: "running", input: d.input, command_id: asked.id });
        return false;
      }
      case "signoff": {
        try {
          const s = await this.deps.requestSignoff(ctx.user, ctx.app);
          await this.addStep(id, {
            kind: "signoff",
            title: d.title,
            status: "done",
            input: d.input,
            pass: true,
            output: s.already ? `A sign-off of this build was already ${s.signoff.status}` : "Asked Mynt's admins to sign off this build",
            data: { signoff_id: s.signoff.id, signoff_status: s.signoff.status, already: s.already },
          });
        } catch (e) {
          await this.addStep(id, { kind: "signoff", title: d.title, status: "failed", input: d.input, pass: false, output: clip(redact((e as Error).message), 1000), data: { error: (e as Error).message } });
        }
        return true;
      }
      case "end":
        await this.finish(id, d.status, { code: d.code, reason: d.reason, next: d.next ?? null, output: d.output });
        return false;
      case "wait":
        await this.db.query(`UPDATE ${T}.workflow_runs SET status = 'waiting_for_person', next_action = $2, reason = $3, end_reason = $4, output = COALESCE($5, output), current_step = $6, updated_at = now() WHERE id = $1 AND status = 'running'`, [
          id,
          JSON.stringify({ ...d.next, fingerprint: d.fingerprint, since: new Date().toISOString() }),
          clip(d.reason, 2000),
          d.code,
          d.output ? JSON.stringify(d.output) : null,
          `Waiting for you: ${d.next.label}`,
        ]);
        return false;
    }
  }
}

// What Mynt's last judgement said, for a run that ends on a limit.
function lastWords(ctx: RunContext) {
  const j = ctx.lastJudge();
  return j?.output ? `Mynt's last check: ${clip(j.output, 600)}` : "";
}

const toStep = (r: Row): Step => ({
  id: r.id as string,
  seq: Number(r.seq),
  kind: r.kind as StepKind,
  title: r.title as string,
  status: r.status as StepStatus,
  input: (r.input as string | null) ?? null,
  output: (r.output as string | null) ?? null,
  build_id: (r.build_id as string | null) ?? null,
  review_id: (r.review_id as string | null) ?? null,
  command_id: (r.command_id as string | null) ?? null,
  pass: (r.pass as boolean | null) ?? null,
  measure: (r.measure as Measure | null) ?? null,
  data: (r.data as Record<string, unknown> | null) ?? null,
  cost_usd: num(r.cost_usd),
  started_at: iso(r.started_at)!,
  finished_at: iso(r.finished_at),
});
const toRun = (r: Row): RunRow => ({
  id: r.id as string,
  app_id: r.app_id as string,
  workspace_id: (r.workspace_id as string | null) ?? null,
  kind: r.kind as string,
  args: (r.args as Record<string, unknown>) ?? {},
  status: r.status as WorkflowRunStatus,
  started_by: r.started_by as string,
  by_admin: !!r.by_admin,
  cap_usd: Number(r.cap_usd),
  max_rounds: Number(r.max_rounds),
  rounds: Number(r.rounds),
  spent_usd: Number(r.spent_usd),
  next_action: (r.next_action as RunRow["next_action"]) ?? null,
  output: (r.output as Record<string, unknown> | null) ?? null,
  updated_at: iso(r.updated_at)!,
  created_at: iso(r.created_at)!,
});

/** A run as its readers see it: its limits, what it has spent, its steps, how it ended, and what a person does next. */
export function runView(r: Row, steps: Step[], limits: WorkflowLimits) {
  const def = WORKFLOWS[r.kind as string];
  const status = r.status as WorkflowRunStatus;
  const next = (r.next_action as (NextAction & { fingerprint?: string }) | null) ?? null;
  const paid = steps.filter((s) => s.kind === "build" || s.kind === "review");
  return {
    id: r.id as string,
    app_id: r.app_id as string,
    app_name: (r.app_name as string | null | undefined) ?? null,
    workspace_id: (r.workspace_id as string | null) ?? null,
    kind: r.kind as string,
    title: def?.title ?? (r.kind as string),
    args: (r.args as Record<string, unknown>) ?? {},
    status,
    status_words: STATUS_WORDS[status],
    rounds: Number(r.rounds),
    max_rounds: Number(r.max_rounds),
    cap_usd: Number(r.cap_usd),
    // What its builds and reviews cost, as Mynt measured them; null when one has started and isn't measured yet
    // (never shown as 0 then). A run that has started nothing that costs has spent 0.
    spent_usd: paid.some((s) => s.cost_usd === null) ? null : Math.round(Number(r.spent_usd) * 100) / 100,
    current_step: (r.current_step as string | null) ?? null,
    end_reason: (r.end_reason as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    next_action: next ? { label: next.label, action: next.action, to_stage: next.to_stage ?? null, tab: next.tab ?? null, who: next.who, why: next.why } : null,
    output: (r.output as Record<string, unknown> | null) ?? null,
    judge: def?.judge ?? null,
    never: def?.never ?? [],
    started_by: { id: r.started_by as string, name: (r.started_by_name as string | null | undefined) ?? null, mynt_admin: !!r.by_admin },
    stopped_by: (r.stopped_by as string | null) ?? null,
    created_at: iso(r.created_at)!,
    started_at: iso(r.started_at),
    updated_at: iso(r.updated_at),
    finished_at: iso(r.finished_at),
    steps: steps.map(stepView),
    limits_now: limits,
  };
}

// ---- Mynt's own services, as the runner uses them ----

export function workflowDeps(o: { db: Db; store: Store; builds: BuildService | null; reviews: ProductionReviewService | null; hosting: HostingService | null }): WorkflowDeps {
  const { db, store, builds, reviews, hosting } = o;
  const facts = (b: Awaited<ReturnType<BuildService["get"]>>): BuildFacts | null =>
    b
      ? {
          id: b.id,
          app_id: b.app_id,
          status: b.status,
          cost_usd: b.cost_usd == null ? null : Number(b.cost_usd),
          cap_usd: Number(b.cap_usd),
          readiness: Array.isArray(b.readiness) ? (b.readiness as BuildFacts["readiness"]) : null,
          maxwell: b.maxwell,
          error: b.error,
          next_step: b.next_step,
          commit_sha: b.commit_sha,
          agent_report: b.agent_report,
          created_at: b.created_at,
        }
      : null;
  const q = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows as Row[];
  return {
    available: () => !!builds?.enabled,
    buildCapUsd: () => builds?.config.capUsd ?? 0,
    async latestBuild(appId, verified = false) {
      const r = (
        await q(
          `SELECT id::text AS id FROM ${T}.build_runs WHERE app_id = $1 AND status = ANY($2) ORDER BY ${verified ? "COALESCE(finished_at, updated_at)" : "created_at"} DESC, created_at DESC LIMIT 1`,
          [appId, verified ? ["succeeded"] : BUILD_TERMINAL],
        )
      )[0];
      return r && builds ? facts(await builds.get(r.id as string)) : null;
    },
    async activeBuild(appId) {
      const r = (await q(`SELECT id::text AS id, status FROM ${T}.build_runs WHERE app_id = $1 AND NOT (status = ANY($2)) ORDER BY created_at DESC LIMIT 1`, [appId, BUILD_TERMINAL]))[0];
      return r ? { id: r.id as string, status: r.status as string } : null;
    },
    build: async (id) => (builds ? facts(await builds.get(id)) : null),
    async startBuild(user, s) {
      if (!builds) throw new Error("Coding-agent builds aren't enabled on this Mynt");
      const b = await builds.start(user, { goal: s.goal, app_id: s.app_id, cap_usd: s.cap_usd, mode: "once", ...(s.continue_from ? { continue_from: s.continue_from } : {}) });
      await store.audit(user.id, "start_build", b.id, { app_id: b.app_id, repository: b.repository, cap_usd: b.cap_usd, mode: "once", continue_from: s.continue_from, kind: b.kind, workflow_run_id: s.workflow_run_id });
      return { id: b.id };
    },
    async stopBuild(id, reason) {
      const b = builds ? await builds.get(id) : undefined;
      if (b) await builds!.stop(b, reason);
    },
    reviewCapUsd: () => (reviews?.enabled ? reviews.limits().staging.cap_usd : null),
    async requestReview(user, appId, buildId, admin) {
      if (!reviews) throw new Error("Staging code reviews can't run on this Mynt");
      const r = await reviews.request(user, appId, buildId, { admin, kind: "staging" });
      return { id: r.id };
    },
    async review(id) {
      const r = reviews ? await reviews.row(id) : undefined;
      if (!r) return null;
      return {
        id: r.id as string,
        build_id: r.build_id as string,
        status: r.status as string,
        cost_usd: num(r.cost_usd),
        report: (r.report as StagingReport | null)?.kind === "staging" ? (r.report as StagingReport) : null,
        reason: (r.reason as string | null) ?? null,
        next_step: (r.next_step as string | null) ?? null,
      };
    },
    async stopReview(user, id, admin) {
      await reviews?.stop(user, id, { admin });
    },
    stage: async (app) => (await effectiveStages(db, [app])).get(app.id) ?? "idea",
    checks: (app, from, to) => stageChecks(db, store, app, from, to),
    requestSignoff: (user, app) => requestSignoff(store, user, app) as Promise<{ signoff: { id: string; status: string }; already: boolean }>,
    products: async (app) => (await Promise.all(app.product_ids.map((id) => store.getProduct(id)))).filter((p): p is ProductRecord => !!p),
    risks: async (appId) => (await q(`SELECT title FROM ${T}.risk_register WHERE subject_type = 'app' AND subject_id = $1 ORDER BY created_at`, [appId]).catch(() => [])).map((r) => ({ title: r.title as string })),
    riskModels: async () =>
      (
        await q(
          `SELECT v.name, v.purpose, m.risk_area FROM ${T}.risk_models m JOIN ${T}.risk_model_versions v ON v.model_id = m.id AND v.version = m.version WHERE m.status = 'active' ORDER BY m.risk_area, v.name LIMIT 40`,
          [],
        ).catch(() => [])
      ).map((r) => ({ name: r.name as string, purpose: r.purpose as string, risk_area: r.risk_area as string })),
    async hosted(appId) {
      const r = (await q(`SELECT build_id::text AS build_id, status, error FROM ${T}.hosted_apps WHERE app_id = $1`, [appId]).catch(() => []))[0];
      return r ? { build_id: r.build_id as string, status: r.status as string, error: (r.error as string | null) ?? null } : null;
    },
    async hostingCommand(user, appId, kind) {
      if (!hosting) return null;
      const tenant = await hosting.tenantHostingApp(appId);
      if (!tenant) return null;
      const c = await hosting.queueCommand(tenant, appId, kind, kind === "logs" ? { tail: 200 } : {}, user.id);
      await store.audit(user.id, `app_${kind}`, appId, kind === "logs" ? { tail: 200, by_workflow_run: true } : { by_workflow_run: true });
      return { id: c.id };
    },
    async command(id) {
      const c = hosting ? await hosting.command(id) : undefined;
      return c ? { status: c.status, exit_code: c.exit_code, output: c.output, created_at: c.created_at } : null;
    },
  };
}

// ---- tools ----

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });
const guard = async <X>(f: () => Promise<X>) => {
  try {
    return json(await f());
  } catch (e) {
    if (e instanceof WorkflowRunError) return fail(e.message);
    throw e;
  }
};

const KIND_LIST = () => Object.values(WORKFLOWS).map((d) => `${d.kind}${d.argHint ? ` ${d.argHint}` : ""} (${d.summary})`).join("; ");

/** Workflow runs' tools. `admin`: a Mynt admin, who reads and stops runs across workspaces. */
export function registerWorkflowRunTools(server: McpServer, user: User, runs: WorkflowRunService, o: { admin: boolean }) {
  const kinds = Object.keys(WORKFLOWS) as [string, ...string[]];
  server.registerTool(
    "start_workflow_run",
    {
      title: "Start a workflow run",
      description: `Developer (a member of the app's workspace; the workflows that ask for staging code reviews, a sign-off or walk an app to Production: its owners and admins): start a multi-step workflow on an app or service. Mynt's coding agent does the work in builds that continue from the app's latest build; MYNT judges each round itself (its verification of the build, its staging code review, its promotion checks), and the run ends when Mynt's judge passes, never when the agent says it's done. Every run has a USD cap (WORKFLOW_RUN_CAP_USD, default 40, counting what its builds and reviews cost as Mynt measured them) and a number of fix rounds (WORKFLOW_MAX_ROUNDS, default 3), kept from when it starts; it stops early when a round makes no progress, and a workspace's runs share a monthly total (WORKFLOW_WORKSPACE_MONTHLY_USD, default 200, open runs counted at their cap). A run never deploys, promotes, signs, unpublishes or accepts anything: when it reaches one of those it stops at waiting_for_person with the exact labelled action a person takes. One run per app at a time, and none while a build of the app is going. The workflows: ${KIND_LIST()}. Returns the run, queued; follow it with get_workflow_run.`,
      inputSchema: {
        app_id: z.string(),
        kind: z.enum(kinds),
        args: z
          .object({
            area: z.string().trim().min(2).max(200).optional().describe("test-loop: the part of the app to write tests for"),
            fix: z.boolean().optional().describe("disclosure-check: also run one fix round when a disclosure is missing"),
          })
          .strict()
          .optional(),
      },
    },
    async ({ app_id, kind, args }) => guard(() => runs.start(user, app_id, kind, args, o)),
  );
  server.registerTool(
    "get_workflow_run",
    {
      title: "A workflow run",
      description:
        "Developer (any member of the app's workspace; Mynt admins for any): one workflow run with its step timeline: each step's kind (build, review, hosting, judge, signoff, pack), status, what went in and came out, the build or staging code review it made, Mynt's measure of the problems left after each judgement, and what each build and review cost (null until measured, never 0). Also the run's status (queued, running, waiting_for_person, succeeded, stopped, failed, capped), rounds against its maximum, spend against its cap, why it ended, what it produced (findings left, a sign-off pack, risk drafts a person accepts, what needs a person), and next_action: the labelled action a person takes next. Mynt judges; the agent never does.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => guard(() => runs.read(user, id, o)),
  );
  server.registerTool(
    "list_workflow_runs",
    {
      title: "Workflow runs",
      description:
        "Developer (any member of the app's workspace; Mynt admins see every workspace's): workflow runs, newest first, for one app (app_id) or every app you can see, optionally by status, each with its steps. Also every workflow there is (what it does, Mynt's judge, what it never does, its argument, whether only owners and admins start it), the limits a run started now would have (cap, rounds, the workspace's monthly total), whether runs can run on this Mynt, and for one app whether you may start runs and what its workspace has used this month.",
      inputSchema: { app_id: z.string().optional(), status: z.enum(WORKFLOW_RUN_STATUSES).optional(), limit: z.number().int().min(1).max(200).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, status, limit }) => guard(() => runs.list(user, { appId: app_id, status, limit }, o)),
  );
  server.registerTool(
    "stop_workflow_run",
    {
      title: "Stop a workflow run",
      description:
        "Developer (whoever started it, or the workspace's owners and admins; Mynt admins for any): stop a workflow run that hasn't ended, including one waiting for a person. The build or staging code review it has under way is stopped too; what it found and spent so far is kept. Audited.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => guard(() => runs.stop(user, id, o)),
  );
}
