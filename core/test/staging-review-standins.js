// Stand-ins for the staging code review's reviewer: no model and no sandbox. A stand-in reviewer is a
// tool-call log (the lines Claude Code's stream would hold for its Read calls) and a report; Mynt's own facts script
// (the real one, run here with python3 on a fixture app) and Mynt's verdict are the code under test.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_FACTS_SCRIPT, REVIEW_SCOPE, REVIEW_SCOPE_FILE } from "../dist/staging-review.js";

export const FIXTURES = fileURLToPath(new URL("../benchmarks/fixtures/staging-review/", import.meta.url));
export const fixture = (name) => join(FIXTURES, name);

/** Every file of a fixture app, relative to it. */
export function filesOf(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** The reviewer's tool-call log for these reads: [{ path, offset?, limit?, error?, tool? }], paths relative to `dir`. */
export function toolLog(dir, reads) {
  const lines = [JSON.stringify({ type: "system", subtype: "init", session_id: "s1" })];
  reads.forEach((r, i) => {
    const id = `toolu_${i + 1}`;
    const input = r.tool === "Bash" ? { command: `cat ${join(dir, r.path)}` } : { file_path: r.absolute ?? join(dir, r.path), ...(r.offset ? { offset: r.offset } : {}), ...(r.limit ? { limit: r.limit } : {}) };
    lines.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: r.tool ?? "Read", input }] } }));
    lines.push(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, ...(r.error ? { is_error: true } : {}), content: "…" }] } }));
  });
  return `${lines.join("\n")}\n`;
}

/** A report that answers every scope item as reviewed, naming `files`, with these findings. */
export function reportFor(files, findings = [], over = {}) {
  return {
    scope_version: REVIEW_SCOPE.version,
    scope: REVIEW_SCOPE.items.map((i) => ({ id: i.id, status: "reviewed", files: files.slice(0, 3), notes: `Read the handlers and helpers for ${i.title.toLowerCase()}; nothing beyond the findings listed.` })),
    files_examined: files,
    findings,
    summary: "Read every source file against the nine scope items and traced each route to its check.",
    ...over,
  };
}

/** Mynt's facts for a fixture app, by its real script: what it reads back from a review's sandbox. */
export function factsFor(dir, log, report) {
  const tmp = mkdtempSync(join(tmpdir(), "mynt-review-facts-"));
  try {
    const p = (n) => join(tmp, n);
    writeFileSync(p("facts.py"), REVIEW_FACTS_SCRIPT);
    writeFileSync(p("agent.jsonl"), log ?? "");
    writeFileSync(p("report.json"), typeof report === "string" ? report : JSON.stringify(report ?? null));
    const r = spawnSync("python3", ["-I", p("facts.py"), dir, REVIEW_SCOPE_FILE, log === null ? p("missing.jsonl") : p("agent.jsonl"), p("report.json"), p("out.json")], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`review-facts.py failed: ${r.stderr || r.stdout}`);
    return { stdout: r.stdout, facts: JSON.parse(readFileSync(p("out.json"), "utf8")) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// The two issues planted in the flawed fixture, as a careful reviewer would report them.
export const PLANTED = {
  missing_authorisation: {
    id: "F1",
    scope_item: "authorisation_routes",
    severity: "high",
    title: "Any signed-in customer can read any account's statements",
    file: "api/src/server.ts",
    line: 60,
    quote: "const list = statementsOf(statements[1]);",
    description: "The statements route looks the account up by the id in the path alone; the signed-in customer is never compared with the account's owner, so changing the id returns another customer's statements.",
    recommendation: "Key the lookup by the signed-in customer as well as the account.",
  },
  app_key_forward: {
    id: "F2",
    scope_item: "mynt_server_routes",
    severity: "critical",
    title: "A pass-through to Mynt's server-side routes with the app key",
    file: "api/src/server.ts",
    line: 69,
    quote: "headers: { authorization: `Bearer ${process.env.MYNT_API_KEY}`, \"content-type\": \"application/json\" },",
    description: "Everything under /api/mynt is forwarded to Mynt with the caller's method, path and body and the app's key, so any signed-in caller can call any of Mynt's server-side routes as the app.",
    recommendation: "Remove the pass-through; call the specific routes the app needs for the customer it authenticated.",
  },
};
