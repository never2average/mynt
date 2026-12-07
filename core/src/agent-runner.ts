// The small Node program Mynt runs in a sandbox to drive Claude Code headless. Mynt, not the sandbox
// host, runs the agent: it installs a pinned Claude Code, gives it a prompt and a dollar budget, and
// reaches the model only through Mynt's agent proxy with a per-build token, so no Anthropic key ever
// enters the sandbox.
//
// Mynt writes <dir>/config.json ({ prompt, cwd, model, budgetUsd, version }) and <dir>/auth.json (the
// build token and the env pointing Claude Code at Mynt's proxy, for the Anthropic API or Vertex AI, and
// optionally Mynt's MCP server as the agent's tools; read once, then deleted), then runs `node <dir>/runner.mjs <dir>` detached. The
// runner keeps <dir>/state.json up to date and copies Claude Code's stream-json output to
// <dir>/agent.jsonl. To steer, Mynt drops a file into <dir>/inbox/: the runner interrupts the current
// turn and sends the message as the next one. A file with `finish: true` ends a held session (see HOLD below) once
// the current turn is over, without interrupting it. A file with `stop: true` interrupts the current turn and ends
// the run once it has stopped (an app workspace's Stop).
//
// Resuming a conversation (an app workspace's turns, app-workspaces.ts): config.json's `resume` is the Claude Code
// session to continue (claude --resume). When Mynt has restored that session onto this machine (the machine is new, or
// the conversation was last used elsewhere), its transcript is at <dir>/restore/session.jsonl and its todo lists in
// <dir>/restore/todos/: the runner puts them where Claude Code keeps them before it starts.

export const CLAUDE_CODE_VERSION = "2.1.314";

export interface AgentState {
  session_id: string | null;
  cost_usd: number;
  turns: number; // results seen
  sent: number; // user messages sent
  last_subtype: string | null; // "success" when the last turn finished cleanly
  done: boolean;
  exit_code: number | null;
  error: string | null;
  summary: string | null; // the agent's final message
  // A held session only: why it is finishing ("developer", "idle", "ttl", "cap"; null until then), and how many
  // messages arrived once it was finishing (never sent: the session ends after shipping).
  finish?: string | null;
  undelivered?: number;
  // The inbox items whose message reached the agent, by file name; and whether a stop item ended the run.
  delivered?: string[];
  stopped?: boolean;
}

// Where Claude Code keeps a working directory's sessions: ~/.claude/projects/<the directory, every character but
// letters and digits made a dash>/<session id>.jsonl.
export const claudeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

export const AGENT_RUNNER = String.raw`
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = process.argv[2];
const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
unlinkSync(join(dir, "auth.json"));

const state = { session_id: null, cost_usd: 0, turns: 0, sent: 0, last_subtype: null, done: false, exit_code: null, error: null, summary: null };
// One turn of an app workspace's conversation: which messages reached the agent, and whether it was stopped.
if (cfg.turn) {
  state.delivered = [];
  state.stopped = false;
}
const save = () => {
  writeFileSync(join(dir, "state.tmp"), JSON.stringify(state));
  renameSync(join(dir, "state.tmp"), join(dir, "state.json"));
};
save();

const prefix = join(homedir(), ".mynt-claude");
const bin = join(prefix, "node_modules", ".bin", "claude");
try {
  if (!existsSync(bin)) {
    execFileSync("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "@anthropic-ai/claude-code@" + cfg.version], { stdio: "ignore" });
  }
} catch {
  state.done = true;
  state.error = "Couldn't install Claude Code " + cfg.version;
  save();
  process.exit(1);
}

mkdirSync(cfg.cwd, { recursive: true });
// Only the model calls, through Mynt: no telemetry, update checks or other outside traffic.
const env = { ...process.env, ...auth.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
for (const k of ["ANTHROPIC_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"]) delete env[k];
// --include-partial-messages: the model's output as it's generated (stream_event lines), so Mynt can show the
// agent's words (and thinking) as it writes them. Only their text is kept (see compact below).
const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
  "--dangerously-skip-permissions", "--max-budget-usd", String(cfg.budgetUsd)];
if (cfg.model) args.push("--model", cfg.model);
// Summaries of the model's thinking rather than redacted blocks: where the API would otherwise return thinking with
// its text omitted (the setting's default), the reasoning Mynt shows the developer is empty. showThinkingSummaries
// is Claude Code's documented settings key for this; Mynt passes it as the run's own settings file.
const settingsFile = join(dir, "settings.json");
writeFileSync(settingsFile, JSON.stringify({ showThinkingSummaries: true }));
args.push("--settings", settingsFile);
// Mynt's MCP server, when the run gets one: the config holds the token, so it's private to this user.
if (auth.mcp) {
  const mcpFile = join(dir, "mcp.json");
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { mynt: { type: "http", url: auth.mcp.url, headers: { Authorization: "Bearer " + auth.mcp.token } } } }), { mode: 0o600 });
  args.push("--mcp-config", mcpFile, "--strict-mcp-config");
}
// Continuing a conversation: its session restored where Claude Code looks for it, when Mynt brought it back.
if (typeof cfg.resume === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(cfg.resume)) {
  const restore = join(dir, "restore");
  const session = join(restore, "session.jsonl");
  if (existsSync(session)) {
    const projects = join(homedir(), ".claude", "projects", cfg.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(projects, { recursive: true });
    copyFileSync(session, join(projects, cfg.resume + ".jsonl"));
  }
  const todos = join(restore, "todos");
  if (existsSync(todos)) {
    const into = join(homedir(), ".claude", "todos");
    mkdirSync(into, { recursive: true });
    for (const f of readdirSync(todos)) if (/^[A-Za-z0-9_.-]+\.json$/.test(f)) copyFileSync(join(todos, f), join(into, f));
  }
  rmSync(restore, { recursive: true, force: true });
  args.push("--resume", cfg.resume);
}
const child = spawn(bin, args, { cwd: cfg.cwd, env, stdio: ["pipe", "pipe", "pipe"] });

const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
const say = (text) => {
  send({ type: "user", message: { role: "user", content: text } });
  state.sent++;
  save();
};

const inbox = join(dir, "inbox");
mkdirSync(inbox, { recursive: true });
const seen = new Set();
const unreadable = new Map();
// Dot-files are inbox items still being written (Mynt renames them into place when whole).
const pending = () => readdirSync(inbox).filter((f) => !f.startsWith(".") && !seen.has(f)).sort();
let ended = false;
// After its input is closed, Claude Code exits on its own, unless a background task it started (a preview
// server, say) keeps it alive: then it sits silent, waking only to report on that task. So once it has produced
// no output at all for this long, end it; its last result stands. Any output resets the clock: sub-agents working
// in the background after the lead's turn ends keep streaming, and must not be cut off.
// But silence isn't idleness while Claude Code reports background tasks of its own (a long scan it is waiting on):
// then wait, up to BACKGROUND_MAX_MS of silence in all. A preview meant to outlive the agent is started detached,
// outside Claude Code's tasks, so it never holds the agent open.
const SETTLE_MS = Number(process.env.MYNT_AGENT_SETTLE_MS || 300000);
const BACKGROUND_MAX_MS = Number(process.env.MYNT_AGENT_BACKGROUND_MAX_MS || 3600000);
let quiet = null;
let background = 0;
let lastOutput = Date.now();
const settle = () => {
  clearTimeout(quiet);
  quiet = setTimeout(() => {
    if (background > 0 && Date.now() - lastOutput < BACKGROUND_MAX_MS) return settle();
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 10000).unref();
  }, SETTLE_MS);
};
// A session (MYNT_AGENT_HOLD=1) stays open between the developer's messages: Claude Code keeps its context and
// waits on the inbox, until a finish message (Mynt writes one when the developer ships) or until it has been idle,
// with nothing running and nothing waiting, for MYNT_AGENT_IDLE_MS. Idle ends it the same way finishing does: the
// finish prompt (config.json's finishPrompt) is its last message, so the work is shipped, not lost. The machine's
// idle time still counts against the build's cap.
const HOLD = process.env.MYNT_AGENT_HOLD === "1";
const idleSetting = Number(process.env.MYNT_AGENT_IDLE_MS);
// setTimeout fires at once for anything over 2^31-1 ms, so longer settings are held to that.
const IDLE_MS = Number.isFinite(idleSetting) && idleSetting >= 1 ? Math.min(idleSetting, 2147483647) : 900000;
let finishing = !HOLD;
let idleTimer = null;
if (HOLD) {
  state.finish = null; // why the session is finishing: "developer", "idle", or Mynt's own reason ("ttl", "cap")
  state.undelivered = 0; // messages that arrived once it was finishing: never sent, since the session then ends
}
const finish = (why, message) => {
  finishing = true;
  clearTimeout(idleTimer);
  state.finish = why;
  save();
  say(message);
};
// Close stdin once every message has had its turn and nothing is waiting: Claude Code then exits.
const maybeEnd = () => {
  const idle = state.turns >= state.sent && pending().length === 0;
  if (!ended && idle && finishing) {
    ended = true;
    child.stdin.end();
  } else if (!ended && idle && !idleTimer) {
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!ended && !finishing && state.turns >= state.sent && pending().length === 0) finish("idle", cfg.finishPrompt || "Finish now.");
    }, IDLE_MS);
  }
  if (ended) settle();
};

// Of the partial-message events, only what Mynt shows is written to agent.jsonl, cut down to the fields it reads: a
// message starting (its id), a text or thinking block starting, and each piece of its text. The rest (tool inputs as
// they're written, thinking signatures, usage) is dropped: each whole block follows on its own line anyway.
const compact = (m) => {
  const e = m.event || {};
  const keep = { type: "stream_event", parent_tool_use_id: m.parent_tool_use_id ?? null };
  if (typeof m.api_message_id === "string") keep.api_message_id = m.api_message_id;
  if (e.type === "message_start") return { ...keep, event: { type: e.type, message: { id: e.message && e.message.id } } };
  const block = e.content_block && e.content_block.type;
  if (e.type === "content_block_start" && (block === "text" || block === "thinking")) return { ...keep, event: { type: e.type, index: e.index, content_block: { type: block } } };
  if (e.type === "content_block_delta" && e.delta && e.delta.type === "text_delta") return { ...keep, event: { type: e.type, index: e.index, delta: { type: "text_delta", text: e.delta.text } } };
  if (e.type === "content_block_delta" && e.delta && e.delta.type === "thinking_delta") return { ...keep, event: { type: e.type, index: e.index, delta: { type: "thinking_delta", thinking: e.delta.thinking } } };
  return null;
};
const log = (line) => appendFileSync(join(dir, "agent.jsonl"), line + "\n");

let buf = "";
child.stdout.on("data", (d) => {
  lastOutput = Date.now();
  if (ended) settle();
  buf += d;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      log(line);
      continue;
    }
    if (m && m.type === "stream_event") {
      const kept = compact(m);
      if (kept) log(JSON.stringify(kept));
      continue;
    }
    log(line);
    if (m.type === "system" && m.subtype === "init") state.session_id = m.session_id ?? null;
    if (m.type === "system" && m.subtype === "background_tasks_changed") background = Array.isArray(m.tasks) ? m.tasks.length : 0;
    if (m.type === "result") {
      state.turns++;
      state.last_subtype = m.subtype ?? null;
      if (typeof m.result === "string") state.summary = m.result.slice(0, 4000);
      if (typeof m.total_cost_usd === "number") state.cost_usd = Math.max(state.cost_usd, m.total_cost_usd);
      save();
      maybeEnd();
    }
  }
});
child.stderr.on("data", (d) => appendFileSync(join(dir, "agent.err"), d));

const timer = setInterval(() => {
  if (ended) return;
  for (const f of pending()) {
    let item;
    try {
      item = JSON.parse(readFileSync(join(inbox, f), "utf8"));
    } catch {
      // Mynt writes inbox files whole (a temporary name, then a rename), so one that won't parse is retried on the
      // next rounds before it's given up on.
      const n = (unreadable.get(f) || 0) + 1;
      unreadable.set(f, n);
      if (n >= 5) seen.add(f);
      continue;
    }
    const busy = state.turns < state.sent;
    if (item && item.stop === true) {
      // Stop: the current turn is interrupted, nothing more is sent, and the run ends once the agent has stopped.
      seen.add(f);
      state.stopped = true;
      finishing = true;
      clearTimeout(idleTimer);
      save();
      if (busy) send({ type: "control_request", request_id: "stop-" + f, request: { subtype: "interrupt" } });
      continue;
    }
    const message = item && item.message;
    if (typeof message !== "string" || !message) {
      seen.add(f);
      continue;
    }
    if (item.finish === true) {
      // Finishing never interrupts: it waits for the current turn (and anything sent before it) to end. A second
      // finish, or one for a run that isn't a session, changes nothing.
      if (busy && !finishing) break;
      seen.add(f);
      if (!finishing) finish(item.reason || "developer", message);
      continue;
    }
    seen.add(f);
    if ((HOLD && finishing) || state.stopped) {
      // The session is shipping its work (nothing may interrupt that turn, and the session ends after it), or the run
      // was stopped.
      state.undelivered = (state.undelivered || 0) + 1;
      save();
      continue;
    }
    clearTimeout(idleTimer);
    idleTimer = null;
    if (busy) send({ type: "control_request", request_id: "steer-" + f, request: { subtype: "interrupt" } });
    if (state.delivered) state.delivered.push(f);
    say(message);
  }
  // Items held back or dropped this round may have been all that kept the run open (or the idle clock stopped).
  maybeEnd();
}, 2000);

say(cfg.prompt);

child.on("exit", (code) => {
  clearInterval(timer);
  clearTimeout(quiet);
  clearTimeout(idleTimer);
  state.done = true;
  state.exit_code = code;
  save();
});
`;
