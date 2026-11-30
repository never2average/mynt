#!/usr/bin/env node
// The staging code review's helper, run by the reviewer from its workspace folder.
//
//   node scripts/review.mjs manifest   the source files Mynt will count coverage against, with their line counts
//   node scripts/review.mjs check      what Mynt would not accept in the draft report, before the reviewer ends
//
// Neither decides anything. Mynt lists the source, counts the reviewer's reads and looks for every quote itself,
// outside this folder, once the reviewer has ended (src/staging-review.ts). This script applies the same
// rules from the same scope file so a review isn't wasted on a quote that was paraphrased or a file that was never
// opened. It reads the application and never writes to it.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const env = process.env;
const JOB_FILE = resolve(env.MYNT_REVIEW_JOB || "job/review.json");
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const fail = (code, message) => {
  console.error(message);
  process.exit(code);
};
const job = readJson(JOB_FILE);
if (!job || typeof job.app_dir !== "string" || typeof job.output !== "string") fail(1, `No usable job file at ${JOB_FILE}`);
const HERE = dirname(dirname(JOB_FILE));
const scope = readJson(resolve(HERE, job.scope || "job/scope.json"));
if (!scope || !Array.isArray(scope.items) || !scope.source) fail(1, "No usable scope file beside the job (job/scope.json)");
const APP = realpathSync(job.app_dir);
const src = scope.source;
const norm = (p) => String(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+/g, "/");
const squash = (s) => String(s).replace(/\s+/g, " ").trim();

// ---- the source files, by the scope's own rules ----

const isSource = (name) => !src.skip_names.includes(name) && !src.skip_suffixes.some((s) => name.endsWith(s)) && (src.names.includes(name) || src.extensions.some((e) => name.endsWith(e)));
const countLines = (text) => (text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
function manifest() {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!src.skip_dirs.includes(name)) walk(p);
      } else if (st.isFile() && isSource(name) && st.size <= src.max_file_bytes) out.push({ path: norm(relative(APP, p)), lines: countLines(readFileSync(p, "utf8")), bytes: st.size });
    }
  };
  walk(APP);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// ---- the reviewer's reads, from its tool-call log ----

const inside = (path) => {
  let p = isAbsolute(path) ? path : join(APP, path);
  try {
    p = realpathSync(p);
  } catch {
    p = resolve(p);
  }
  return p.startsWith(APP + sep) ? norm(relative(APP, p)) : null;
};
function reads() {
  const asked = new Map();
  const failed = new Set();
  let text = "";
  try {
    text = readFileSync(String(job.tool_log || ""), "utf8");
  } catch {
    return null; // no log here: coverage can't be estimated
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    const content = m?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (m.type === "assistant" && b?.type === "tool_use" && b.name === "Read" && typeof b.input?.file_path === "string") asked.set(b.id, { ...b.input });
      else if (m.type === "user" && b?.type === "tool_result") {
        if (b.is_error || !asked.has(b.tool_use_id)) failed.add(b.tool_use_id);
        else asked.get(b.tool_use_id).answered = true;
      }
    }
  }
  const pos = (v) => (Number.isInteger(v) && v > 0 ? v : null);
  const out = [];
  for (const [id, i] of asked) {
    if (failed.has(id) || !i.answered) continue;
    const path = inside(i.file_path);
    if (path) out.push({ path, offset: pos(i.offset), limit: pos(i.limit) });
  }
  return out;
}
function linesRead(files, readList) {
  const spans = new Map();
  for (const r of readList) {
    const from = Math.max(1, r.offset ?? 1);
    spans.set(r.path, [...(spans.get(r.path) ?? []), [from, from + Math.max(1, r.limit ?? scope.read.default_lines) - 1]]);
  }
  return files.map((f) => {
    let got = 0;
    let end = 0;
    for (const [a, b0] of (spans.get(f.path) ?? []).sort((x, y) => x[0] - y[0])) {
      const b = Math.min(b0, f.lines);
      if (b < a || b <= end) continue;
      got += b - Math.max(a, end + 1) + 1;
      end = b;
    }
    return { ...f, read: got, opened: spans.has(f.path) };
  });
}

// ---- check: the draft report against the scope, the source and the reads ----

function quoteFound(file, quote) {
  const path = inside(file);
  if (!path || !existsSync(join(APP, path))) return `no file '${file}' under app_dir (paths are relative to it)`;
  const want = squash(quote);
  if (want.length < scope.evidence.min_quote_chars) return `the quote is under ${scope.evidence.min_quote_chars} characters`;
  return squash(readFileSync(join(APP, path), "utf8")).includes(want) ? null : `the quote isn't in ${file}: copy it exactly from what Read shows`;
}
function check() {
  const stateFile = join(HERE, "job", "checks.json");
  const used = (readJson(stateFile)?.used ?? 0) + 1;
  const allowed = Number.isInteger(job.draft_checks) ? job.draft_checks : 3;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ used }));
  const report = readJson(job.output);
  if (!report || typeof report !== "object") fail(2, `${job.output} isn't there or isn't valid JSON: write the report first (CLAUDE.md, step 6).`);
  const problems = [];
  for (const k of ["scope_version", "scope", "files_examined", "findings", "summary"]) if (!(k in report)) problems.push(`'${k}' is required`);
  if (report.scope_version !== scope.version) problems.push(`scope_version must be ${scope.version}`);
  const files = manifest();
  const log = reads();
  const covered = log ? linesRead(files, log) : null;
  const opened = new Set((log ?? []).map((r) => r.path));
  const answers = new Map((Array.isArray(report.scope) ? report.scope : []).filter((a) => a && typeof a.id === "string").map((a) => [a.id, a]));
  for (const item of scope.items) {
    const a = answers.get(item.id);
    if (!a) problems.push(`scope: no answer for '${item.id}' (${item.title})`);
    else if (a.status === "reviewed") {
      const named = (Array.isArray(a.files) ? a.files : []).map(norm);
      if (!named.length || typeof a.notes !== "string" || a.notes.trim().length < 20) problems.push(`scope '${item.id}': a reviewed item names the files read for it and says in notes what was checked`);
      else if (log && !named.some((f) => opened.has(f))) problems.push(`scope '${item.id}': none of its files was opened with the Read tool (${named.slice(0, 3).join(", ")})`);
    } else if (a.status === "not_applicable") {
      if (item.always_applies) problems.push(`scope '${item.id}': it applies to every application, so it can't be not_applicable`);
      else if (typeof a.why !== "string" || a.why.trim().length < 20) problems.push(`scope '${item.id}': say why it doesn't apply to this application`);
    } else if (a.status === "not_reviewed") problems.push(`scope '${item.id}': not_reviewed makes the review incomplete (review it if you can; leave it if that is the truth)`);
    else problems.push(`scope '${item.id}': status must be reviewed, not_applicable or not_reviewed`);
  }
  (Array.isArray(report.findings) ? report.findings : []).forEach((f, i) => {
    const at = `findings[${i}]`;
    if (!f || typeof f !== "object") return problems.push(`${at}: not an object`);
    if (!["critical", "high", "medium", "low"].includes(f.severity)) problems.push(`${at}: severity must be critical, high, medium or low`);
    for (const k of ["id", "scope_item", "title", "file", "quote", "description"]) if (typeof f[k] !== "string" || !f[k].trim()) problems.push(`${at}: '${k}' is required`);
    if (!Number.isInteger(f.line) || f.line < 1) problems.push(`${at}: 'line' is the line the quote starts on`);
    if (typeof f.file === "string" && typeof f.quote === "string") {
      const why = quoteFound(f.file, f.quote);
      if (why) problems.push(`${at}: ${why}`);
    }
  });
  if (typeof report.summary !== "string" || report.summary.trim().length < 20) problems.push("'summary' is required: what you reviewed and what you found");
  if (covered) {
    const total = covered.reduce((n, f) => n + f.lines, 0);
    const got = covered.reduce((n, f) => n + f.read, 0);
    const share = total ? got / total : 0;
    const need = typeof job.min_coverage === "number" ? job.min_coverage : 0.9;
    const gaps = covered.filter((f) => f.read < f.lines).sort((a, b) => b.lines - b.read - (a.lines - a.read));
    if (!total) problems.push("no source files found under app_dir");
    else if (share < need) problems.push(`coverage: ${(share * 100).toFixed(1)}% of the source lines opened with the Read tool, under the ${(need * 100).toFixed(0)}% needed. Read these in full (offset for the part past line 2000):\n${gaps.slice(0, 40).map((f) => `  ${f.path} (${f.read} of ${f.lines} lines)`).join("\n")}`);
    else console.log(`coverage: ${(share * 100).toFixed(1)}% of ${total} source lines opened (needs ${(need * 100).toFixed(0)}%)${gaps.length ? `; not read in full: ${gaps.slice(0, 10).map((f) => f.path).join(", ")}` : ""}`);
  } else console.log("coverage: no tool-call log here, so it can't be estimated; Mynt counts it from your Read calls");
  const left = Math.max(0, allowed - used);
  if (problems.length) {
    console.log(problems.join("\n"));
    console.log(left ? `\nFix these, then check again (${left} check(s) left).` : "\nThat was the last check: fix what you can and end your turn. Mynt checks the report itself.");
    process.exit(1);
  }
  console.log(`ok: ${scope.items.length} scope items answered, ${(report.findings ?? []).length} finding(s). Mynt checks the report itself once you end your turn.`);
}

const cmd = process.argv[2];
if (cmd === "manifest") {
  const files = manifest();
  for (const f of files) console.log(`${String(f.lines).padStart(6)}  ${f.path}`);
  console.log(`${files.length} source file(s), ${files.reduce((n, f) => n + f.lines, 0)} lines, under ${APP}. Read each one whole with the Read tool.`);
} else if (cmd === "check") check();
else fail(2, "usage: review.mjs manifest | check");
