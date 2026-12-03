import { lintExperience } from "./access.js";
import type { PromotionCheck, PromotionChecks } from "./promotions.js";
import { RISK_CATEGORIES } from "./risk-register-schema.js";
import type { App } from "./store.js";
import { noProgress, WorkflowRunError, type BuildFacts, type Decision, type Measure, type NextAction, type ReviewFacts, type RunContext, type Step, type WorkflowDeps } from "./workflow-runs.js";

// The workflows a run can be (workflow-runs.ts runs them). Each one decides its next step from the run so far and
// from Mynt's own records: what to start (a build, a staging code review, a read of the app's hosting), what Mynt's
// judgement of the last one is, and when to end. The coding agent's task text isn't here: it is the workflow's brief
// in workspaces/coding-build/workflows/<kind>.md, filled with the facts these functions gather.
//
// Who judges, in every workflow: Mynt. A build counts when Mynt's own verification passed it; a finding counts when
// Mynt's staging code review found its quote in the source; a check counts as Mynt's promotion checks compute it.

export interface WorkflowDef {
  kind: string;
  title: string;
  /** The argument the slash command takes, as its menu shows it (`<area>`); none when it takes none. */
  argHint?: string;
  /** What it does, in one line. */
  summary: string;
  /** What decides it is done: always Mynt's own check, named. */
  judge: string;
  /** What it never does by itself. */
  never: string[];
  /** Only the workspace's owners and admins start it, and why. */
  managers: boolean;
  managersWhy: string;
  /** It asks for staging code reviews (so they must run on this Mynt). */
  reviews: boolean;
  appKinds: App["kind"][];
  /** How many fix rounds it may run, given the setting and its arguments. */
  maxRounds(setting: number, args: Record<string, unknown>): number;
  parseArgs(raw: Record<string, unknown>): Record<string, unknown>;
  /** Refuses a start it couldn't judge (no build yet, the wrong stage), in words. */
  precheck?(o: { app: App; deps: WorkflowDeps; args: Record<string, unknown> }): Promise<void>;
  next(ctx: RunContext): Promise<Decision>;
  /** While waiting for a person: what Mynt's records say now. A different value than when it began waiting resumes it. */
  waitFingerprint?(ctx: RunContext): Promise<string | null>;
}

// Never, for every workflow: the actions that stay a person's.
export const NEVER = ["deploy or put anything online", "promote or demote the app", "sign or approve anything", "unpublish anything"];
const SERIOUS = new Set(["critical", "high"]);
const short = (id: unknown) => String(id ?? "").slice(0, 8);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const bullets = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "None");
const signature = (xs: string[]) => [...xs].sort().join("|");

// ---- facts Mynt reads from its own records ----

type Check = { name: string; status: string; detail?: string };
export const failingChecks = (b: BuildFacts | null): Check[] => (b?.readiness ?? []).filter((c) => c.status === "fail");
export const checkOf = (b: BuildFacts | null, name: string): Check | null => (b?.readiness ?? []).find((c) => c.name === name) ?? null;
export function auditFindings(b: BuildFacts | null) {
  const m = b?.maxwell as { findings?: unknown[] } | null | undefined;
  return (Array.isArray(m?.findings) ? m!.findings : [])
    .filter((f): f is Record<string, unknown> => !!f && typeof f === "object")
    .map((f) => ({ severity: String(f.severity ?? "").toLowerCase(), title: String(f.title ?? "untitled"), file: typeof f.file === "string" ? f.file : null }))
    .filter((f) => SERIOUS.has(f.severity));
}
// What stopped a build that Mynt, not the app's code, has to put right (builds.ts AUDIT_NEXT: time, budget, a broken
// tool, a refusal, a stalled audit): its next step says nothing in the code needs changing.
export const myntSide = (b: BuildFacts | null) => !!b?.next_step && /^Nothing in your code needs changing/.test(b.next_step);
const checkLine = (c: Check) => `${c.name}: ${c.status}${c.detail ? ` (${clip(c.detail.replace(/\s+/g, " "), 600)})` : ""}`;
const findingLine = (f: { severity: string; title: string; file?: string | null; line?: number | null; id?: string }) => `${f.id ? `${f.id} ` : ""}[${f.severity}] ${f.title}${f.file ? ` in ${f.file}${f.line ? `:${f.line}` : ""}` : ""}`;
export function buildFailureText(b: BuildFacts) {
  return bullets([...failingChecks(b).map(checkLine), ...auditFindings(b).map((f) => `audit ${findingLine(f)}`), ...(b.error && !failingChecks(b).length ? [`error: ${clip(b.error, 600)}`] : [])]);
}

export type ReviewFinding = NonNullable<ReviewFacts["report"]>["findings"][number];
const seriousOf = (r: ReviewFacts) => (r.report?.findings ?? []).filter((f) => SERIOUS.has(f.severity));
const compactFinding = (f: ReviewFinding) => ({ id: f.id, severity: f.severity, title: f.title, file: f.file, line: f.line, scope_item: f.scope_item, quote: clip(f.quote, 400), recommendation: f.recommendation ? clip(f.recommendation, 600) : null });
const reviewFindingText = (fs: ReturnType<typeof compactFinding>[]) =>
  fs.length ? fs.map((f) => `- ${findingLine(f)}\n  quote: ${f.quote.replace(/\n/g, " ")}${f.recommendation ? `\n  recommendation: ${f.recommendation}` : ""}`).join("\n") : "None";

// ---- judgements and decisions ----

export interface Verdict {
  title: string;
  pass: boolean;
  // Why Mynt can't judge (a review that didn't complete, no build to judge): the run ends, failed, with this.
  fatal?: string;
  // Not a verdict on the work yet: the build verified, so Mynt reviews it next.
  then?: "review";
  measure: Measure | null;
  output: string;
  data?: Record<string, unknown>;
  build_id?: string | null;
  review_id?: string | null;
}
export const judged = (v: Verdict): Decision => ({
  do: "record",
  step: {
    kind: "judge",
    title: v.title,
    status: v.fatal ? "failed" : v.pass ? "passed" : "done",
    pass: v.fatal ? false : v.pass,
    measure: v.measure,
    output: v.fatal ?? v.output,
    build_id: v.build_id ?? null,
    review_id: v.review_id ?? null,
    data: { ...(v.data ?? {}), ...(v.then ? { then: v.then } : {}), ...(v.fatal ? { fatal: v.fatal } : {}) },
  },
});
export const end = (status: "succeeded" | "failed" | "capped", code: string, reason: string, more: { next?: NextAction | null; output?: Record<string, unknown> } = {}): Decision => ({ do: "end", status, code, reason, ...more });
export const review = (build_id: string, why: string): Decision => ({ do: "review", title: `Staging code review of build ${short(build_id)}`, build_id, input: why });

export interface LoopSpec {
  /** The first step, when nothing has been judged and nothing is waiting to be. */
  begin(ctx: RunContext): Promise<Decision>;
  judgeBuild(ctx: RunContext, b: BuildFacts, s: Step): Promise<Verdict>;
  judgeReview?(ctx: RunContext, r: ReviewFacts, s: Step): Promise<Verdict>;
  /** The fix round after a judgement that didn't pass. */
  fix(ctx: RunContext, j: Step): Promise<Decision>;
  /** After Mynt's judge passed (default: the run succeeds, with the judgement's words). */
  passed?(ctx: RunContext, j: Step): Promise<Decision>;
}

/**
 * The loop most workflows are: judge what just ended (a build, a review) with Mynt's own records; passed, it ends;
 * not passed, a fix round (a build the runner holds to the run's rounds and cap); no fewer problems than the round
 * before, or the same ones, it ends there (no progress).
 */
export async function loop(ctx: RunContext, spec: LoopSpec): Promise<Decision> {
  const s = ctx.unjudged();
  if (s?.kind === "review") {
    const r = s.review_id ? await ctx.deps.review(s.review_id) : null;
    if (!r || !spec.judgeReview) return judged({ title: "Mynt's judgement", pass: false, measure: null, output: "", fatal: "Mynt has no record of the review it asked for" });
    return judged(await spec.judgeReview(ctx, r, s));
  }
  if (s?.kind === "build") {
    const b = s.build_id ? await ctx.deps.build(s.build_id) : null;
    if (!b) return judged({ title: "Mynt's judgement", pass: false, measure: null, output: "", fatal: "Mynt has no record of the build it started" });
    return judged(await spec.judgeBuild(ctx, b, s));
  }
  const j = ctx.lastJudge();
  if (!j) return spec.begin(ctx);
  const data = j.data ?? {};
  if (typeof data.fatal === "string") return end("failed", "cannot_judge", data.fatal);
  if (j.pass) return spec.passed ? spec.passed(ctx, j) : end("succeeded", "passed", j.output ?? "Mynt's checks pass");
  if (data.then === "review" && typeof data.build_id === "string") return review(data.build_id, "The fix passed Mynt's verification: Mynt reviews it again");
  const prev = noProgress(ctx, j);
  if (prev)
    return end(
      "failed",
      "no_progress",
      `The last round made no progress: Mynt counted ${j.measure!.count} problem(s) left, ${j.measure!.count > prev.measure!.count ? "more than" : "the same ones as"} the round before (${prev.measure!.count}). Ending here rather than spending more. ${clip(j.output ?? "", 600)}`,
      { output: { left: data } },
    );
  return spec.fix(ctx, j);
}

/** A judgement of a build that didn't pass Mynt's verification: fix again from it, with its failures. */
export function unverified(b: BuildFacts, extra: Record<string, unknown> = {}): Verdict {
  const failing = failingChecks(b);
  const audit = auditFindings(b);
  const names = [...failing.map((c) => c.name), ...audit.map((f) => `audit:${f.title}`)];
  return {
    title: `Mynt's verification of build ${short(b.id)}`,
    pass: false,
    ...(myntSide(b) ? { fatal: `Build ${short(b.id)} was stopped by something on Mynt's side, not in the app's code: ${clip(b.error ?? "", 600)} ${b.next_step ?? ""}`.trim() } : {}),
    measure: { metric: "verification", count: Math.max(1, names.length), signature: signature(names.length ? names : [b.status, b.error ?? ""]) },
    output: `Build ${short(b.id)} ended ${b.status} and didn't pass Mynt's verification: ${names.length ? names.join(", ") : clip(b.error ?? "no reason recorded", 300)}`,
    data: { from: b.id, checks: buildFailureText(b), ...extra },
    build_id: b.id,
  };
}

const noArgs = (raw: Record<string, unknown>) => {
  const extra = Object.keys(raw).filter((k) => raw[k] !== undefined);
  if (extra.length) throw new WorkflowRunError(`This workflow takes no arguments (got ${extra.join(", ")})`);
  return {};
};
const rounds = (setting: number) => setting;
async function needsBuild({ app, deps }: { app: App; deps: WorkflowDeps }) {
  if (!(await deps.latestBuild(app.id))) throw new WorkflowRunError("This app has no build yet: build it first from the builder chat, then run this");
}
async function needsVerifiedBuild({ app, deps }: { app: App; deps: WorkflowDeps }) {
  if (!(await deps.latestBuild(app.id, true))) throw new WorkflowRunError("This app has no build that passed Mynt's verification yet: /audit-fix gets the latest one there");
}
// A staging code review is for an app that is an idea or in Staging (production-reviews.ts).
async function notInProduction({ app, deps }: { app: App; deps: WorkflowDeps }) {
  if ((await deps.stage(app)) === "production")
    throw new WorkflowRunError("This app is in Production: this workflow asks for staging code reviews, which are for an app that is an idea or in Staging. A build for Production needs the full production code review");
}

// ---- /infosec-loop ----

const infosecLoop: WorkflowDef = {
  kind: "infosec-loop",
  title: "Infosec loop",
  summary: "Staging code review, then the coding agent fixes the verified findings, until no critical or high finding is left",
  judge: "Mynt's staging code review of the newest verified build: complete, with no critical or high finding whose quote Mynt found in the source",
  never: NEVER,
  managers: true,
  managersWhy: "each round asks for a staging code review, on the workspace's review allowance",
  reviews: true,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  async precheck(o) {
    await needsVerifiedBuild(o);
    await notInProduction(o);
  },
  next: (ctx) =>
    loop(ctx, {
      async begin(ctx) {
        const v = await ctx.deps.latestBuild(ctx.app.id, true);
        if (!v) return end("failed", "cannot_judge", "This app has no build that passed Mynt's verification to review");
        return review(v.id, "The app's newest verified build");
      },
      async judgeReview(_ctx, r) {
        if (r.status !== "complete" || !r.report)
          return { title: "Mynt's judgement of the review", pass: false, measure: null, output: "", fatal: `The staging code review didn't complete (${r.status})${r.reason ? `: ${r.reason}` : ""}. ${r.next_step ?? ""}`.trim(), review_id: r.id, build_id: r.build_id };
        const serious = seriousOf(r).map(compactFinding);
        return {
          title: "Mynt's judgement of the review",
          pass: serious.length === 0,
          measure: { metric: "serious_findings", count: serious.length, signature: signature(serious.map((f) => `${f.file}|${f.title}`)) },
          output: serious.length ? `${serious.length} critical or high finding(s) Mynt verified: ${serious.map((f) => f.title).join("; ")}` : "No critical or high finding in Mynt's staging code review",
          data: { build_id: r.build_id, findings: serious },
          review_id: r.id,
          build_id: r.build_id,
        };
      },
      async judgeBuild(_ctx, b) {
        if (b.status === "succeeded") return { title: `Mynt's verification of build ${short(b.id)}`, pass: false, then: "review", measure: null, output: `Build ${short(b.id)} passed Mynt's verification; Mynt reviews it next`, data: { build_id: b.id }, build_id: b.id };
        return unverified(b);
      },
      async fix(ctx, j) {
        const lastReview = [...ctx.steps].reverse().find((s) => s.kind === "judge" && s.measure?.metric === "serious_findings");
        const findings = (lastReview?.data?.findings as ReturnType<typeof compactFinding>[] | undefined) ?? [];
        const from = (j.data?.from as string | undefined) ?? (j.data?.build_id as string);
        return {
          do: "build",
          title: `Round ${ctx.round + 1}: fix ${findings.length} verified finding(s)`,
          goal: ctx.brief({ build: short(lastReview?.build_id ?? from), findings: reviewFindingText(findings), checks: j.measure?.metric === "verification" ? String(j.data?.checks ?? "") : "" }),
          input: `${findings.length} finding(s) from Mynt's staging code review${j.measure?.metric === "verification" ? ", and the last fix's failed verification" : ""}`,
          continue_from: from,
        };
      },
    }),
};

// ---- /audit-fix ----

// The checks a build's own code can't fix: a secret only in the repository's history is rotated by a person.
const PERSON_CHECKS = new Set(["secrets_history"]);
function auditVerdict(b: BuildFacts): Verdict {
  if (myntSide(b))
    return {
      title: `Mynt's verification of build ${short(b.id)}`,
      pass: false,
      measure: null,
      output: "",
      fatal: `What stopped build ${short(b.id)} is on Mynt's side, not in the app's code: ${clip(b.error ?? "", 600)} ${b.next_step ?? ""}`.trim(),
      build_id: b.id,
    };
  const failing = failingChecks(b).filter((c) => !PERSON_CHECKS.has(c.name));
  const audit = auditFindings(b);
  const person = (b.readiness ?? []).filter((c) => PERSON_CHECKS.has(c.name) && c.status !== "pass").map((c) => `${checkLine(c)}: a person rotates these keys; a new build can't remove them from history`);
  const names = [...failing.map((c) => c.name), ...audit.map((f) => `audit:${f.title}`)];
  const fixable = names.length + (b.status !== "succeeded" && !names.length ? 1 : 0);
  return {
    title: `Mynt's verification of build ${short(b.id)}`,
    pass: fixable === 0,
    measure: { metric: "app_fixable", count: fixable, signature: signature(names.length ? names : [b.status]) },
    output: fixable ? `Build ${short(b.id)} (${b.status}): ${names.length ? names.join(", ") : clip(b.error ?? "didn't pass", 300)}` : `Build ${short(b.id)} passed every check the app's code can fix`,
    data: {
      from: b.id,
      checks: bullets([...failing.map(checkLine), ...(b.status !== "succeeded" && !names.length && b.error ? [`error: ${clip(b.error, 600)}`] : [])]),
      findings: bullets(audit.map(findingLine)),
      image_scan: checkOf(b, "image_scan") ? checkLine(checkOf(b, "image_scan")!) : "Not measured: this build has no image scan",
      not_app: person,
    },
    build_id: b.id,
  };
}
const auditFix: WorkflowDef = {
  kind: "audit-fix",
  title: "Audit fix",
  summary: "Fix what the latest build's audit, image scan and readiness checks found that the app can fix; list what only Mynt or a person can",
  judge: "Mynt's verification of the new build in a clean sandbox: every readiness check, the independent audit and the image scan the app's code can fix",
  never: NEVER,
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  precheck: needsBuild,
  next: (ctx) =>
    loop(ctx, {
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id);
        if (!b) return end("failed", "cannot_judge", "This app has no build to read");
        return judged(auditVerdict(b));
      },
      judgeBuild: async (_ctx, b) => auditVerdict(b),
      async fix(ctx, j) {
        return {
          do: "build",
          title: `Round ${ctx.round + 1}: fix ${j.measure?.count ?? 0} check(s) and finding(s)`,
          goal: ctx.brief({ build: short(j.data?.from), checks: String(j.data?.checks ?? ""), findings: String(j.data?.findings ?? ""), image_scan: String(j.data?.image_scan ?? ""), not_app: bullets((j.data?.not_app as string[]) ?? []) }),
          input: j.output ?? "",
          continue_from: j.data?.from as string,
        };
      },
      async passed(_ctx, j) {
        const person = (j.data?.not_app as string[] | undefined) ?? [];
        return end("succeeded", "passed", `${j.output}.${person.length ? ` Left for a person: ${person.join("; ")}` : ""}`, { output: { person } });
      },
    }),
};

// ---- /test-loop <area> ----

function testsVerdict(b: BuildFacts): Verdict {
  const tests = checkOf(b, "tests");
  const others = failingChecks(b).filter((c) => c.name !== "tests");
  if (!tests && b.status !== "succeeded" && myntSide(b)) return unverified(b);
  const pass = tests?.status === "pass";
  return {
    title: `Mynt's tests check on build ${short(b.id)}`,
    pass,
    measure: { metric: "tests", count: pass ? 0 : 1, signature: tests ? `${tests.status}|${tests.detail ?? ""}` : `missing|${b.status}` },
    output: tests ? `tests: ${tests.status}${tests.detail ? ` (${clip(tests.detail.replace(/\s+/g, " "), 400)})` : ""}` : `Not measured: build ${short(b.id)} ended ${b.status} before Mynt ran its tests check`,
    data: { from: b.id, tests: tests ? checkLine(tests) : "Not measured", checks: bullets(others.map(checkLine)), others: others.map((c) => c.name) },
    build_id: b.id,
  };
}
const testLoop: WorkflowDef = {
  kind: "test-loop",
  title: "Test loop",
  argHint: "<area>",
  summary: "The coding agent writes or extends tests for an area; Mynt runs them in its clean sandbox until its tests check passes",
  judge: "Mynt's own tests check, run in its clean verification sandbox on the new build",
  never: NEVER,
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs(raw) {
    const area = typeof raw.area === "string" ? raw.area.replace(/\s+/g, " ").trim() : "";
    if (area.length < 2) throw new WorkflowRunError("Say which area to test: /test-loop <area>, for example /test-loop sign-up");
    if (area.length > 200) throw new WorkflowRunError("Name the area in under 200 characters");
    const extra = Object.keys(raw).filter((k) => k !== "area" && raw[k] !== undefined);
    if (extra.length) throw new WorkflowRunError(`/test-loop takes only an area (got ${extra.join(", ")})`);
    return { area };
  },
  precheck: needsBuild,
  next: (ctx) =>
    loop(ctx, {
      // Tests are written first, whatever the last build said: the area's tests may not exist yet.
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id);
        if (!b) return end("failed", "cannot_judge", "This app has no build to continue from");
        const v = testsVerdict(b);
        return testBuild(ctx, { from: b.id, tests: String(v.data?.tests), checks: String(v.data?.checks), output: "The latest build's tests check" });
      },
      judgeBuild: async (_ctx, b) => testsVerdict(b),
      fix: async (ctx, j) => testBuild(ctx, { from: j.data?.from as string, tests: String(j.data?.tests), checks: String(j.data?.checks), output: j.output ?? "" }),
      async passed(_ctx, j) {
        const others = (j.data?.others as string[] | undefined) ?? [];
        return end("succeeded", "passed", `Mynt's tests check passes.${others.length ? ` Other checks still fail on that build (${others.join(", ")}): /audit-fix takes those on` : ""}`);
      },
    }),
};
function testBuild(ctx: RunContext, o: { from: string; tests: string; checks: string; output: string }): Decision {
  const area = String(ctx.run.args.area);
  return {
    do: "build",
    title: `Round ${ctx.round + 1}: tests for ${clip(area, 80)}`,
    goal: ctx.brief({ area, build: short(o.from), tests: o.tests, checks: o.checks }),
    input: o.output,
    continue_from: o.from,
  };
}

// ---- /secrets-sweep ----

// The staging review's scope items that confirm a sweep (schemas/staging-review-scope.json).
export const SECRETS_ITEMS = ["secrets_keys", "mynt_server_routes"];
function secretsBuildVerdict(b: BuildFacts): Verdict {
  if (b.status !== "succeeded") return unverified(b, { secrets: secretsText(b) });
  return { title: `Mynt's secrets scan of build ${short(b.id)}`, pass: false, then: "review", measure: null, output: `${checkLine(checkOf(b, "secrets_scan") ?? { name: "secrets_scan", status: "pass" })}; Mynt's staging code review checks the rest`, data: { build_id: b.id, secrets: secretsText(b) }, build_id: b.id };
}
const secretsText = (b: BuildFacts | null) =>
  bullets(["secrets_scan", "secrets_history"].map((n) => checkOf(b, n)).map((c, i) => (c ? checkLine(c) : `${i ? "secrets_history" : "secrets_scan"}: Not measured on this build`)));
const secretsSweep: WorkflowDef = {
  kind: "secrets-sweep",
  title: "Secrets sweep",
  summary: "Remove key-shaped values and any way the app could hold or forward Mynt's app key; Mynt's secrets scans and staging code review confirm",
  judge: "Mynt's secrets scan of the new build passes, and Mynt's staging code review answers its secrets and Mynt-server-route items with no finding",
  never: NEVER,
  managers: true,
  managersWhy: "it asks for a staging code review, on the workspace's review allowance",
  reviews: true,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  async precheck(o) {
    await needsBuild(o);
    await notInProduction(o);
  },
  next: (ctx) =>
    loop(ctx, {
      // The sweep comes first: the agent removes what it finds, then Mynt's scan and review confirm.
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id);
        if (!b) return end("failed", "cannot_judge", "This app has no build to continue from");
        return { do: "build", title: "Round 1: sweep for secrets and the app key", goal: ctx.brief({ build: short(b.id), secrets: secretsText(b), findings: "" }), input: "The latest build's secrets checks", continue_from: b.id };
      },
      judgeBuild: async (_ctx, b) => secretsBuildVerdict(b),
      async judgeReview(_ctx, r) {
        if (r.status !== "complete" || !r.report)
          return { title: "Mynt's judgement of the review", pass: false, measure: null, output: "", fatal: `The staging code review didn't complete (${r.status})${r.reason ? `: ${r.reason}` : ""}. ${r.next_step ?? ""}`.trim(), review_id: r.id, build_id: r.build_id };
        const items = r.report.scope.filter((i) => SECRETS_ITEMS.includes(i.id));
        const unanswered = items.filter((i) => !i.ok).map((i) => `${i.title}: ${i.problem ?? i.status}`);
        const found = r.report.findings.filter((f) => f.scope_item && SECRETS_ITEMS.includes(f.scope_item)).map(compactFinding);
        const count = found.length + unanswered.length;
        return {
          title: "Mynt's judgement of the review's secrets items",
          pass: count === 0,
          measure: { metric: "secrets", count, signature: signature([...found.map((f) => `${f.file}|${f.title}`), ...unanswered]) },
          output: count ? `${found.length} finding(s) on secrets or Mynt's server routes${unanswered.length ? `; not covered: ${unanswered.join("; ")}` : ""}` : "Mynt's staging code review found nothing on secrets or Mynt's server routes",
          data: { build_id: r.build_id, from: r.build_id, findings: found, unanswered },
          review_id: r.id,
          build_id: r.build_id,
        };
      },
      async fix(ctx, j) {
        const from = (j.data?.from as string | undefined) ?? (j.data?.build_id as string);
        const b = await ctx.deps.build(from);
        const found = (j.data?.findings as ReturnType<typeof compactFinding>[] | undefined) ?? [];
        return {
          do: "build",
          title: `Round ${ctx.round + 1}: sweep again`,
          goal: ctx.brief({ build: short(from), secrets: j.measure?.metric === "verification" ? String(j.data?.checks ?? "") : secretsText(b), findings: reviewFindingText(found) }),
          input: j.output ?? "",
          continue_from: from,
        };
      },
      async passed(ctx, j) {
        const b = j.build_id ? await ctx.deps.build(j.build_id) : null;
        const history = checkOf(b, "secrets_history");
        const person = history && history.status !== "pass" ? [`${checkLine(history)}: a person rotates these keys; a new build can't remove them from history`] : [];
        return end("succeeded", "passed", `${j.output}, and Mynt's secrets scan passes.${person.length ? ` Left for a person: ${person.join("; ")}` : ""}`, { output: { person } });
      },
    }),
};


// ---- the person's actions a workflow points to (it never takes them) ----

// The promotion checks a new build can fix: the build's own verification, its audit and its findings, and whether it runs.
export const CODE_CHECKS = new Set(["build_verified", "audit_passed", "audit_findings", "app_runs"]);
const failed = (c: PromotionCheck) => c.status === "fail" || c.status === "pending";
/** What a person does about a promotion check a build can't fix, as Studio labels the button. */
export function personAction(c: Pick<PromotionCheck, "id" | "label" | "detail">): NextAction {
  const why = clip(`${c.label}: ${c.detail}`, 500);
  switch (c.id) {
    case "hosting_healthy":
      return { label: "Put online", action: "deploy_app", who: "owner_or_admin", why };
    case "production_code_review":
      return { label: "Request production review", action: "request_production_review", tab: "security", who: "owner_or_admin", why };
    case "admin_signoff":
      return { label: "Request sign-off", action: "request_promotion_signoff", who: "owner_or_admin", why };
    case "licences":
      return { label: "Set target states and licences", action: "set_app_target_states", tab: "products", who: "owner_or_admin", why };
    case "program_agreements":
      return { label: "Open Agreements", action: "open", tab: "agreements", who: "owner_or_admin", why };
    case "signed_images":
      return { label: "Ask a Mynt admin", action: "open", who: "mynt_admin", why };
    default:
      return { label: `Open ${c.label}`, action: "open", tab: "activity", who: "owner_or_admin", why };
  }
}
// The order a person takes them in on the way to Production: running it, the full review, the firms' side, sign-off.
const PERSON_ORDER = ["hosting_healthy", "production_code_review", "licences", "program_agreements", "webhooks", "program_gate", "signed_images", "admin_signoff"];
const personFirst = (cs: PromotionCheck[]) => [...cs].sort((a, b) => (PERSON_ORDER.indexOf(a.id) + 1 || 99) - (PERSON_ORDER.indexOf(b.id) + 1 || 99));
const checkWords = (c: PromotionCheck) => `${c.label} (${c.id}): ${c.status}${c.detail ? `: ${clip(c.detail.replace(/\s+/g, " "), 500)}` : ""}`;

/** Mynt's promotion checks towards `to`, split into what a build can fix and what needs a person. */
async function stageVerdict(ctx: RunContext, to: "staging" | "production", title: string): Promise<Verdict> {
  const stage = await ctx.deps.stage(ctx.app);
  const checks = await ctx.deps.checks(ctx.app, stage, to);
  const b = await ctx.deps.latestBuild(ctx.app.id);
  const code = checks.checks.filter((c) => failed(c) && CODE_CHECKS.has(c.id));
  const person = personFirst(checks.checks.filter((c) => failed(c) && !CODE_CHECKS.has(c.id)));
  return {
    title,
    pass: code.length === 0,
    measure: { metric: `checks_${to}`, count: code.length, signature: signature(code.map((c) => `${c.id}|${c.detail}`)) },
    output: code.length ? `${code.length} check(s) a build can fix: ${code.map((c) => c.label).join(", ")}` : `Every ${to === "production" ? "Production" : "Staging"} check a build can fix passes${person.length ? `; ${person.length} need a person` : ""}`,
    data: {
      from: b?.id ?? null,
      stage,
      to,
      can_promote: checks.can_promote,
      checks: bullets(code.map(checkWords)),
      build_checks: b ? buildFailureText(b) : "None",
      findings: bullets(auditFindings(b).map(findingLine)),
      person: person.map((c) => ({ id: c.id, label: c.label, status: c.status, detail: clip(c.detail ?? "", 600), action: personAction(c) })),
    },
    build_id: b?.id ?? null,
  };
}
type PersonItem = { id: string; label: string; status: string; detail: string; action: NextAction };
const personText = (j: Step) => bullets(((j.data?.person as PersonItem[] | undefined) ?? []).map((p) => `${p.label}: ${p.detail} (a person: ${p.action.label})`));

// ---- /production-ready ----

const productionReady: WorkflowDef = {
  kind: "production-ready",
  title: "Production ready",
  summary: "Runs every Production check, has the coding agent fix what code can fix, and lists what needs a person, with links",
  judge: "Mynt's Production promotion checks, computed from its own records: every check a build can fix passes",
  never: NEVER,
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  precheck: needsBuild,
  next: (ctx) =>
    loop(ctx, {
      begin: async (ctx) => judged(await stageVerdict(ctx, "production", "Mynt's Production checks")),
      judgeBuild: async (ctx, b) => (b.status === "succeeded" ? stageVerdict(ctx, "production", "Mynt's Production checks") : unverified(b)),
      async fix(ctx, j) {
        const from = (j.data?.from as string | null) ?? (await ctx.deps.latestBuild(ctx.app.id))?.id ?? null;
        if (!from) return end("failed", "cannot_judge", "This app has no build to continue from");
        return { do: "build", title: `Round ${ctx.round + 1}: fix ${j.measure?.count ?? 0} Production check(s)`, goal: ctx.brief({ build: short(from), checks: String(j.data?.checks ?? ""), build_checks: String(j.data?.build_checks ?? ""), findings: String(j.data?.findings ?? ""), person: personText(j) }), input: j.output ?? "", continue_from: from };
      },
      async passed(_ctx, j) {
        const person = (j.data?.person as PersonItem[] | undefined) ?? [];
        if (!person.length)
          return end("succeeded", "passed", j.data?.can_promote ? "Every Production check passes: an owner or admin can move the app to Production" : String(j.output), {
            next: j.data?.can_promote ? { label: "Move to production", action: "promote_app", to_stage: "production", who: "owner_or_admin", why: "Every Production check passes" } : null,
          });
        return end("succeeded", "needs_person", `Every Production check a build can fix passes. ${person.length} need a person: ${person.map((p) => p.label).join(", ")}`, { next: person[0].action, output: { person } });
      },
    }),
};

// ---- /go-live ----

async function goLiveFingerprint(ctx: RunContext) {
  const stage = await ctx.deps.stage(ctx.app);
  const checks = stage === "production" ? await ctx.deps.checks(ctx.app, "production", "production") : await ctx.deps.checks(ctx.app, stage, stage === "idea" ? "staging" : "production");
  const hosted = await ctx.deps.hosted(ctx.app.id);
  return [stage, hosted?.build_id ?? "-", checks.signoff?.status ?? "-", ...checks.checks.filter(failed).map((c) => c.id).sort()].join("|");
}
const goLive: WorkflowDef = {
  kind: "go-live",
  title: "Go live",
  summary: "Walks the app from Idea to Staging to Production: runs the checks and fixes at each step, then stops at the next labelled action for you",
  judge: "Mynt's promotion checks for the next stage, computed from its own records, at every step",
  never: NEVER,
  managers: true,
  managersWhy: "it walks the app towards Production, whose actions are theirs",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  precheck: needsBuild,
  waitFingerprint: goLiveFingerprint,
  async next(ctx) {
    const target = async () => {
      const stage = await ctx.deps.stage(ctx.app);
      return { stage, to: (stage === "idea" ? "staging" : "production") as "staging" | "production" };
    };
    return loop(ctx, {
      async begin(ctx) {
        const { to } = await target();
        return judged(await stageVerdict(ctx, to, `Mynt's ${to === "staging" ? "Staging" : "Production"} checks`));
      },
      async judgeBuild(ctx, b) {
        if (b.status !== "succeeded") return unverified(b);
        const { to } = await target();
        return stageVerdict(ctx, to, `Mynt's ${to === "staging" ? "Staging" : "Production"} checks`);
      },
      async fix(ctx, j) {
        const from = (j.data?.from as string | null) ?? null;
        if (!from) return end("failed", "cannot_judge", "This app has no build to continue from");
        return { do: "build", title: `Round ${ctx.round + 1}: fix ${j.measure?.count ?? 0} check(s) for ${j.data?.to ?? "the next stage"}`, goal: ctx.brief({ stage: String(j.data?.to ?? "the next stage"), build: short(from), checks: String(j.data?.checks ?? ""), build_checks: String(j.data?.build_checks ?? ""), findings: String(j.data?.findings ?? ""), person: personText(j) }), input: j.output ?? "", continue_from: from };
      },
      async passed(ctx, j) {
        // The person acted since this judgement: judge again, at the stage the app is in now.
        if (ctx.last()?.kind === "person") {
          const { to } = await target();
          return judged(await stageVerdict(ctx, to, `Mynt's ${to === "staging" ? "Staging" : "Production"} checks`));
        }
        const { stage, to } = await target();
        if (stage === "production") {
          const now = await ctx.deps.checks(ctx.app, "production", "production");
          if (now.can_promote) return end("succeeded", "passed", "The app is in Production, and every Production check passes");
        }
        const person = (j.data?.person as PersonItem[] | undefined) ?? [];
        const next: NextAction = person.length
          ? person[0].action
          : j.data?.can_promote
            ? { label: to === "staging" ? "Move to staging" : "Move to production", action: "promote_app", to_stage: to, who: "owner_or_admin", why: `Every ${to === "staging" ? "Staging" : "Production"} check passes` }
            : { label: "Open the promotion checks", action: "open", tab: "activity", who: "owner_or_admin", why: String(j.output) };
        return { do: "wait", code: "waiting", reason: `${j.output}. Next: ${next.label}. The run goes on by itself once Mynt sees it done`, next, fingerprint: await goLiveFingerprint(ctx), output: { stage, to, person } };
      },
    });
  },
};

// ---- /compliance-signoff ----

const SCREENSHOTS = { available: false, why: "Mynt has no screenshot facility for previews yet: whoever signs opens the build's preview to see it" };
async function complianceVerdict(ctx: RunContext, b: BuildFacts): Promise<Verdict> {
  const products = await ctx.deps.products(ctx.app);
  const lint = lintExperience(ctx.app, products);
  const disclosures = checkOf(b, "disclosures");
  const required = products.flatMap((p) => (p.build_terms?.required_disclosures ?? []).map((text) => ({ product: p.product.name, text })));
  const stage = await ctx.deps.stage(ctx.app);
  const checks: PromotionChecks = await ctx.deps.checks(ctx.app, stage, "production");
  const licences = checks.checks.find((c) => c.id === "licences") ?? null;
  // In the code (a build fixes it): the required disclosures, as Mynt's verification found them in the source.
  const code = disclosures?.status === "fail" ? [checkLine(disclosures)] : !disclosures && required.length ? [`disclosures: Not measured on build ${short(b.id)}`] : [];
  // On the app's record and the firms' side (a person fixes it): the actions the app declares, its declared
  // disclosures and wording, and the licences where it serves.
  const person = [
    ...lint.checks.filter((c) => c.status === "fail").map((c) => `${c.name} for ${c.product_id}: ${c.message} (the app's own record: an owner or admin edits it)`),
    ...(licences && failed(licences) ? [`${licences.label}: ${licences.detail}`] : []),
  ];
  const terms = products.map((p) => `- ${p.product.name}: permitted actions ${(p.build_terms?.permitted_actions ?? []).join(", ") || "display, compare, deep_link"}; required disclosures ${(p.build_terms?.required_disclosures ?? []).map((d) => `"${d}"`).join("; ") || "none"}; banned phrases ${(p.build_terms?.banned_phrases ?? []).join(", ") || "none"}`).join("\n");
  return {
    title: `Mynt's compliance checks of build ${short(b.id)}`,
    pass: code.length === 0,
    measure: { metric: "compliance_code", count: code.length, signature: signature(code) },
    output: code.length ? `In the code: ${code.join("; ")}` : `The required disclosures are in the source${person.length ? `; ${person.length} item(s) need a person` : ""}`,
    data: {
      from: b.id,
      checks: bullets(code),
      terms: terms || "None",
      person,
      pack: {
        app: { id: ctx.app.id, name: ctx.app.name, stage },
        build: { id: b.id, commit_sha: b.commit_sha, status: b.status },
        disclosures: disclosures ?? null,
        required_disclosures: required,
        terms_checks: lint.checks,
        promotion_checks: checks.checks.map((c) => ({ id: c.id, label: c.label, status: c.status, detail: c.detail })),
        needs_admin_signoff: checks.needs_admin_signoff,
        screenshots: SCREENSHOTS,
      },
    },
    build_id: b.id,
  };
}
async function complianceFingerprint(ctx: RunContext) {
  return `${await ctx.deps.stage(ctx.app)}|${(await ctx.deps.hosted(ctx.app.id))?.build_id ?? "-"}`;
}
const complianceSignoff: WorkflowDef = {
  kind: "compliance-signoff",
  title: "Compliance sign-off",
  summary: "Checks each product's required disclosures, permitted actions and licences; fixes what code can; assembles a sign-off pack and asks a Mynt admin to sign",
  judge: "Mynt's disclosures check of the verified build, its build-terms checks of the app and its licence check; a Mynt admin signs, never Mynt's checks or the agent",
  never: NEVER,
  managers: true,
  managersWhy: "it asks Mynt's admins for a production sign-off",
  reviews: false,
  appKinds: ["app"],
  maxRounds: rounds,
  parseArgs: noArgs,
  precheck: needsVerifiedBuild,
  waitFingerprint: complianceFingerprint,
  next: (ctx) =>
    loop(ctx, {
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id, true);
        if (!b) return end("failed", "cannot_judge", "This app has no build that passed Mynt's verification");
        return judged(await complianceVerdict(ctx, b));
      },
      judgeBuild: async (ctx, b) => (b.status === "succeeded" ? complianceVerdict(ctx, b) : unverified(b)),
      async fix(ctx, j) {
        const from = j.data?.from as string;
        return { do: "build", title: `Round ${ctx.round + 1}: meet the products' build terms`, goal: ctx.brief({ build: short(from), checks: String(j.data?.checks ?? ""), terms: String(j.data?.terms ?? "") }), input: j.output ?? "", continue_from: from };
      },
      async passed(ctx, j) {
        const person = (j.data?.person as string[] | undefined) ?? [];
        const pack = ctx.steps.find((s) => s.kind === "pack");
        if (!pack) return { do: "record", step: { kind: "pack", title: "Sign-off pack", status: "done", output: `Checks and evidence for build ${short(j.build_id)}; screenshots: not available (${SCREENSHOTS.why})`, data: { ...(j.data?.pack as Record<string, unknown>), person }, build_id: j.build_id ?? null } };
        const signoff = ctx.last("signoff");
        // Asked again after the person's step (the build went online, the app moved to Staging).
        if (!signoff || (signoff.status === "failed" && ctx.last()?.kind === "person")) return { do: "signoff", title: "Ask a Mynt admin to sign off", input: `Build ${short(j.build_id)} with its sign-off pack` };
        if (signoff.status === "done")
          return end("succeeded", "signoff_requested", `${signoff.output}. A Mynt admin signs it off; Mynt's checks and the agent never do.${person.length ? ` Also for a person: ${person.join("; ")}` : ""}`, {
            next: { label: "Wait for a Mynt admin's sign-off", action: "decide_promotion_signoff", who: "mynt_admin", why: "A person always signs" },
            output: { pack: pack.data, person },
          });
        const why = signoff.output ?? "";
        if (/doesn't need an admin's sign-off/.test(why)) return end("succeeded", "no_signoff_needed", `This app doesn't need a Mynt admin's sign-off: the pack is kept with the run.${person.length ? ` For a person: ${person.join("; ")}` : ""}`, { output: { pack: pack.data, person } });
        const next: NextAction | null = /deploy build .* on Mynt's hosting first/.test(why)
          ? { label: "Put online", action: "deploy_app", who: "owner_or_admin", why: clip(why, 500) }
          : /and the app is in idea/.test(why)
            ? { label: "Move to staging", action: "promote_app", to_stage: "staging", who: "owner_or_admin", why: clip(why, 500) }
            : null;
        if (!next) return end("failed", "signoff_refused", `Mynt couldn't ask for the sign-off: ${why}`, { output: { pack: pack.data, person } });
        return { do: "wait", code: "waiting", reason: `The sign-off pack is ready. Before a Mynt admin can sign: ${next.label}. The run asks for the sign-off by itself once that's done`, next, fingerprint: await complianceFingerprint(ctx), output: { pack: pack.data, person } };
      },
    }),
};

// ---- /disclosure-check ----

async function disclosureVerdict(ctx: RunContext, b: BuildFacts): Promise<Verdict> {
  const products = await ctx.deps.products(ctx.app);
  const required = products.flatMap((p) => (p.build_terms?.required_disclosures ?? []).map((text) => ({ product: p.product.name, text })));
  const row = checkOf(b, "disclosures");
  const missing = row?.status === "fail";
  const pass = !required.length || row?.status === "pass";
  const words = !required.length ? "No product of this app requires a disclosure" : row ? checkLine(row) : `Not measured: build ${short(b.id)} has no disclosures check`;
  return {
    title: `Mynt's disclosures check of build ${short(b.id)}`,
    pass,
    measure: { metric: "disclosures", count: pass ? 0 : missing ? Math.max(1, (row?.detail?.split(" | ").length ?? 1)) : required.length, signature: row?.detail ?? `missing|${b.id}` },
    output: words,
    data: { from: b.id, disclosures: words, terms: bullets(required.map((r) => `${r.product}: "${r.text}"`)), required },
    build_id: b.id,
  };
}
const disclosureCheck: WorkflowDef = {
  kind: "disclosure-check",
  title: "Disclosure check",
  argHint: "[fix]",
  summary: "Reports whether each product's required disclosures are in the app's source; with fix, one round to add the missing ones",
  judge: "Mynt's disclosures check: every disclosure the app's products require, searched for in the verified source",
  never: NEVER,
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app"],
  maxRounds: (_s, args) => (args.fix ? 1 : 0),
  parseArgs(raw) {
    const extra = Object.keys(raw).filter((k) => k !== "fix" && raw[k] !== undefined);
    if (extra.length) throw new WorkflowRunError(`/disclosure-check takes only fix (got ${extra.join(", ")})`);
    return { fix: raw.fix === true };
  },
  precheck: needsBuild,
  next: (ctx) =>
    loop(ctx, {
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id);
        if (!b) return end("failed", "cannot_judge", "This app has no build to read");
        return judged(await disclosureVerdict(ctx, b));
      },
      judgeBuild: async (ctx, b) => (b.status === "succeeded" || checkOf(b, "disclosures") ? disclosureVerdict(ctx, b) : unverified(b)),
      async fix(ctx, j) {
        if (!ctx.run.args.fix)
          return end("failed", "not_passed", `${j.output}. Nothing was changed: run /disclosure-check fix for one fix round, or /compliance-signoff`, { output: { disclosures: j.data?.disclosures, required: j.data?.required } });
        const from = j.data?.from as string;
        return { do: "build", title: "Fix round: show the missing disclosures", goal: ctx.brief({ build: short(from), disclosures: String(j.data?.disclosures ?? ""), terms: String(j.data?.terms ?? "") }), input: j.output ?? "", continue_from: from };
      },
      passed: async (_ctx, j) => end("succeeded", "passed", String(j.output), { output: { disclosures: j.data?.disclosures, required: j.data?.required } }),
    }),
};

// ---- /risk-assess ----

export interface RiskDraft {
  title: string;
  category: (typeof RISK_CATEGORIES)[number];
  likelihood: number;
  impact: number;
  description: string;
  mitigation: string;
}
/** The agent's drafts, as Mynt accepts them: the register's own fields and ranges, none already on the register. */
export function riskDrafts(report: unknown, existing: string[]): { drafts: RiskDraft[]; dropped: { title: string; why: string }[] } {
  const list = (report as { risk_drafts?: unknown } | null)?.risk_drafts;
  const have = new Set(existing.map((t) => t.trim().toLowerCase()));
  const drafts: RiskDraft[] = [];
  const dropped: { title: string; why: string }[] = [];
  for (const d of (Array.isArray(list) ? list : []).slice(0, 30)) {
    const r = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
    const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").trim() : "";
    const why =
      title.length < 3 || title.length > 200
        ? "its title isn't 3 to 200 characters"
        : !(RISK_CATEGORIES as readonly string[]).includes(String(r.category))
          ? `its category isn't one of ${RISK_CATEGORIES.join(", ")}`
          : ![r.likelihood, r.impact].every((n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 5)
            ? "its likelihood and impact aren't whole numbers from 1 to 5"
            : have.has(title.toLowerCase())
              ? "a risk with this title is already on the register, or drafted twice"
              : null;
    if (why) {
      dropped.push({ title: clip(title || "untitled", 200), why });
      continue;
    }
    have.add(title.toLowerCase());
    drafts.push({ title, category: r.category as RiskDraft["category"], likelihood: r.likelihood as number, impact: r.impact as number, description: clip(String(r.description ?? ""), 4000), mitigation: clip(String(r.mitigation ?? ""), 4000) });
    if (drafts.length === 12) break;
  }
  return { drafts, dropped };
}
const riskAssess: WorkflowDef = {
  kind: "risk-assess",
  title: "Risk assessment",
  summary: "The coding agent drafts risk register entries from what the app does and its products; an owner or admin accepts or drops each one",
  judge: "Mynt keeps only drafts with the register's own fields and ranges that aren't on the register already; nothing is added until a person accepts it",
  never: [...NEVER, "add a risk to the register"],
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: () => 1,
  parseArgs: noArgs,
  precheck: needsBuild,
  next: (ctx) =>
    loop(ctx, {
      async begin(ctx) {
        const b = await ctx.deps.latestBuild(ctx.app.id);
        if (!b) return end("failed", "cannot_judge", "This app has no build to continue from");
        const [products, existing, models] = await Promise.all([ctx.deps.products(ctx.app), ctx.deps.risks(ctx.app.id), ctx.deps.riskModels()]);
        return {
          do: "build",
          title: "Draft risk register entries",
          goal: ctx.brief({
            app_facts: [`Name: ${ctx.app.name}`, `Description: ${ctx.app.description}`, `Audience: ${ctx.app.audience}`, `Actions it declares: ${ctx.app.actions.join(", ") || "none"}`].join("\n"),
            products: bullets(products.map((p) => `${p.product.name} (${p.product.product_line}, ${p.product.category}, risk ${p.product.risk_level}, ${p.product.region})`)),
            risk_models: bullets(models.map((m) => `${m.name} (${m.risk_area}): ${clip(m.purpose, 200)}`)),
            existing: bullets(existing.map((r) => r.title)),
            categories: RISK_CATEGORIES.join(", "),
          }),
          input: `${products.length} product(s), ${existing.length} risk(s) already on the register`,
          continue_from: b.id,
        };
      },
      async judgeBuild(ctx, b) {
        const { drafts, dropped } = riskDrafts(b.agent_report, (await ctx.deps.risks(ctx.app.id)).map((r) => r.title));
        if (!drafts.length)
          return { title: "Mynt's check of the drafts", pass: false, measure: null, output: "", fatal: `The agent wrote no draft Mynt could accept${dropped.length ? ` (${dropped.map((d) => `${d.title}: ${d.why}`).join("; ")})` : " (job/result.json has no risk_drafts)"}`, build_id: b.id };
        return { title: "Mynt's check of the drafts", pass: true, measure: { metric: "drafts", count: 0, signature: "" }, output: `${drafts.length} draft(s) for a person to accept or drop${dropped.length ? `; ${dropped.length} dropped` : ""}`, data: { drafts, dropped, build_status: b.status }, build_id: b.id };
      },
      fix: async () => end("failed", "cannot_judge", "Nothing to fix: risk drafts take one build"),
      passed: async (_ctx, j) =>
        end("succeeded", "needs_person", `${j.output}. None is on the register until an owner or admin accepts it`, {
          next: { label: "Review drafted risks", action: "add_risk", tab: "security", who: "owner_or_admin", why: "Each draft is added to the register only when an owner or admin accepts it" },
          output: { risk_drafts: j.data?.drafts, dropped: j.data?.dropped },
        }),
    }),
};

// ---- /incident ----

const hostingOutput = (s: Step | undefined) => (s?.status === "done" ? String((s.data as { output?: unknown } | null)?.output ?? "") || "The machine answered with nothing" : s ? `Not measured: ${s.output ?? "no answer"}` : "Not measured");
const incident: WorkflowDef = {
  kind: "incident",
  title: "Incident",
  summary: "For an app that is online: reads its status, logs and hosting health, has the coding agent diagnose it and propose a fix build; never deploys",
  judge: "Mynt's verification of the fix build in a clean sandbox; a person decides whether to put it online",
  never: NEVER,
  managers: false,
  managersWhy: "",
  reviews: false,
  appKinds: ["app", "service"],
  maxRounds: rounds,
  parseArgs: noArgs,
  async precheck({ app, deps }) {
    if (!(await deps.hosted(app.id))) throw new WorkflowRunError("This app isn't online on Mynt's hosting: /incident is for an app that is");
  },
  async next(ctx) {
    const reads = ctx.steps.filter((s) => s.kind === "hosting");
    if (!reads.length) return { do: "hosting", title: "Read the app's status", kind: "status", input: "Each service: running or not, health, restarts" };
    if (reads.length === 1) return { do: "hosting", title: "Read the app's latest logs", kind: "logs", input: "The latest 200 lines, secrets scrubbed" };
    return loop(ctx, {
      async begin(ctx) {
        const hosted = await ctx.deps.hosted(ctx.app.id);
        const from = hosted?.build_id ?? (await ctx.deps.latestBuild(ctx.app.id, true))?.id ?? null;
        if (!from) return end("failed", "cannot_judge", "Mynt can't tell which build is online");
        return {
          do: "build",
          title: "Diagnose and fix",
          goal: ctx.brief({ status: [hostingOutput(reads[0]), hosted ? `Mynt's record: ${hosted.status}${hosted.error ? ` (${hosted.error})` : ""}` : ""].filter(Boolean).join("\n"), logs: hostingOutput(reads[1]), online: `build ${short(from)}`, checks: "" }),
          input: "The app's status and logs",
          continue_from: from,
        };
      },
      judgeBuild: async (_ctx, b) =>
        b.status === "succeeded" ? { title: `Mynt's verification of build ${short(b.id)}`, pass: true, measure: { metric: "verification", count: 0, signature: "" }, output: `Fix build ${short(b.id)} passed Mynt's verification`, data: { build_id: b.id, notes: clip(String((b.agent_report as { notes?: unknown } | null)?.notes ?? ""), 2000) }, build_id: b.id } : unverified(b),
      async fix(ctx, j) {
        const from = j.data?.from as string;
        const hosted = await ctx.deps.hosted(ctx.app.id);
        return { do: "build", title: `Round ${ctx.round + 1}: fix again`, goal: ctx.brief({ status: hostingOutput(reads[0]), logs: hostingOutput(reads[1]), online: `build ${short(hosted?.build_id)}`, checks: String(j.data?.checks ?? "") }), input: j.output ?? "", continue_from: from };
      },
      passed: async (_ctx, j) =>
        end("succeeded", "passed", `${j.output}. Nothing was deployed: an owner or admin puts it online when they choose`, {
          next: { label: "Put online", action: "deploy_app", who: "owner_or_admin", why: `Build ${short(j.build_id)} is the proposed fix` },
          output: { fix_build: j.build_id, diagnosis: j.data?.notes ? { by: "the coding agent (advice, not Mynt's judgement)", text: j.data.notes } : null },
        }),
    });
  },
};

export const WORKFLOWS: Record<string, WorkflowDef> = Object.fromEntries(
  [infosecLoop, auditFix, testLoop, secretsSweep, complianceSignoff, disclosureCheck, riskAssess, productionReady, goLive, incident].map((d) => [d.kind, d]),
);
