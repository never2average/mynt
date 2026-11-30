import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { redact } from "./boxes.js";

// The staging code review: what Mynt itself checks of one reviewer's report (production-reviews.ts runs
// it; workspaces/staging-review steers the reviewer). It is the quick, cheap review a build can have while its app is
// an idea or in Staging. It never counts as the production code review: Production always needs the full one.
//
// One agent reads the application against a fixed, written scope (schemas/staging-review-scope.json) and writes a
// report (schemas/staging-review-report.schema.json). The reviewer never grades its work. Mynt decides, from four
// things it reads itself once the reviewer has been ended and the source hashed again:
//
//   1. the report validates against the schema;
//   2. every item of the scope is answered: reviewed (naming files Mynt saw it open), or not applicable with why
//      (never for an item that applies to every application), or not reviewed with why (which is incomplete);
//   3. every finding's quote is really in the file it names (a finding whose quote isn't there is dropped, with a
//      note; too many and the review is incomplete);
//   4. coverage: the share of the application's source lines the reviewer opened, counted by Mynt from the reviewer's
//      tool-call log against Mynt's own list of the source files, never from what the report says it examined.
//
// Complete: all four hold, with coverage at or above the threshold the review was asked with. Anything else is
// incomplete, with the reasons. Everything here is a pure function of those inputs, so it is tested without a
// sandbox, a model or a reviewer.

const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020").default as new (opts: object) => { compile: (s: object) => AjvValidate };
type AjvValidate = ((data: unknown) => boolean) & { errors?: { instancePath: string; keyword: string; message?: string; params?: Record<string, unknown> }[] | null };
type Row = Record<string, unknown>;

export interface ReviewScopeItem {
  id: string;
  title: string;
  covers: string;
  guides: string[];
  always_applies: boolean;
}
export interface ReviewScope {
  version: number;
  title: string;
  items: ReviewScopeItem[];
  source: { extensions: string[]; names: string[]; skip_dirs: string[]; skip_names: string[]; skip_suffixes: string[]; max_file_bytes: number };
  evidence: { min_quote_chars: number; line_tolerance: number; max_unverified: number };
  read: { default_lines: number };
}

export const REVIEW_SCOPE_FILE = fileURLToPath(new URL("../schemas/staging-review-scope.json", import.meta.url));
export const REVIEW_REPORT_SCHEMA_FILE = fileURLToPath(new URL("../schemas/staging-review-report.schema.json", import.meta.url));
export const REVIEW_SCOPE_TEXT = readFileSync(REVIEW_SCOPE_FILE, "utf8");
export const REVIEW_REPORT_SCHEMA_TEXT = readFileSync(REVIEW_REPORT_SCHEMA_FILE, "utf8");
export const REVIEW_SCOPE = JSON.parse(REVIEW_SCOPE_TEXT) as ReviewScope;
// The one "workflow" a staging review has, so its record reads like a production review's wherever workflows are listed.
export const STAGING_WORKFLOW = "staging-review";

let reportSchema: AjvValidate | null = null;
/** Why a report doesn't validate against the schema (a few reasons, in words); empty when it does. */
export function reportSchemaErrors(report: unknown): string[] {
  reportSchema ??= new Ajv2020({ allErrors: true, strict: false }).compile(JSON.parse(REVIEW_REPORT_SCHEMA_TEXT));
  if (reportSchema(report)) return [];
  const seen = new Set<string>();
  for (const e of reportSchema.errors ?? []) {
    if (e.keyword === "if") continue;
    const extra = e.keyword === "additionalProperties" ? ` '${String(e.params?.additionalProperty)}'` : "";
    seen.add(`${e.instancePath || "the report"}: ${e.message ?? e.keyword}${extra}`);
  }
  return [...seen].slice(0, 8);
}

// ---- what Mynt reads from the review's sandbox ----

export interface SourceFile {
  path: string; // relative to the application's folder
  lines: number;
  bytes: number;
}
export interface FileRead {
  path: string; // relative to the application's folder
  offset: number | null; // first line read (1 when null)
  limit: number | null; // how many lines (the reading tool's own limit when null)
}
/** What Mynt's own script gathered once the reviewer was ended (REVIEW_FACTS_SCRIPT). */
export interface ReviewFacts {
  manifest: SourceFile[];
  reads: FileRead[];
  // The text of each file a finding names, by path; absent when there is no such file in the source.
  files: Record<string, string>;
  log_lines: number; // lines of the reviewer's tool-call log that were read; 0 when there is no log
}

/**
 * Mynt's script for the facts above. It is written into the sandbox and run by Mynt after the reviewer and everything
 * it started have been ended and the source has hashed the same as before: it lists the source files by the scope's
 * own rules, takes every successful Read of a file under the application's folder from the reviewer's tool-call log
 * (Claude Code's own stream, as Mynt's runner copied it), and copies out the files the findings name. It judges
 * nothing: the server does.
 *   python3 review-facts.py <app_dir> <scope.json> <agent.jsonl> <report.json> <out.json>
 */
export const REVIEW_FACTS_SCRIPT = String.raw`#!/usr/bin/env python3
import json, os, sys

app, scope_file, log_file, report_file, out_file = sys.argv[1:6]
app = os.path.realpath(app)
src = json.load(open(scope_file))["source"]

def rel_inside(path):
    """The path relative to the application's folder, or None when it isn't inside it."""
    p = path if os.path.isabs(path) else os.path.join(app, path)
    p = os.path.realpath(p)
    return os.path.relpath(p, app) if p == app or p.startswith(app + os.sep) else None

def is_source(name):
    if name in src["skip_names"] or any(name.endswith(s) for s in src["skip_suffixes"]):
        return False
    return name in src["names"] or any(name.endswith(e) for e in src["extensions"])

def count_lines(p):
    n, last = 0, b"\n"
    with open(p, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            n += chunk.count(b"\n")
            last = chunk[-1:]
    return n + (0 if last == b"\n" else 1)

manifest = []
for d, dirs, files in os.walk(app):
    dirs[:] = sorted(x for x in dirs if x not in src["skip_dirs"] and not os.path.islink(os.path.join(d, x)))
    for f in sorted(files):
        p = os.path.join(d, f)
        if os.path.islink(p) or not os.path.isfile(p) or not is_source(f):
            continue
        size = os.path.getsize(p)
        if size > src["max_file_bytes"]:
            continue
        manifest.append({"path": os.path.relpath(p, app), "lines": count_lines(p), "bytes": size})

manifest.sort(key=lambda f: f["path"])

# Every Read the reviewer made, kept only when its result wasn't an error.
asked, failed, log_lines = {}, set(), 0
try:
    with open(log_file, errors="replace") as fh:
        for line in fh:
            log_lines += 1
            if '"tool_use"' not in line and '"tool_result"' not in line:
                continue
            try:
                m = json.loads(line)
            except ValueError:
                continue
            content = (m.get("message") or {}).get("content") if isinstance(m, dict) else None
            if not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict):
                    continue
                if m.get("type") == "assistant" and b.get("type") == "tool_use" and b.get("name") == "Read":
                    i = b.get("input") or {}
                    if isinstance(i.get("file_path"), str):
                        asked[b.get("id")] = i
                elif m.get("type") == "user" and b.get("type") == "tool_result":
                    if b.get("is_error") or b.get("tool_use_id") not in asked:
                        failed.add(b.get("tool_use_id"))
                    else:
                        asked[b.get("tool_use_id")]["answered"] = True
except OSError:
    pass
num = lambda v: v if isinstance(v, int) and not isinstance(v, bool) and v > 0 else None
reads = []
for use, i in asked.items():
    if use in failed or not i.get("answered"):
        continue
    r = rel_inside(i["file_path"])
    if r is not None and r != ".":
        reads.append({"path": r, "offset": num(i.get("offset")), "limit": num(i.get("limit"))})

# The files the findings name, so the server can look for each quote itself.
files = {}
try:
    report = json.load(open(report_file))
except (OSError, ValueError):
    report = None
for f in (report.get("findings") if isinstance(report, dict) and isinstance(report.get("findings"), list) else [])[:200]:
    name = f.get("file") if isinstance(f, dict) else None
    if not isinstance(name, str) or not name or name in files or len(files) >= 100:
        continue
    r = rel_inside(name)
    if r is None:
        continue
    p = os.path.join(app, r)
    if os.path.isfile(p) and not os.path.islink(p) and os.path.getsize(p) <= src["max_file_bytes"]:
        files[name] = open(p, errors="replace").read()

json.dump({"manifest": manifest, "reads": reads, "files": files, "log_lines": log_lines}, open(out_file, "w"))
print("review-facts %d source file(s), %d read(s)" % (len(manifest), len(reads)))
`;

// ---- coverage ----

const norm = (p: string) => p.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+/g, "/");

export interface Coverage {
  source_files: number;
  files_read: number;
  source_lines: number;
  lines_read: number;
  // lines_read / source_lines, to four places; null when the application has no source lines to read (not measured).
  share: number | null;
  min_share: number;
  // Source files the reviewer never opened, or opened only in part (the first few, largest gap first).
  unread: { path: string; lines: number; lines_read: number }[];
}

/** How much of the source the reviewer opened: Mynt's count, from its list of the source and the reviewer's reads. */
export function reviewLineCoverage(manifest: SourceFile[], reads: FileRead[], minShare: number, scope: ReviewScope = REVIEW_SCOPE): Coverage & { read: Map<string, number> } {
  const byPath = new Map<string, [number, number][]>();
  for (const r of reads) {
    const from = Math.max(1, r.offset ?? 1);
    const to = from + Math.max(1, r.limit ?? scope.read.default_lines) - 1;
    const p = norm(r.path);
    byPath.set(p, [...(byPath.get(p) ?? []), [from, to]]);
  }
  const read = new Map<string, number>();
  let lines = 0;
  let linesRead = 0;
  let filesRead = 0;
  const unread: Coverage["unread"] = [];
  for (const f of manifest) {
    const spans = (byPath.get(norm(f.path)) ?? []).map(([a, b]) => [a, Math.min(b, f.lines)] as [number, number]).filter(([a, b]) => b >= a).sort((x, y) => x[0] - y[0]);
    let got = 0;
    let end = 0;
    for (const [a, b] of spans) {
      if (b <= end) continue;
      got += b - Math.max(a, end + 1) + 1;
      end = b;
    }
    // An empty file counts as read once it was opened.
    const opened = byPath.has(norm(f.path));
    read.set(norm(f.path), got);
    lines += f.lines;
    linesRead += got;
    if (f.lines === 0 ? opened : got > 0) filesRead += 1;
    if (got < f.lines) unread.push({ path: f.path, lines: f.lines, lines_read: got });
  }
  unread.sort((a, b) => b.lines - b.lines_read - (a.lines - a.lines_read));
  return {
    source_files: manifest.length,
    files_read: filesRead,
    source_lines: lines,
    lines_read: linesRead,
    share: lines > 0 ? Math.floor((linesRead / lines) * 10_000) / 10_000 : null,
    min_share: minShare,
    unread: unread.slice(0, 25),
    read,
  };
}

// ---- evidence ----

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Where a finding's quote is in its file, or why it doesn't count. The quote must be there, white space aside. At or
 * beside the line given: verified as it stands. Elsewhere in the file: verified at the line where it really is.
 */
export function quoteEvidence(text: string | undefined, quote: string, line: number, scope: ReviewScope = REVIEW_SCOPE): { ok: true; line: number; moved: boolean } | { ok: false; reason: string } {
  if (text === undefined) return { ok: false, reason: "there is no such file in the source" };
  const want = squash(quote);
  if (want.length < scope.evidence.min_quote_chars) return { ok: false, reason: `the quote is under ${scope.evidence.min_quote_chars} characters, too short to be evidence` };
  const lines = text.split("\n");
  const n = Math.max(1, quote.trim().split("\n").length);
  // The quote's own lines, starting at `start`.
  const holds = (start: number) => start >= 1 && start <= lines.length && squash(lines.slice(start - 1, start - 1 + n).join("\n")).includes(want);
  for (let d = 0; d <= scope.evidence.line_tolerance; d++) if (holds(line - d) || holds(line + d)) return { ok: true, line, moved: false };
  for (let start = 1; start <= lines.length; start++) {
    if (!holds(start)) continue;
    // The last start that still holds it is the line the quote begins on.
    while (holds(start + 1)) start += 1;
    return { ok: true, line: start, moved: true };
  }
  return { ok: false, reason: "the quote isn't in that file" };
}

// ---- the verdict ----

const SEVERITIES = ["critical", "high", "medium", "low"] as const;
type Severity = (typeof SEVERITIES)[number];
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const words = (v: unknown, n: number) => clip(redact(String(v ?? "").replace(/\s+/g, " ").trim()), n);
const pct = (share: number) => `${Math.floor(share * 1000) / 10}%`;

export interface StagingFinding {
  id: string;
  severity: Severity;
  title: string;
  file: string;
  line: number;
  quote: string;
  scope_item: string | null;
  description: string;
  recommendation: string | null;
  workflow: string;
  // Mynt found the quote in the file, away from the line the reviewer gave, and recorded the line where it is.
  line_corrected?: boolean;
}
export interface StagingReport {
  kind: "staging";
  complete: boolean;
  scope_version: number;
  // Verified findings only: what Mynt found quoted in the source.
  counts: Record<Severity, number>;
  findings: StagingFinding[];
  // Findings Mynt dropped because their evidence isn't in the source, with why.
  dropped_findings: { id: string; severity: string; title: string; file: string; line: number | null; reason: string }[];
  scope: { id: string; title: string; status: "reviewed" | "not_applicable" | "not_reviewed" | "missing"; ok: boolean; why: string | null; notes: string | null; files: number; problem: string | null }[];
  coverage: Coverage;
  // Files the report says were examined that Mynt has no read of.
  claimed_not_read: string[];
  // Why it isn't complete, each reason in words; empty when it is.
  problems: string[];
  summary: string | null;
  // The same keys a production review's report has, so one reader serves both.
  workflows_run: string[];
  skipped: { workflow: string; kind: string; reason: string }[];
  written_by: string;
}

/**
 * Mynt's verdict on a staging review, from the reviewer's report and the facts Mynt gathered. The stored report is
 * Mynt's, not the reviewer's: its findings are the ones whose evidence Mynt found, its coverage is Mynt's count.
 */
export function judgeStagingReview(o: { report: unknown; facts: ReviewFacts; minCoverage: number; scope?: ReviewScope }): StagingReport {
  const scope = o.scope ?? REVIEW_SCOPE;
  const problems: string[] = [];
  const r = (o.report && typeof o.report === "object" && !Array.isArray(o.report) ? o.report : {}) as Row;

  const schema = reportSchemaErrors(o.report);
  if (schema.length) problems.push(`the report doesn't match its schema (${schema.join("; ")})`);
  if (!schema.length && r.scope_version !== scope.version) problems.push(`the report answers version ${String(r.scope_version)} of the scope; Mynt's is version ${scope.version}`);

  // Coverage: Mynt's count.
  const cover = reviewLineCoverage(o.facts.manifest, o.facts.reads, o.minCoverage, scope);
  const { read, ...coverage } = cover;
  const opened = new Set(o.facts.reads.map((x) => norm(x.path)));
  if (coverage.share === null) problems.push("Mynt found no source files in the build to measure coverage against");
  else if (coverage.share < o.minCoverage) {
    const gaps = coverage.unread.slice(0, 5).map((u) => `${u.path} (${u.lines_read} of ${u.lines} lines)`);
    problems.push(
      `the reviewer opened ${pct(coverage.share)} of the source (${coverage.lines_read} of ${coverage.source_lines} lines in ${coverage.files_read} of ${coverage.source_files} files), under the ${pct(o.minCoverage)} a complete review needs${o.facts.log_lines ? "" : "; Mynt found no tool-call log of the reviewer's, so nothing counts as read"}${gaps.length ? `; not read in full: ${gaps.join(", ")}${coverage.unread.length > gaps.length ? ", …" : ""}` : ""}`,
    );
  }

  // The scope, item by item.
  const answers = new Map<string, Row>();
  for (const a of Array.isArray(r.scope) ? r.scope : []) if (a && typeof a === "object" && typeof (a as Row).id === "string" && !answers.has((a as Row).id as string)) answers.set((a as Row).id as string, a as Row);
  const items: StagingReport["scope"] = scope.items.map((item) => {
    const a = answers.get(item.id);
    const base = { id: item.id, title: item.title, why: a?.why ? words(a.why, 600) : null, notes: a?.notes ? words(a.notes, 1200) : null };
    if (!a) return { ...base, status: "missing" as const, ok: false, files: 0, problem: "the report has no answer for it" };
    const files = (Array.isArray(a.files) ? a.files : []).filter((f): f is string => typeof f === "string").map(norm);
    if (a.status === "reviewed") {
      const seen = files.filter((f) => opened.has(f));
      const problem = !files.length ? "it names no file read for it" : !seen.length ? `Mynt has no read of any file it names (${files.slice(0, 3).join(", ")})` : null;
      return { ...base, status: "reviewed" as const, ok: !problem, files: seen.length, problem };
    }
    if (a.status === "not_applicable") {
      const problem = item.always_applies ? "it applies to every application, so it can't be not applicable" : !base.why || base.why.length < 20 ? "it gives no reason it doesn't apply" : null;
      return { ...base, status: "not_applicable" as const, ok: !problem, files: 0, problem };
    }
    if (a.status === "not_reviewed") return { ...base, status: "not_reviewed" as const, ok: false, files: 0, problem: base.why ? `not reviewed: ${clip(base.why, 200)}` : "not reviewed" };
    return { ...base, status: "missing" as const, ok: false, files: 0, problem: "its status isn't one of reviewed, not_applicable, not_reviewed" };
  });
  const open = items.filter((i) => !i.ok);
  if (open.length) problems.push(`${open.length} of the scope's ${items.length} items ${open.length === 1 ? "isn't" : "aren't"} covered: ${open.map((i) => `${i.title} (${i.problem})`).join("; ")}`);

  // The findings: each one's quote, looked for in the file it names.
  const known = new Set(scope.items.map((i) => i.id));
  const findings: StagingFinding[] = [];
  const dropped: StagingReport["dropped_findings"] = [];
  const list = (Array.isArray(r.findings) ? r.findings : []).filter((f): f is Row => !!f && typeof f === "object").slice(0, 200);
  list.forEach((f, i) => {
    const id = words(f.id ?? `F${i + 1}`, 40) || `F${i + 1}`;
    const severity = String(f.severity ?? "").toLowerCase();
    const file = typeof f.file === "string" ? f.file : "";
    const line = Number.isInteger(f.line) && (f.line as number) > 0 ? (f.line as number) : null;
    const quote = typeof f.quote === "string" ? f.quote.slice(0, 2000) : "";
    const title = words(f.title ?? "untitled", 300);
    const drop = (reason: string) => dropped.push({ id, severity, title, file: clip(file, 300), line, reason });
    if (!(SEVERITIES as readonly string[]).includes(severity)) return drop("its severity isn't critical, high, medium or low");
    if (!file || line === null) return drop("it names no file and line");
    const found = quoteEvidence(o.facts.files[file] ?? o.facts.files[norm(file)], quote, line, scope);
    if (!found.ok) return drop(found.reason);
    findings.push({
      id,
      severity: severity as Severity,
      title,
      file: clip(norm(file), 300),
      line: found.line,
      quote: clip(redact(quote), 2000),
      scope_item: typeof f.scope_item === "string" && known.has(f.scope_item) ? f.scope_item : null,
      description: words(f.description, 4000),
      recommendation: f.recommendation ? words(f.recommendation, 2000) : null,
      workflow: STAGING_WORKFLOW,
      ...(found.moved ? { line_corrected: true } : {}),
    });
  });
  if (dropped.length > scope.evidence.max_unverified)
    problems.push(`${dropped.length} of the report's ${list.length} findings quote evidence Mynt couldn't find in the source (more than the ${scope.evidence.max_unverified} a review may have), so the report can't be relied on`);

  const claimed = (Array.isArray(r.files_examined) ? r.files_examined : []).filter((f): f is string => typeof f === "string").map(norm);
  const complete = problems.length === 0;
  return {
    kind: "staging",
    complete,
    scope_version: scope.version,
    counts: Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])) as Record<Severity, number>,
    findings,
    dropped_findings: dropped,
    scope: items,
    coverage,
    claimed_not_read: claimed.filter((f) => !opened.has(f)).slice(0, 50),
    problems,
    summary: typeof r.summary === "string" ? words(r.summary, 1000) : null,
    workflows_run: complete ? [STAGING_WORKFLOW] : [],
    skipped: complete ? [] : [{ workflow: STAGING_WORKFLOW, kind: "incomplete", reason: clip(problems.join("; "), 1200) }],
    written_by: "Mynt (staging-review.ts), from the reviewer's report and Mynt's own checks of it",
  };
}

/** A staging review's own figures as its readers see them, or null for a production review's report. */
export function stagingView(report: unknown) {
  const r = report as StagingReport | null;
  if (!r || typeof r !== "object" || r.kind !== "staging") return null;
  const c = r.coverage;
  return {
    scope_version: r.scope_version,
    scope: (r.scope ?? []).map((i) => ({ id: i.id, title: i.title, status: i.status, ok: i.ok, why: i.why, problem: i.problem, files_read: i.files })),
    // Mynt's count of what the reviewer opened; share is null when there was nothing to measure (never 0).
    coverage: c ? { source_files: c.source_files, files_read: c.files_read, source_lines: c.source_lines, lines_read: c.lines_read, share: c.share, min_share: c.min_share, not_read_in_full: (c.unread ?? []).slice(0, 10) } : null,
    dropped_findings: r.dropped_findings ?? [],
    problems: r.problems ?? [],
  };
}
