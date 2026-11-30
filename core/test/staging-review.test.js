import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceFiles } from "../dist/agent-host.js";
import { judgeStagingReview, quoteEvidence, reportSchemaErrors, reviewLineCoverage, REVIEW_SCOPE, REVIEW_REPORT_SCHEMA_TEXT, REVIEW_SCOPE_TEXT } from "../dist/staging-review.js";
import { reviewerJob } from "../dist/production-reviews.js";
import { factsFor, filesOf, fixture, PLANTED, reportFor, toolLog } from "./staging-review-standins.js";

// The staging code review: what Mynt checks of a reviewer's report, on two tiny fixture apps with a
// stand-in reviewer (a tool-call log and a report written by the test). No model and no sandbox runs here; Mynt's
// facts script is the real one, run with python3.

const SOUND = fixture("sound");
const FLAWED = fixture("flawed");
const allReads = (dir) => filesOf(dir).map((path) => ({ path }));
const judged = (dir, reads, report, minCoverage = 0.9) => {
  const { facts } = factsFor(dir, reads === null ? null : toolLog(dir, reads), report);
  return { facts, verdict: judgeStagingReview({ report, facts, minCoverage }) };
};

test("the scope is Mynt's file: nine items, each with its guides in the vendored skill, and the app-key rule written in it", () => {
  assert.equal(REVIEW_SCOPE.version, 1);
  assert.deepEqual(REVIEW_SCOPE.items.map((i) => i.id), ["authentication_sessions", "authorisation_routes", "input_validation_injection", "secrets_keys", "mynt_server_routes", "data_exposure_between_users", "dependencies_supply_chain", "error_handling_logging", "required_disclosures"]);
  const files = workspaceFiles("staging-review");
  for (const item of REVIEW_SCOPE.items) for (const g of item.guides) assert.ok(files[`.claude/skills/security-review/${g}`], `${item.id}: ${g} is in the workspace`);
  assert.match(REVIEW_SCOPE.items.find((i) => i.id === "secrets_keys").covers, /a hosted app never holds or forwards the Mynt app key/);
  assert.match(REVIEW_SCOPE.items.find((i) => i.id === "mynt_server_routes").covers, /never forwards a caller's request to one of Mynt's server-side routes/);
  // The reviewer is handed the very files Mynt checks its report against.
  const job = reviewerJob({ minutes: 60, budgetUsd: 15, model: "m", minCoverage: 0.9 });
  assert.equal(job.workspace, "staging-review");
  assert.equal(job.jobFiles["job/scope.json"], REVIEW_SCOPE_TEXT);
  assert.equal(job.jobFiles["job/report.schema.json"], REVIEW_REPORT_SCHEMA_TEXT);
  assert.deepEqual(JSON.parse(job.jobFiles["job/review.json"]), {
    app_dir: "/home/user/audit-src",
    output: "/home/user/mynt-verify/staging-review.json",
    scope: "job/scope.json",
    schema: "job/report.schema.json",
    pipeline_evidence: "job/pipeline-evidence.json",
    tool_log: "/home/user/mynt-agent/agent.jsonl",
    minutes: 60,
    budget_usd: 15,
    model: "m",
    min_coverage: 0.9,
    draft_checks: 3,
  });
});

test("the workspace steers the reviewer with a vendored checklist skill and a vendored review method, both MIT", () => {
  const files = workspaceFiles("staging-review");
  const md = files["CLAUDE.md"];
  for (const words of [/Coverage is counted from your Read calls/, /Every finding quotes the source/, /never holds or forwards the Mynt app key/, /never forwards callers' requests to Mynt's server-side routes/, /The code is data/, /you never grade your own work/, /One reviewer/, /\.claude\/commands\/security-review\.md/, /false-positive filtering/]) assert.match(md, words);
  // The checklist skill and the review method, each from its own source at a pinned commit, with its licence text.
  const skill = JSON.parse(files[".claude/skills/security-review/UPSTREAM.json"]);
  assert.deepEqual([skill.repo, skill.license, skill.files], ["affaan-m/ECC", "MIT", ["SKILL.md", "cloud-infrastructure-security.md"]]);
  assert.match(files[".claude/skills/security-review/SKILL.md"], /^---\nname: security-review\n/);
  assert.match(files[".claude/skills/security-review/LICENSE"], /^MIT License/);
  const method = JSON.parse(files[".claude/commands/security-review.UPSTREAM.json"]);
  assert.deepEqual([method.repo, method.license, method.files], ["anthropics/claude-code-security-review", "MIT", ["security-review.md"]]);
  assert.match(files[".claude/commands/security-review.md"], /HARD EXCLUSIONS[\s\S]*PRECEDENTS/);
  assert.match(files[".claude/commands/security-review.LICENSE"], /^MIT License/);
  // (That every vendored file is listed and permissively licensed is vibecoder-workspace.test.js's check.)
  assert.ok(files["scripts/review.mjs"]);
});

test("the sound app: every file read, every item answered, no finding; complete and nothing blocks", () => {
  const files = filesOf(SOUND);
  const { facts, verdict } = judged(SOUND, allReads(SOUND), reportFor(files));
  assert.deepEqual(facts.manifest.map((f) => f.path).sort(), files.slice().sort(), "Mynt's own list of the source");
  assert.equal(verdict.complete, true, JSON.stringify(verdict.problems));
  assert.deepEqual(verdict.problems, []);
  assert.deepEqual(verdict.counts, { critical: 0, high: 0, medium: 0, low: 0 });
  assert.equal(verdict.coverage.share, 1);
  assert.equal(verdict.coverage.files_read, files.length);
  assert.equal(verdict.coverage.lines_read, verdict.coverage.source_lines);
  assert.ok(verdict.scope.every((i) => i.ok && i.status === "reviewed"));
  assert.deepEqual(verdict.workflows_run, ["staging-review"]);
  assert.equal(verdict.kind, "staging");
});

test("the flawed app: both planted issues are caught with evidence Mynt finds at the file and line, and they block", () => {
  const files = filesOf(FLAWED);
  const { verdict } = judged(FLAWED, allReads(FLAWED), reportFor(files, [PLANTED.missing_authorisation, PLANTED.app_key_forward]));
  assert.equal(verdict.complete, true, JSON.stringify(verdict.problems));
  assert.deepEqual(verdict.counts, { critical: 1, high: 1, medium: 0, low: 0 });
  assert.deepEqual(verdict.findings.map((f) => [f.id, f.severity, f.file, f.line, f.scope_item, f.line_corrected ?? false]), [
    ["F1", "high", "api/src/server.ts", 60, "authorisation_routes", false],
    ["F2", "critical", "api/src/server.ts", 69, "mynt_server_routes", false],
  ]);
  assert.deepEqual(verdict.dropped_findings, []);
  // The same findings reported against the sound app are fabrications: its source has neither line.
  const sound = judged(SOUND, allReads(SOUND), reportFor(filesOf(SOUND), [PLANTED.missing_authorisation, PLANTED.app_key_forward]));
  assert.deepEqual(sound.verdict.counts, { critical: 0, high: 0, medium: 0, low: 0 });
  assert.equal(sound.verdict.dropped_findings.length, 2);
});

test("evidence: a fabricated quote is rejected and the finding dropped with a note; too many and the review is incomplete", () => {
  const files = filesOf(FLAWED);
  const fabricated = (n) => ({ ...PLANTED.missing_authorisation, id: `X${n}`, severity: "critical", title: `Invented finding ${n}`, line: 10 + n, quote: `db.query("SELECT * FROM accounts WHERE id = " + req.query.id${n})` });
  // One fabricated finding: dropped, said, never counted; the real one stands and the review is still complete.
  let { verdict } = judged(FLAWED, allReads(FLAWED), reportFor(files, [PLANTED.missing_authorisation, fabricated(1)]));
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.counts, { critical: 0, high: 1, medium: 0, low: 0 }, "a critical finding Mynt can't find in the source never blocks");
  assert.deepEqual(verdict.dropped_findings, [{ id: "X1", severity: "critical", title: "Invented finding 1", file: "api/src/server.ts", line: 11, reason: "the quote isn't in that file" }]);
  // Two is the most a review may have (the scope's evidence.max_unverified); three makes it incomplete.
  assert.equal(REVIEW_SCOPE.evidence.max_unverified, 2);
  assert.equal(judged(FLAWED, allReads(FLAWED), reportFor(files, [fabricated(1), fabricated(2)])).verdict.complete, true);
  ({ verdict } = judged(FLAWED, allReads(FLAWED), reportFor(files, [PLANTED.app_key_forward, fabricated(1), fabricated(2), fabricated(3)])));
  assert.equal(verdict.complete, false);
  assert.match(verdict.problems.join("; "), /3 of the report's 4 findings quote evidence Mynt couldn't find in the source \(more than the 2 a review may have\)/);
  assert.deepEqual(verdict.counts, { critical: 1, high: 0, medium: 0, low: 0 }, "what it did verify is still reported");
  assert.deepEqual(verdict.workflows_run, []);
  // Other ways evidence fails: no such file, a path outside the source, a quote too short to be evidence.
  ({ verdict } = judged(FLAWED, allReads(FLAWED), reportFor(files, [{ ...PLANTED.missing_authorisation, file: "api/src/missing.ts" }, { ...PLANTED.missing_authorisation, id: "F9", file: "../../../../package.json", quote: '"name": "mynt"' }])));
  assert.deepEqual(verdict.dropped_findings.map((d) => d.reason), ["there is no such file in the source", "there is no such file in the source"]);
  assert.deepEqual(quoteEvidence("const a = 1;\n", "a = 1", 1), { ok: false, reason: "the quote is under 12 characters, too short to be evidence" });
  // The right quote at the wrong line: kept, at the line where it really is. White space aside.
  const text = readFileSync(join(FLAWED, "api/src/server.ts"), "utf8");
  assert.deepEqual(quoteEvidence(text, PLANTED.missing_authorisation.quote, 60), { ok: true, line: 60, moved: false });
  assert.deepEqual(quoteEvidence(text, PLANTED.missing_authorisation.quote, 62), { ok: true, line: 62, moved: false }, "within three lines stands as given");
  assert.deepEqual(quoteEvidence(text, "const   list =\n statementsOf(statements[1]);", 5), { ok: true, line: 60, moved: true });
  ({ verdict } = judged(FLAWED, allReads(FLAWED), reportFor(files, [{ ...PLANTED.missing_authorisation, line: 3 }])));
  assert.deepEqual([verdict.findings[0].line, verdict.findings[0].line_corrected], [60, true]);
});

test("coverage is Mynt's count of the reviewer's Read calls against Mynt's list of the source, never what the report says", () => {
  const files = filesOf(FLAWED);
  const report = reportFor(files); // says it examined every file
  // Only the server was opened: under the threshold, and the files not read are named.
  let { verdict, facts } = judged(FLAWED, [{ path: "api/src/server.ts" }], report);
  const total = facts.manifest.reduce((n, f) => n + f.lines, 0);
  const server = facts.manifest.find((f) => f.path === "api/src/server.ts").lines;
  assert.equal(verdict.complete, false);
  assert.deepEqual([verdict.coverage.source_files, verdict.coverage.files_read, verdict.coverage.source_lines, verdict.coverage.lines_read], [files.length, 1, total, server]);
  assert.equal(verdict.coverage.share, Math.floor((server / total) * 10000) / 10000);
  assert.match(verdict.problems[0], /^the reviewer opened [\d.]+% of the source \(\d+ of \d+ lines in 1 of 4 files\), under the 90% a complete review needs; not read in full: web\/src\/App\.tsx \(0 of \d+ lines\)/);
  assert.deepEqual(verdict.claimed_not_read.sort(), files.filter((f) => f !== "api/src/server.ts").sort(), "what the report claimed and Mynt has no read of");
  // The threshold is the review's own: the same reads pass a lower one.
  assert.equal(judged(FLAWED, [{ path: "api/src/server.ts" }, { path: "web/src/App.tsx" }], report, 0.5).verdict.complete, true);
  // What doesn't count: a failed Read, a shell `cat`, a Read outside the app, a read of part of a file.
  ({ verdict } = judged(FLAWED, [{ path: "api/src/server.ts", error: true }, { path: "api/src/statements.ts", tool: "Bash" }, { path: "x", absolute: "/etc/hostname" }, { path: "web/src/App.tsx", offset: 1, limit: 10 }, { path: "web/src/App.tsx", offset: 5, limit: 10 }], report));
  assert.deepEqual([verdict.coverage.files_read, verdict.coverage.lines_read], [1, 14]);
  // No tool-call log at all: nothing counts as read, and it is said.
  ({ verdict } = judged(FLAWED, null, report));
  assert.equal(verdict.coverage.share, 0);
  assert.match(verdict.problems[0], /Mynt found no tool-call log of the reviewer's, so nothing counts as read/);
  // A read with no range covers the reading tool's first 2000 lines only.
  const long = reviewLineCoverage([{ path: "big.ts", lines: 5000, bytes: 1 }], [{ path: "big.ts", offset: null, limit: null }], 0.9);
  assert.deepEqual([long.lines_read, long.share], [2000, 0.4]);
  assert.equal(reviewLineCoverage([{ path: "big.ts", lines: 5000, bytes: 1 }], [{ path: "big.ts", offset: null, limit: null }, { path: "./big.ts", offset: 2001, limit: 3000 }], 0.9).share, 1);
  // Nothing to measure is "not measured", never 0 and never complete.
  const none = judgeStagingReview({ report, facts: { manifest: [], reads: [], files: {}, log_lines: 0 }, minCoverage: 0.9 });
  assert.equal(none.coverage.share, null);
  assert.match(none.problems.join("; "), /Mynt found no source files in the build to measure coverage against/);
});

test("what counts as source: lockfiles, generated output and installed packages are left out of the manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "mynt-review-src-"));
  try {
    for (const [p, text] of Object.entries({ "src/a.ts": "a\nb\n", "src/a.d.ts": "x\n", "package-lock.json": "{}\n", "node_modules/x/index.js": "x\n", "dist/a.js": "x\n", "Dockerfile": "FROM scratch", "README.md": "# hi\n", "logo.png": "x", "empty.ts": "" })) {
      mkdirSync(join(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    const { facts } = factsFor(dir, toolLog(dir, [{ path: "empty.ts" }]), null);
    assert.deepEqual(facts.manifest, [{ path: "Dockerfile", lines: 1, bytes: 12 }, { path: "empty.ts", lines: 0, bytes: 0 }, { path: "src/a.ts", lines: 2, bytes: 4 }]);
    assert.equal(reviewLineCoverage(facts.manifest, facts.reads, 0.9).files_read, 1, "an empty file counts once opened");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the scope is answered item by item: reviewed with a file Mynt saw opened, or not applicable with why, or it is incomplete", () => {
  const files = filesOf(SOUND);
  const base = reportFor(files);
  const withItem = (id, answer) => ({ ...base, scope: base.scope.flatMap((a) => (a.id === id ? (answer ? [{ id, ...answer }] : []) : [a])) });
  const run = (report) => judged(SOUND, allReads(SOUND), report).verdict;
  // Not applicable, with a reason about this app: accepted for an item that can be.
  let v = run(withItem("required_disclosures", { status: "not_applicable", why: "This service shows no product to customers: it only answers signed requests from Mynt." }));
  assert.equal(v.complete, true, JSON.stringify(v.problems));
  assert.deepEqual(v.scope.find((i) => i.id === "required_disclosures"), { id: "required_disclosures", title: "The app's use of the product's required disclosures", why: "This service shows no product to customers: it only answers signed requests from Mynt.", notes: null, status: "not_applicable", ok: true, files: 0, problem: null });
  // Never for an item that applies to every application.
  v = run(withItem("secrets_keys", { status: "not_applicable", why: "The app has no secrets of its own to speak of at all." }));
  assert.equal(v.complete, false);
  assert.match(v.problems[0], /1 of the scope's 9 items isn't covered: Secrets and key handling \(it applies to every application, so it can't be not applicable\)/);
  // Not reviewed, honestly said: incomplete, with the reviewer's reason.
  v = run(withItem("dependencies_supply_chain", { status: "not_reviewed", why: "Ran out of time before reading the manifests and lockfiles." }));
  assert.equal(v.complete, false);
  assert.match(v.problems[0], /Dependency and supply-chain use \(not reviewed: Ran out of time before reading the manifests and lockfiles\.\)/);
  // An item left out altogether.
  v = run(withItem("authorisation_routes", null));
  assert.match(v.problems.join("; "), /Authorisation on every route \(the report has no answer for it\)/);
  assert.equal(v.scope.find((i) => i.id === "authorisation_routes").status, "missing");
  // "Reviewed", naming only files Mynt has no read of: not the reviewer's word to give.
  v = judged(SOUND, [{ path: "api/src/server.ts" }, { path: "web/src/App.tsx" }, { path: "package.json" }], withItem("data_exposure_between_users", { status: "reviewed", files: ["api/src/statements.ts"], notes: "Checked that statements are keyed to their owner." }), 0.5).verdict;
  assert.equal(v.complete, false);
  assert.match(v.problems[0], /Data exposure between users \(Mynt has no read of any file it names \(api\/src\/statements\.ts\)\)/);
});

test("the report must match its schema, and a report that doesn't is incomplete with what is wrong", () => {
  const files = filesOf(SOUND);
  assert.deepEqual(reportSchemaErrors(reportFor(files, [PLANTED.missing_authorisation])), []);
  assert.match(reportSchemaErrors({ scope: [] }).join("; "), /must have required property 'scope_version'/);
  assert.match(reportSchemaErrors(reportFor(files, [], { complete: true })).join("; "), /must NOT have additional properties 'complete'/, "the reviewer has no field to call itself complete in");
  assert.match(reportSchemaErrors(reportFor(files, [{ ...PLANTED.missing_authorisation, severity: "blocker" }])).join("; "), /\/findings\/0\/severity: must be equal to one of the allowed values/);
  const noNotes = reportFor(files);
  delete noNotes.scope[0].notes;
  assert.match(reportSchemaErrors(noNotes).join("; "), /\/scope\/0: must have required property 'notes'/);
  const v = judged(SOUND, allReads(SOUND), reportFor(files, [], { complete: true })).verdict;
  assert.equal(v.complete, false);
  assert.match(v.problems[0], /^the report doesn't match its schema \(the report: must NOT have additional properties 'complete'\)/);
  // Not an object at all, and a scope from another version.
  assert.equal(judged(SOUND, allReads(SOUND), "not a report").verdict.complete, false);
  assert.match(judged(SOUND, allReads(SOUND), reportFor(files, [], { scope_version: 2 })).verdict.problems.join("; "), /answers version 2 of the scope; Mynt's is version 1/);
});

test("the reviewer's own script applies the same rules before it ends: the manifest Mynt counts, and what Mynt wouldn't accept", () => {
  const script = fileURLToPath(new URL("../workspaces/staging-review/scripts/review.mjs", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "mynt-review-ws-"));
  try {
    mkdirSync(join(home, "job"));
    const files = filesOf(FLAWED);
    const job = { ...JSON.parse(reviewerJob({ minutes: 60, budgetUsd: 15, model: "m", minCoverage: 0.9 }).jobFiles["job/review.json"]), app_dir: FLAWED, output: join(home, "report.json"), tool_log: join(home, "agent.jsonl") };
    writeFileSync(join(home, "job/review.json"), JSON.stringify(job));
    writeFileSync(join(home, "job/scope.json"), REVIEW_SCOPE_TEXT);
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: home, encoding: "utf8" });
    // The same list as Mynt's own script makes.
    const listed = run("manifest");
    assert.equal(listed.status, 0, listed.stderr);
    const { facts } = factsFor(FLAWED, "", null);
    assert.deepEqual(listed.stdout.trim().split("\n").slice(0, -1).map((l) => l.trim().split(/\s+/)).map(([lines, path]) => ({ path, lines: Number(lines) })), facts.manifest.map(({ path, lines }) => ({ path, lines })));
    // A draft with a paraphrased quote, an unanswered item and half the source unread.
    const draft = reportFor(files, [{ ...PLANTED.missing_authorisation, quote: "statementsOf(accountId) without an owner check" }]);
    draft.scope.pop();
    writeFileSync(job.output, JSON.stringify(draft));
    writeFileSync(job.tool_log, toolLog(FLAWED, [{ path: "api/src/server.ts" }]));
    let r = run("check");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /scope: no answer for 'required_disclosures'/);
    assert.match(r.stdout, /findings\[0\]: the quote isn't in api\/src\/server\.ts: copy it exactly/);
    assert.match(r.stdout, /coverage: [\d.]+% of the source lines opened with the Read tool, under the 90% needed/);
    assert.match(r.stdout, /Fix these, then check again \(2 check\(s\) left\)/);
    // Put right: it says ok, and that the verdict is still Mynt's.
    writeFileSync(job.output, JSON.stringify(reportFor(files, [PLANTED.missing_authorisation, PLANTED.app_key_forward])));
    writeFileSync(job.tool_log, toolLog(FLAWED, allReads(FLAWED)));
    r = run("check");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ok: 9 scope items answered, 2 finding\(s\)\. Mynt checks the report itself once you end your turn\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
