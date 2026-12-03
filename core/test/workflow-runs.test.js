import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { WorkflowRunService, workflowBrief, workflowLimits, WORKFLOW_RUN_STATUSES } from "../dist/workflow-runs.js";
import { WORKFLOWS } from "../dist/workflow-defs.js";
import { AUDIT_ACTION_CLASSES } from "../dist/audit-classes.js";
import { CATALOG } from "./helpers.js";

// Workflow runs, with stand-ins for Mynt's builds, staging code reviews, promotion checks and hosting: a build or a
// review ends when the test says so, with what the test says Mynt found. No sandbox, model or reviewer runs here, and
// nothing is deployed, promoted or signed: the stand-ins have no way to, and every call they get is recorded.

const TERMINAL = ["succeeded", "blocked", "failed", "stopped", "over_budget"];
// What the runner may ask of Mynt's services. Anything else (deploying, promoting, signing) isn't there to call.
const ALLOWED = new Set([
  "available",
  "buildCapUsd",
  "latestBuild",
  "activeBuild",
  "build",
  "startBuild",
  "stopBuild",
  "reviewCapUsd",
  "requestReview",
  "review",
  "stopReview",
  "stage",
  "checks",
  "requestSignoff",
  "products",
  "risks",
  "riskModels",
  "hosted",
  "hostingCommand",
  "command",
]);

function standIns() {
  const s = {
    builds: new Map(),
    reviews: new Map(),
    commands: new Map(),
    calls: [],
    started: [],
    asked: [],
    stopped: [],
    signoffs: [],
    stage: "staging",
    reviewCap: 15,
    buildCap: 10,
    checks: null,
    products: [],
    risks: [],
    riskModels: [],
    hosted: null,
    signoffError: null,
  };
  let clock = Date.now() - 3600_000;
  const build = (o) => {
    clock += 1000;
    const b = { id: randomUUID(), app_id: o.app_id, status: "succeeded", cost_usd: 0, cap_usd: 10, readiness: [], maxwell: null, error: null, next_step: null, commit_sha: "c".repeat(40), agent_report: null, created_at: new Date(clock).toISOString(), ...o };
    s.builds.set(b.id, b);
    return b;
  };
  const deps = {
    available: () => true,
    buildCapUsd: () => s.buildCap,
    async latestBuild(appId, verified = false) {
      return [...s.builds.values()].filter((b) => b.app_id === appId && TERMINAL.includes(b.status) && (!verified || b.status === "succeeded")).at(-1) ?? null;
    },
    async activeBuild(appId) {
      return [...s.builds.values()].find((b) => b.app_id === appId && !TERMINAL.includes(b.status)) ?? null;
    },
    build: async (id) => s.builds.get(id) ?? null,
    async startBuild(user, o) {
      const b = build({ app_id: o.app_id, status: "coding", cap_usd: o.cap_usd });
      s.started.push({ ...o, id: b.id, user: user.id });
      return { id: b.id };
    },
    async stopBuild(id, reason) {
      s.stopped.push({ build: id, reason });
      s.builds.get(id).status = "stopped";
    },
    reviewCapUsd: () => s.reviewCap,
    async requestReview(user, appId, buildId) {
      const id = randomUUID();
      s.reviews.set(id, { id, build_id: buildId, status: "queued", cost_usd: null, report: null, reason: null, next_step: null });
      s.asked.push({ id, build_id: buildId, user: user.id });
      return { id };
    },
    review: async (id) => s.reviews.get(id) ?? null,
    async stopReview(_user, id) {
      s.stopped.push({ review: id });
      s.reviews.get(id).status = "stopped";
    },
    stage: async () => s.stage,
    checks: async (app, from, to) => s.checks(from, to),
    async requestSignoff(user, app) {
      if (s.signoffError) throw new Error(s.signoffError);
      s.signoffs.push({ user: user.id, app: app.id });
      return { signoff: { id: randomUUID(), status: "requested" }, already: false };
    },
    products: async () => s.products,
    risks: async () => s.risks,
    riskModels: async () => s.riskModels,
    hosted: async () => s.hosted,
    async hostingCommand(_user, appId, kind) {
      if (!s.hosted) return null;
      const id = randomUUID();
      s.commands.set(id, { kind, status: "queued", exit_code: null, output: null, created_at: new Date().toISOString() });
      return { id };
    },
    command: async (id) => s.commands.get(id) ?? null,
  };
  // Every call is recorded, and a call to anything else fails the test.
  const recorded = new Proxy(deps, {
    get(t, k) {
      if (typeof k !== "string" || k === "then") return t[k];
      assert.ok(ALLOWED.has(k), `the runner asked for ${k}`);
      return (...a) => {
        s.calls.push(k);
        return t[k](...a);
      };
    },
  });
  const finishBuild = (id, o = {}) => Object.assign(s.builds.get(id), { status: "succeeded", cost_usd: 4, readiness: [{ name: "tests", status: "pass" }, { name: "secrets_scan", status: "pass" }], ...o });
  const finishReview = (id, findings = [], o = {}) =>
    Object.assign(s.reviews.get(id), {
      status: "complete",
      cost_usd: 6,
      report: {
        kind: "staging",
        complete: true,
        findings,
        counts: { critical: findings.filter((f) => f.severity === "critical").length, high: findings.filter((f) => f.severity === "high").length, medium: 0, low: 0 },
        scope: (o.scope ?? []).length ? o.scope : [{ id: "secrets_keys", title: "Secrets and key handling", status: "reviewed", ok: true, problem: null }, { id: "mynt_server_routes", title: "Calls to Mynt's server-side routes", status: "reviewed", ok: true, problem: null }],
      },
      ...o,
    });
  return { s, deps: recorded, build, finishBuild, finishReview };
}

const finding = (n, o = {}) => ({ id: `F${n}`, severity: "high", title: `Finding ${n}`, file: `api/f${n}.ts`, line: n, quote: `const leak${n} = req.query.key`, scope_item: "authorisation_routes", description: "d", recommendation: "Check the session", ...o });

const caller = (client) => async (name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  let data;
  try {
    data = JSON.parse(res.content[0].text);
  } catch {
    data = { error: res.content[0].text };
  }
  return { isError: res.isError ?? false, data };
};

async function setup(limits = {}) {
  const pg = new PGlite();
  const db = { query: (q, p) => pg.query(q, p), exec: (q) => pg.exec(q), close: () => pg.close() };
  const store = await Store.open(db, CATALOG);
  const fake = standIns();
  const runs = await WorkflowRunService.open(db, store, fake.deps);
  runs.limits = () => ({ cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 200, ...limits });
  const connect = async (user) => {
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createServer(store, user, { workflows: runs }).connect(sv);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(c);
    return caller(client);
  };
  const person = async (name, roles = ["developer"]) => {
    const { user } = await store.createUser(name, roles);
    return { user, call: await connect(user) };
  };
  const ana = await person("Ana"); // the workspace's owner
  const mem = await person("Mem"); // a member
  const eve = await person("Eve"); // not in it
  const ada = await person("Ada", ["admin"]); // a Mynt admin outside it
  const ws = (await ana.call("create_workspace", { name: "Team" })).data;
  await pg.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws.id, mem.user.id]);
  const newApp = async (name = "Saver") => {
    const r = await ana.call("create_app", { name, description: `${name} app`, audience: "Savers", product_ids: ["fixed-deposit"], workspace_id: ws.id });
    assert.ok(r.data.id, JSON.stringify(r.data));
    return r.data;
  };
  const audits = async (action) => (await pg.query("SELECT actor_id, target, details FROM financial_products.audit_log WHERE action = $1 ORDER BY created_at", [action])).rows;
  // Ticks until the run is waiting on something the test must finish (a build or a review), or has ended.
  const tick = async (now) => {
    await runs.tick(now);
  };
  const read = async (id, who = ana) => {
    const r = await who.call("get_workflow_run", { id });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    return r.data;
  };
  return { pg, db, store, runs, ...fake, ana, mem, eve, ada, ws, newApp, audits, tick, read, person };
}
const startRun = async (w, who, app, kind, args) => {
  const r = await who.call("start_workflow_run", { app_id: app.id, kind, ...(args ? { args } : {}) });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.status, "queued");
  return r.data;
};
const lastStarted = (w) => w.s.started.at(-1);
const lastAsked = (w) => w.s.asked.at(-1);
const NEVER_CALLED = ["deploy", "promote", "signoff_decide", "undeploy", "unpublish", "approve"];

// ---- the runner ----

test("infosec-loop: Mynt's review → a fix build from the verified build, its goal the brief filled with Mynt's findings → review again → ends when Mynt's review finds no critical or high", async () => {
  const w = await setup();
  const app = await w.newApp();
  const v = w.build({ app_id: app.id });
  const run = await startRun(w, w.ana, app, "infosec-loop");
  assert.equal(run.cap_usd, 40);
  assert.equal(run.max_rounds, 3);
  assert.deepEqual(run.never, ["deploy or put anything online", "promote or demote the app", "sign or approve anything", "unpublish anything"]);

  await w.tick();
  assert.equal(lastAsked(w).build_id, v.id, "the review is of the newest verified build");
  // The review is running: nothing more happens until it ends.
  await w.tick();
  assert.equal(w.s.started.length, 0);
  w.finishReview(lastAsked(w).id, [finding(1), finding(2, { severity: "critical" }), finding(3, { severity: "medium" })]);
  await w.tick();
  let r = await w.read(run.id);
  const judge = r.steps.find((s) => s.kind === "judge");
  assert.equal(judge.pass, false);
  assert.deepEqual(judge.measure.count, 2, "only critical and high count");
  const fix = lastStarted(w);
  assert.equal(fix.continue_from, v.id);
  assert.equal(fix.workflow_run_id, run.id);
  assert.ok(fix.cap_usd <= 10 && fix.cap_usd > 0);
  // The goal is the workspace's brief, with Mynt's findings in it, and no placeholder left.
  assert.match(fix.goal, /^Fix the security findings Mynt verified in Saver/);
  assert.match(fix.goal, /F1 \[high\] Finding 1 in api\/f1\.ts:1/);
  assert.match(fix.goal, /F2 \[critical\] Finding 2/);
  assert.doesNotMatch(fix.goal, /Finding 3/);
  assert.doesNotMatch(fix.goal, /\{\{/);
  assert.equal(r.rounds, 1);

  w.finishBuild(fix.id, { cost_usd: 3.5 });
  await w.tick();
  assert.equal(lastAsked(w).build_id, fix.id, "the fix, once Mynt verified it, is reviewed again");
  w.finishReview(lastAsked(w).id, [finding(4, { severity: "medium" })]);
  await w.tick();
  r = await w.read(run.id);
  assert.equal(r.status, "succeeded");
  assert.equal(r.end_reason, "passed");
  assert.equal(r.spent_usd, 15.5, "two reviews at 6 and a build at 3.5, as measured");
  assert.deepEqual(
    r.steps.map((s) => [s.kind, s.status]),
    [
      ["review", "passed"],
      ["judge", "done"],
      ["build", "passed"],
      ["judge", "done"],
      ["review", "passed"],
      ["judge", "passed"],
    ],
  );
  assert.ok(r.steps[0].review_id && r.steps[2].build_id, "each step links what it made");
  assert.ok(!w.s.calls.some((c) => NEVER_CALLED.some((n) => c.toLowerCase().includes(n))));
  assert.equal(w.s.signoffs.length, 0);
  assert.equal((await w.audits("workflow_run_finished")).length, 1);
});

test("a run ends on its cap: a build gets at most what's left, and a review that doesn't fit isn't asked for", async () => {
  const w = await setup({ cap_usd: 20 });
  const app = await w.newApp();
  w.build({ app_id: app.id });
  const run = await startRun(w, w.ana, app, "infosec-loop");
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(1)], { cost_usd: 12 });
  await w.tick();
  assert.equal(lastStarted(w).cap_usd, 8, "20 cap − 12 spent");
  w.finishBuild(lastStarted(w).id, { cost_usd: 8 });
  await w.tick();
  const r = await w.read(run.id);
  assert.equal(r.status, "capped");
  assert.equal(r.end_reason, "budget");
  assert.match(r.reason, /Spent US\$20\.00 of its US\$20\.00 cap: a staging code review may cost up to US\$15\.00/);
  assert.equal(w.s.asked.length, 1);
  assert.equal(r.spent_usd, 20);
});

test("a run ends on its rounds, and early when a round makes no progress", async () => {
  // Rounds: one fix round, still findings after it.
  const w = await setup({ max_rounds: 1 });
  const app = await w.newApp();
  w.build({ app_id: app.id });
  const run = await startRun(w, w.ana, app, "infosec-loop");
  assert.equal(run.max_rounds, 1);
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(1), finding(2)]);
  await w.tick();
  w.finishBuild(lastStarted(w).id);
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(2)]);
  await w.tick();
  let r = await w.read(run.id);
  assert.equal(r.status, "capped");
  assert.equal(r.end_reason, "rounds");
  assert.match(r.reason, /Ran all 1 of its fix rounds.*Mynt's last check: 1 critical or high finding/);
  assert.equal(w.s.started.length, 1);

  // No progress: the same findings after a round.
  const other = await w.newApp("Other");
  w.build({ app_id: other.id });
  const again = await startRun(w, w.ana, other, "infosec-loop");
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(1), finding(2)]);
  await w.tick();
  w.finishBuild(lastStarted(w).id);
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(1), finding(2)]);
  await w.tick();
  r = await w.read(again.id);
  assert.equal(r.status, "failed");
  assert.equal(r.end_reason, "no_progress");
  assert.match(r.reason, /the same ones as the round before \(2\)/);
  assert.equal(w.s.started.filter((x) => x.app_id === other.id).length, 1, "no second build");
});

test("a review that doesn't complete ends the run: Mynt can't judge from it, and the agent's word never stands in", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id });
  const run = await startRun(w, w.ana, app, "infosec-loop");
  await w.tick();
  Object.assign(w.s.reviews.get(lastAsked(w).id), { status: "incomplete", cost_usd: 4, reason: "The reviewer opened 40% of the source", next_step: "Ask again" });
  await w.tick();
  const r = await w.read(run.id);
  assert.equal(r.status, "failed");
  assert.equal(r.end_reason, "cannot_judge");
  assert.match(r.reason, /didn't complete \(incomplete\): The reviewer opened 40% of the source/);
  assert.equal(w.s.started.length, 0);
});

test("audit-fix: fixes what the app's code can, rebuilds, and lists what only a person can (a secret in history); Mynt-side problems end it at once", async () => {
  const w = await setup();
  const app = await w.newApp();
  const blocked = w.build({
    app_id: app.id,
    status: "blocked",
    readiness: [
      { name: "tests", status: "fail", detail: "2 failing" },
      { name: "dependency_audit", status: "fail", detail: "lodash 4.17.20 high" },
      { name: "secrets_history", status: "warn", detail: "1 secret in history" },
      { name: "image_scan", status: "pass", detail: "clean" },
    ],
    maxwell: { findings: [{ severity: "high", title: "SQL injection", file: "api/db.ts" }, { severity: "low", title: "Verbose", file: "api/x.ts" }] },
  });
  const run = await startRun(w, w.mem, app, "audit-fix");
  await w.tick();
  const fix = lastStarted(w);
  assert.equal(fix.continue_from, blocked.id);
  assert.match(fix.goal, /tests: fail \(2 failing\)/);
  assert.match(fix.goal, /dependency_audit: fail/);
  assert.match(fix.goal, /\[high\] SQL injection in api\/db\.ts/);
  assert.doesNotMatch(fix.goal, /Verbose/);
  assert.match(fix.goal, /secrets_history: warn .*a person rotates these keys/);
  w.finishBuild(fix.id, { readiness: [{ name: "tests", status: "pass" }, { name: "secrets_history", status: "warn", detail: "1 secret in history" }] });
  await w.tick();
  const r = await w.read(run.id, w.mem);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /Left for a person: secrets_history/);
  assert.equal(r.output.person.length, 1);

  // Something on Mynt's side (the audit ran out of time): nothing in the code to fix, so no build.
  const other = await w.newApp("Other");
  w.build({ app_id: other.id, status: "blocked", error: "Mynt's audit ran out of time", next_step: "Nothing in your code needs changing for this. The time limit is Mynt's setting" });
  const mynt = await startRun(w, w.mem, other, "audit-fix");
  await w.tick();
  const m = await w.read(mynt.id, w.mem);
  assert.equal(m.status, "failed");
  assert.equal(m.end_reason, "cannot_judge");
  assert.match(m.reason, /on Mynt's side, not in the app's code/);
  assert.equal(w.s.started.filter((x) => x.app_id === other.id).length, 0);
});

test("test-loop <area>: tests are written first; the run ends when Mynt's own tests check passes", async () => {
  const w = await setup();
  const app = await w.newApp();
  assert.match((await w.ana.call("start_workflow_run", { app_id: app.id, kind: "test-loop" })).data.error, /This app has no build yet|Say which area/);
  const first = w.build({ app_id: app.id, readiness: [{ name: "tests", status: "pass", detail: "3 passed" }] });
  assert.match((await w.ana.call("start_workflow_run", { app_id: app.id, kind: "test-loop" })).data.error, /Say which area to test: \/test-loop <area>/);
  const run = await startRun(w, w.mem, app, "test-loop", { area: "sign-up" });
  assert.deepEqual(run.args, { area: "sign-up" });
  await w.tick();
  let b = lastStarted(w);
  assert.equal(b.continue_from, first.id);
  assert.match(b.goal, /^Write or extend the tests of Saver .* for this area: sign-up \(round 1 of 3\)/);
  w.finishBuild(b.id, { status: "blocked", readiness: [{ name: "tests", status: "fail", detail: "sign-up rejects valid email" }] });
  await w.tick();
  b = lastStarted(w);
  assert.match(b.goal, /tests: fail \(sign-up rejects valid email\)/);
  assert.match(b.goal, /round 2 of 3/);
  w.finishBuild(b.id, { readiness: [{ name: "tests", status: "pass", detail: "14 passed" }, { name: "lint_typecheck", status: "fail", detail: "x" }] });
  await w.tick();
  const r = await w.read(run.id, w.mem);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /Mynt's tests check passes\. Other checks still fail on that build \(lint_typecheck\)/);
});

test("secrets-sweep: the agent sweeps, Mynt's secrets scan and the review's secrets and Mynt-route items confirm", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id, readiness: [{ name: "secrets_scan", status: "pass" }, { name: "secrets_history", status: "warn", detail: "an old token" }] });
  const run = await startRun(w, w.ana, app, "secrets-sweep");
  await w.tick();
  let b = lastStarted(w);
  assert.match(b.goal, /A hosted app never holds the Mynt app key/);
  assert.match(b.goal, /secrets_history: warn \(an old token\)/);
  w.finishBuild(b.id);
  await w.tick();
  assert.equal(lastAsked(w).build_id, b.id);
  w.finishReview(lastAsked(w).id, [finding(1, { severity: "medium", scope_item: "mynt_server_routes", title: "Proxies callers to Mynt" }), finding(2, { scope_item: "authorisation_routes" })]);
  await w.tick();
  b = lastStarted(w);
  assert.match(b.goal, /Proxies callers to Mynt/);
  assert.doesNotMatch(b.goal, /Finding 2/, "only the secrets and Mynt-route items are this workflow's");
  w.finishBuild(b.id, { readiness: [{ name: "secrets_scan", status: "pass" }, { name: "secrets_history", status: "warn", detail: "an old token" }] });
  await w.tick();
  w.finishReview(lastAsked(w).id, [finding(2, { scope_item: "authorisation_routes" })]);
  await w.tick();
  const r = await w.read(run.id);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /found nothing on secrets or Mynt's server routes, and Mynt's secrets scan passes\. Left for a person: secrets_history/);
});

// ---- who, limits, stopping ----

test("who may start, read and stop runs; one run and no outside build at a time; the workspace's month", async () => {
  const w = await setup({ cap_usd: 40, workspace_monthly_usd: 70 });
  const app = await w.newApp();
  w.build({ app_id: app.id, status: "blocked", readiness: [{ name: "tests", status: "fail" }] });
  assert.match((await w.eve.call("start_workflow_run", { app_id: app.id, kind: "audit-fix" })).data.error, /No app of yours/);
  assert.match((await w.ada.call("start_workflow_run", { app_id: app.id, kind: "audit-fix" })).data.error, /No app of yours/, "a Mynt admin doesn't start builds in someone else's app");
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "infosec-loop" })).data.error, /Only the workspace's owners and admins start \/infosec-loop/);
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "secrets-sweep" })).data.error, /Only the workspace's owners and admins start \/secrets-sweep/);
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "audit-fix", args: { area: "sign-up" } })).data.error, /takes no arguments/);
  const run = await startRun(w, w.mem, app, "audit-fix");
  assert.match((await w.ana.call("start_workflow_run", { app_id: app.id, kind: "audit-fix" })).data.error, /already queued for this app/);
  // A second app: the workspace's month has 70, one open run counts at its 40 cap.
  const other = await w.newApp("Other");
  w.build({ app_id: other.id });
  assert.match((await w.ana.call("start_workflow_run", { app_id: other.id, kind: "audit-fix" })).data.error, /used US\$40\.00 of its US\$70\.00 .* one more may spend up to US\$40\.00/);

  // Reading: any member, and Mynt admins; not someone outside.
  assert.equal((await w.ada.call("get_workflow_run", { id: run.id })).data.id, run.id);
  assert.match((await w.eve.call("get_workflow_run", { id: run.id })).data.error, /No workflow run of yours/);
  const listed = (await w.mem.call("list_workflow_runs", { app_id: app.id })).data;
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.can_start, true);
  assert.equal(listed.can_start_managed, false);
  assert.deepEqual(listed.limits, { cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 70 });
  assert.deepEqual(
    listed.workflows.filter((k) => k.owners_and_admins_only).map((k) => k.kind),
    Object.values(WORKFLOWS)
      .filter((d) => d.managers)
      .map((d) => d.kind),
  );

  // Stopping: whoever started it or the workspace's owners and admins; the build under way stops with it.
  await w.tick();
  const b = lastStarted(w);
  assert.ok(b);
  const third = await w.person("Tom");
  await w.pg.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [w.ws.id, third.user.id]);
  assert.match((await third.call("stop_workflow_run", { id: run.id })).data.error, /Only whoever started a run, or the workspace's owners and admins, stop it/);
  const stopped = (await w.ana.call("stop_workflow_run", { id: run.id })).data;
  assert.equal(stopped.status, "stopped");
  assert.match(stopped.reason, /Stopped by Ana/);
  assert.deepEqual(w.s.stopped, [{ build: b.id, reason: "Its workflow run was stopped" }]);
  assert.equal(stopped.steps.at(-1).status, "stopped");
  assert.match((await w.ana.call("stop_workflow_run", { id: run.id })).data.error, /already ended \(stopped\)/);
  // An outside build of the app blocks a start until it ends.
  w.build({ app_id: app.id, status: "coding" });
  assert.match((await w.ana.call("start_workflow_run", { app_id: app.id, kind: "audit-fix" })).data.error, /is coding: wait for it to end/);

  const started = await w.audits("start_workflow_run");
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].details.kind, "audit-fix");
  assert.equal((await w.audits("stop_workflow_run")).length, 1);
});

test("a run whose starter left the workspace stops: it acts with their access, never more", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id, status: "blocked", readiness: [{ name: "tests", status: "fail" }] });
  const run = await startRun(w, w.mem, app, "audit-fix");
  await w.pg.query("DELETE FROM financial_products.workspace_members WHERE user_id = $1", [w.mem.user.id]);
  await w.tick();
  const r = await w.read(run.id);
  assert.equal(r.status, "stopped");
  assert.equal(r.end_reason, "left_workspace");
  assert.equal(w.s.started.length, 0);
});

// ---- tools, audit classes, briefs, settings ----

test("the tools: for developers only, with their read/write hints; their audit actions are classified", async () => {
  const w = await setup();
  const names = async (user) => {
    const [c, sv] = InMemoryTransport.createLinkedPair();
    await createServer(w.store, user, { workflows: w.runs }).connect(sv);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(c);
    return (await client.listTools()).tools;
  };
  const dev = (await names(w.ana.user)).filter((t) => /workflow_run/.test(t.name));
  assert.deepEqual(dev.map((t) => t.name).sort(), ["get_workflow_run", "list_workflow_runs", "start_workflow_run", "stop_workflow_run"]);
  assert.equal(dev.find((t) => t.name === "get_workflow_run").annotations.readOnlyHint, true);
  assert.equal(dev.find((t) => t.name === "stop_workflow_run").annotations.destructiveHint, true);
  assert.deepEqual(dev.find((t) => t.name === "start_workflow_run").inputSchema.properties.kind.enum, Object.keys(WORKFLOWS));
  const { user: consumer } = await w.store.createUser("Cy", ["consumer"]);
  assert.equal((await names(consumer)).filter((t) => /workflow_run/.test(t.name)).length, 0);
  assert.equal((await names(null)).filter((t) => /workflow_run/.test(t.name)).length, 0);
  for (const a of ["start_workflow_run", "stop_workflow_run", "workflow_run_finished"]) assert.equal(AUDIT_ACTION_CLASSES[a], "workspace", a);
  assert.deepEqual([...WORKFLOW_RUN_STATUSES], ["queued", "running", "waiting_for_person", "succeeded", "stopped", "failed", "capped"]);
});

test("steering lives in the coding-build workspace: one brief per workflow, filled with Mynt's facts, never a skill or a prompt in code", () => {
  const dir = new URL("../workspaces/coding-build/workflows/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md");
  for (const kind of Object.keys(WORKFLOWS)) assert.ok(files.includes(`${kind}.md`), `a brief for ${kind}`);
  const brief = workflowBrief("audit-fix", { app: "Saver", build: "abcd1234", checks: "- tests: fail", findings: "", not_app: "" });
  assert.match(brief, /build abcd1234 of Saver/);
  assert.match(brief, /- tests: fail/);
  assert.doesNotMatch(brief, /\{\{/);
  assert.match(brief, /These are for Mynt or a person, not for you, so leave them alone:\n\nNone/);
  // Facts are scrubbed of key-shaped values before they reach the agent.
  assert.doesNotMatch(workflowBrief("audit-fix", { checks: "sk-ant-api03-" + "a".repeat(90) }), /sk-ant-api03-a{20}/);
  assert.throws(() => workflowBrief("../CLAUDE", {}), /No workflow brief/);
  // The briefs aren't skills (no frontmatter), and the defs carry no task text for the agent.
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /^---\n/);
  const defs = readFileSync(new URL("../src/workflow-defs.ts", import.meta.url), "utf8");
  assert.doesNotMatch(defs, /What to do:/);
  // Nothing in the runner can deploy, promote, sign or unpublish.
  const src = readFileSync(new URL("../src/workflow-runs.ts", import.meta.url), "utf8") + defs;
  for (const forbidden of ["promoteApp", "decideSignoff", "deploy(", "undeploy", "deployCandidate", "demoteApp", "unpublish("]) assert.ok(!src.includes(forbidden), forbidden);
});

test("limits come from the operational settings, with safe defaults", () => {
  assert.deepEqual(workflowLimits({}), { cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 200 });
  assert.deepEqual(workflowLimits({ WORKFLOW_RUN_CAP_USD: "25", WORKFLOW_MAX_ROUNDS: "5", WORKFLOW_WORKSPACE_MONTHLY_USD: "500" }), { cap_usd: 25, max_rounds: 5, workspace_monthly_usd: 500 });
  assert.deepEqual(workflowLimits({ WORKFLOW_RUN_CAP_USD: "nonsense", WORKFLOW_MAX_ROUNDS: "-1" }), { cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 200 });
});

// ---- the release workflows ----

const later = (n = 1) => Date.now() + n * 61_000;
const promo = (from, to, checks, extra = {}) => ({ app_id: "a", from_stage: from, to_stage: to, checks, can_promote: checks.every((c) => c.status === "pass" || c.status === "warn"), needs_admin_signoff: false, ...extra });
const ck = (id, status = "pass", detail = "") => ({ id, label: id.replace(/_/g, " "), status, detail });
const product = (name, terms = {}) => ({ product: { id: name.toLowerCase(), name, product_line: "deposits", category: "fixed_deposit", risk_level: "low", region: "US" }, build_terms: terms });

test("compliance-signoff: Mynt's disclosures check decides the code; the pack is assembled (screenshots: not available); a Mynt admin is asked to sign, and the run waits for 'Put online' first when the build isn't running", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.s.products = [product("Saver Deposit", { required_disclosures: ["Deposits are insured up to $250,000"], permitted_actions: ["display"] })];
  w.s.checks = (from, to) => promo(from, to, [ck("build_verified"), ck("licences", "fail", "us-ny: no licence covers deposits"), ck("admin_signoff", "fail", "needs sign-off")], { needs_admin_signoff: true });
  const v = w.build({ app_id: app.id, readiness: [{ name: "disclosures", status: "fail", detail: "missing: Deposits are insured up to $250,000" }] });
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "compliance-signoff" })).data.error, /Only the workspace's owners and admins start \/compliance-signoff/);
  const run = await startRun(w, w.ana, app, "compliance-signoff");
  await w.tick();
  const fix = lastStarted(w);
  assert.equal(fix.continue_from, v.id);
  assert.match(fix.goal, /disclosures: fail \(missing: Deposits are insured up to \$250,000\)/);
  assert.match(fix.goal, /permitted actions display; required disclosures "Deposits are insured up to \$250,000"/);
  w.s.signoffError = "Sign-off is for the build that runs: deploy build abcd1234 on Mynt's hosting first";
  w.finishBuild(fix.id, { readiness: [{ name: "disclosures", status: "pass", detail: "1 required disclosure(s) present" }] });
  await w.tick();
  let r = await w.read(run.id);
  assert.equal(r.status, "waiting_for_person");
  assert.deepEqual(r.next_action, { label: "Put online", action: "deploy_app", to_stage: null, tab: null, who: "owner_or_admin", why: r.next_action.why });
  const pack = r.steps.find((s) => s.kind === "pack");
  assert.deepEqual(pack.data.screenshots, { available: false, why: "Mynt has no screenshot facility for previews yet: whoever signs opens the build's preview to see it" });
  assert.equal(pack.data.build.id, fix.id);
  assert.ok(pack.data.person.some((p) => /no licence covers deposits/.test(p)), "licences need a person");
  // Nothing changed yet: still waiting, nothing asked again.
  await w.tick(later());
  assert.equal((await w.read(run.id)).status, "waiting_for_person");
  // The person put it online: the run asks for the sign-off by itself.
  w.s.hosted = { build_id: fix.id, status: "running", error: null };
  w.s.signoffError = null;
  await w.tick(later(2));
  r = await w.read(run.id);
  assert.equal(r.status, "succeeded");
  assert.equal(r.end_reason, "signoff_requested");
  assert.equal(r.next_action.who, "mynt_admin");
  assert.equal(w.s.signoffs.length, 1, "asked once; never decided");
  assert.ok(r.steps.some((s) => s.kind === "person"));
  assert.ok(!w.s.calls.includes("deploy"));
});

test("disclosure-check: a report by default, one fix round with fix", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.s.products = [product("Saver Deposit", { required_disclosures: ["Not FDIC insured"] })];
  w.build({ app_id: app.id, readiness: [{ name: "disclosures", status: "fail", detail: "missing: Not FDIC insured" }] });
  const report = await startRun(w, w.mem, app, "disclosure-check");
  assert.equal(report.max_rounds, 0);
  await w.tick();
  let r = await w.read(report.id);
  assert.equal(r.status, "failed");
  assert.equal(r.end_reason, "not_passed");
  assert.match(r.reason, /disclosures: fail \(missing: Not FDIC insured\)\. Nothing was changed/);
  assert.equal(w.s.started.length, 0);

  const fixing = await startRun(w, w.mem, app, "disclosure-check", { fix: true });
  assert.equal(fixing.max_rounds, 1);
  await w.tick();
  assert.match(lastStarted(w).goal, /"Not FDIC insured"/);
  w.finishBuild(lastStarted(w).id, { readiness: [{ name: "disclosures", status: "pass", detail: "1 required disclosure(s) present" }] });
  await w.tick();
  r = await w.read(fixing.id);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /disclosures: pass/);
});

test("risk-assess: the agent drafts, Mynt keeps only drafts the register would take, and none is added until a person accepts it", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id });
  w.s.products = [product("Saver Deposit")];
  w.s.risks = [{ title: "Session hijack" }];
  w.s.riskModels = [{ name: "Deposit run-off", purpose: "Outflows under stress", risk_area: "financial" }];
  const run = await startRun(w, w.mem, app, "risk-assess");
  assert.equal(run.max_rounds, 1);
  assert.ok(run.never.includes("add a risk to the register"));
  await w.tick();
  const b = lastStarted(w);
  assert.match(b.goal, /Saver Deposit \(deposits, fixed_deposit, risk low, US\)/);
  assert.match(b.goal, /Deposit run-off \(financial\)/);
  assert.match(b.goal, /- Session hijack/);
  w.finishBuild(b.id, {
    agent_report: {
      risk_drafts: [
        { title: "Rate shown without APY basis", category: "conduct", likelihood: 3, impact: 4, description: "web/Offer.tsx", mitigation: "Show the basis" },
        { title: "Bad category", category: "weather", likelihood: 3, impact: 3 },
        { title: "session hijack", category: "security", likelihood: 2, impact: 5 },
      ],
    },
  });
  await w.tick();
  const r = await w.read(run.id, w.mem);
  assert.equal(r.status, "succeeded");
  assert.equal(r.end_reason, "needs_person");
  assert.deepEqual(r.output.risk_drafts.map((d) => d.title), ["Rate shown without APY basis"]);
  assert.deepEqual(r.output.dropped.map((d) => d.why), ["its category isn't one of security, fraud, vendor, conduct, operational, compliance, credit, liquidity, other", "a risk with this title is already on the register, or drafted twice"]);
  assert.deepEqual(r.next_action, { label: "Review drafted risks", action: "add_risk", to_stage: null, tab: "security", who: "owner_or_admin", why: "Each draft is added to the register only when an owner or admin accepts it" });
  assert.equal((await w.pg.query("SELECT count(*)::int AS n FROM financial_products.risk_register")).rows[0].n, 0);
});

test("production-ready: fixes the checks a build can, lists what needs a person in order, with the labelled action", async () => {
  const w = await setup();
  const app = await w.newApp();
  const v = w.build({ app_id: app.id, status: "blocked", readiness: [{ name: "lint_typecheck", status: "fail", detail: "3 errors" }] });
  let fixed = false;
  w.s.checks = (from, to) =>
    promo(from, to, [ck("build_verified", fixed ? "pass" : "fail", "the latest build was blocked"), ck("admin_signoff", "fail", "needs sign-off"), ck("hosting_healthy", "fail", "not online"), ck("production_code_review", "fail", "none yet")]);
  const run = await startRun(w, w.mem, app, "production-ready");
  await w.tick();
  const b = lastStarted(w);
  assert.equal(b.continue_from, v.id);
  assert.match(b.goal, /build verified \(build_verified\): fail: the latest build was blocked/);
  assert.match(b.goal, /lint_typecheck: fail \(3 errors\)/);
  assert.match(b.goal, /These need a person, not code[\s\S]*Put online/);
  fixed = true;
  w.finishBuild(b.id);
  await w.tick();
  const r = await w.read(run.id, w.mem);
  assert.equal(r.status, "succeeded");
  assert.equal(r.end_reason, "needs_person");
  assert.deepEqual(r.output.person.map((p) => p.action.label), ["Put online", "Request production review", "Request sign-off"]);
  assert.equal(r.next_action.label, "Put online");
});

test("go-live: checks and fixes at each stage, then stops at the person's labelled action; resumes when Mynt sees it done; never promotes or deploys", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id });
  w.s.stage = "idea";
  let runs = false;
  let online = false;
  let reviewed = false;
  w.s.checks = (from, to) =>
    to === "staging"
      ? promo(from, to, [ck("build_verified"), ck("app_runs", runs ? "pass" : "fail", "the app didn't start")])
      : promo(from, to, [ck("build_verified"), ck("hosting_healthy", online ? "pass" : "fail", "not online"), ck("production_code_review", reviewed ? "pass" : "fail", "none yet")]);
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "go-live" })).data.error, /Only the workspace's owners and admins start \/go-live/);
  const run = await startRun(w, w.ana, app, "go-live");
  await w.tick();
  assert.match(lastStarted(w).goal, /moving to staging/);
  runs = true;
  w.finishBuild(lastStarted(w).id);
  await w.tick();
  let r = await w.read(run.id);
  assert.equal(r.status, "waiting_for_person");
  assert.equal(r.next_action.label, "Move to staging");
  assert.equal(r.next_action.action, "promote_app");
  assert.equal(r.next_action.to_stage, "staging");
  // The person moved it: the run sees Staging, judges the Production checks and stops at the next action.
  w.s.stage = "staging";
  await w.tick(later());
  r = await w.read(run.id);
  assert.equal(r.status, "waiting_for_person");
  assert.equal(r.next_action.label, "Put online");
  online = true;
  await w.tick(later(2));
  assert.equal((await w.read(run.id)).next_action.label, "Request production review");
  reviewed = true;
  await w.tick(later(3));
  assert.equal((await w.read(run.id)).next_action.label, "Move to production");
  w.s.stage = "production";
  await w.tick(later(4));
  r = await w.read(run.id);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /in Production, and every Production check passes/);
  assert.equal(w.s.started.length, 1, "one fix build, for Staging");
  assert.equal(w.s.signoffs.length, 0);
  assert.ok(!w.s.calls.some((c) => /deploy|promote/i.test(c)));
});

test("incident: for an online app only; reads status and logs, the agent proposes a fix build, nothing is deployed", async () => {
  const w = await setup();
  const app = await w.newApp();
  const online = w.build({ app_id: app.id });
  assert.match((await w.mem.call("start_workflow_run", { app_id: app.id, kind: "incident" })).data.error, /isn't online on Mynt's hosting/);
  w.s.hosted = { build_id: online.id, status: "running", error: null };
  const run = await startRun(w, w.mem, app, "incident");
  await w.tick();
  const [status] = [...w.s.commands.values()];
  assert.equal(status.kind, "status");
  Object.assign(status, { status: "done", exit_code: 0, output: "api: restarting (12 restarts)" });
  await w.tick();
  const logs = [...w.s.commands.values()][1];
  assert.equal(logs.kind, "logs");
  Object.assign(logs, { status: "done", exit_code: 0, output: "Error: connect ECONNREFUSED db:5432\npassword=hunter2hunter2" });
  await w.tick();
  const b = lastStarted(w);
  assert.equal(b.continue_from, online.id);
  assert.match(b.goal, /api: restarting \(12 restarts\)/);
  assert.match(b.goal, /ECONNREFUSED db:5432/);
  w.finishBuild(b.id, { agent_report: { notes: "The database host name was wrong in compose.yaml" } });
  await w.tick();
  const r = await w.read(run.id, w.mem);
  assert.equal(r.status, "succeeded");
  assert.match(r.reason, /Nothing was deployed/);
  assert.equal(r.next_action.label, "Put online");
  assert.equal(r.output.diagnosis.by, "the coding agent (advice, not Mynt's judgement)");
  assert.equal(w.s.hosted.build_id, online.id, "what is online is unchanged");
});

test("a run waiting for a person ends 14 days after it began waiting, however often it looked again", async () => {
  const w = await setup();
  const app = await w.newApp();
  w.build({ app_id: app.id });
  w.s.stage = "idea";
  w.s.checks = (from, to) => promo(from, to, [ck("build_verified"), ck("app_runs")]);
  const run = await startRun(w, w.ana, app, "go-live");
  await w.tick();
  assert.equal((await w.read(run.id)).status, "waiting_for_person");
  // It looks again every minute and nothing changes: still waiting.
  for (let d = 1; d <= 13; d++) await w.tick(Date.now() + d * 24 * 3600_000);
  assert.equal((await w.read(run.id)).status, "waiting_for_person");
  await w.tick(Date.now() + 15 * 24 * 3600_000);
  const r = await w.read(run.id);
  assert.equal(r.status, "stopped");
  assert.equal(r.end_reason, "expired");
  assert.match(r.reason, /Nobody took the next step \(Move to staging\) for 14 days/);
});
