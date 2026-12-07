import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AppWorkspaces, FIRST_TURN_PREFIX, SHIP_PROMPT, scrubTranscript, stateLabel } from "../dist/app-workspaces.js";
import { BuildService, buildConfigFromEnv } from "../dist/builds.js";
import { createServer } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { CATALOG } from "./helpers.js";

// App workspaces with a stand-in sandbox host and a stand-in agent: machines that pause, resume and vanish, a tree
// that is saved as a bundle and restored from it, and an agent whose session file is saved, scrubbed and put back.

const A = "/home/user/mynt-agent";
const S = "/home/user/mynt-workspace";
const CWD = "/home/user/workspaces/coding-build";
const PROJECTS = "/home/user/.claude/projects/-home-user-workspaces-coding-build";
const COMMIT = "c".repeat(40);
const HEAD = "d".repeat(40);

function fakeHost({ canPause = true } = {}) {
  const machines = new Map();
  let n = 0;
  const gone = () => Object.assign(new Error("Freestyle GET /vms/x: 404 not found"), { status: 404 });
  const host = {
    machines,
    created: [],
    pushes: [],
    async createSandbox(opts) {
      const id = `vm_${++n}`;
      machines.set(id, { id, state: "provisioning", opts, files: new Map(), bin: new Map(), tree: null, agent: false, launches: [], cost: 0, gone: false, paused: 0, resumed: 0, secretInTree: false });
      host.created.push(id);
      return { id, state: "provisioning" };
    },
    async getSandbox(id) {
      const m = machines.get(id);
      if (!m || m.gone) throw gone();
      return { id, state: m.state };
    },
    async writeFile(id, path, content) {
      const m = machines.get(id);
      if (m.gone) throw gone();
      m.files.set(path, content);
    },
    async readFile(id, path) {
      const m = machines.get(id);
      if (m.gone) throw gone();
      return m.files.get(path) ?? null;
    },
    async host(id, port) {
      return { url: `https://${id}-${port}.preview.example` };
    },
    async costDollars(id) {
      return machines.get(id).cost;
    },
    async stop(id) {
      const m = machines.get(id);
      if (m.gone) throw gone();
      m.gone = true;
    },
    async exec(id, command) {
      const m = machines.get(id);
      if (!m || m.gone) throw gone();
      if (m.state === "archived") throw new Error("the machine is paused");
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      const blob = (path) => m.bin.get(path) ?? (m.files.has(path) ? Buffer.from(m.files.get(path)) : null);
      if (command.startsWith(`rm -rf ${A}/agent.jsonl`)) {
        for (const k of [...m.files.keys()]) if (/\/mynt-agent\/(agent\.jsonl|state\.json|inbox\/|restore\/|agent\.err)/.test(k)) m.files.delete(k);
        return ok();
      }
      if (command.includes("git config --global credential.helper")) {
        if (m.tree) return ok("already\n");
        const b64 = m.files.get(`${S}/state.bundle.b64`);
        if (b64) {
          m.tree = JSON.parse(Buffer.from(b64, "base64").toString());
          m.files.delete(`${S}/state.bundle.b64`);
          return ok("from-saved\n");
        }
        m.tree = { "README.md": "# app" };
        return ok(command.includes("git clone") ? "from-repository\n" : "from-nothing\n");
      }
      if (command.includes("npm ci")) return { processId: 55, exitCode: null, stdout: "", stderr: "" };
      if (command.includes("dev_preview.sh --stop")) return ok("stopped\n");
      if (command.includes("dev_preview.sh")) return ok("started\n");
      if (command.includes("[r]unner.mjs")) {
        m.agent = false;
        return ok();
      }
      if (command.includes("node /home/user/mynt-agent/runner.mjs")) {
        const config = JSON.parse(m.files.get(`${A}/config.json`));
        const restore = m.files.get(`${A}/restore/session.jsonl`) ?? null;
        // What the runner does first: the restored session goes where Claude Code keeps it.
        if (restore && config.resume) m.files.set(`${PROJECTS}/${config.resume}.jsonl`, restore);
        for (const k of [...m.files.keys()]) if (k.startsWith(`${A}/restore/`)) m.files.delete(k);
        m.launches.push({ config, restore, auth: JSON.parse(m.files.get(`${A}/auth.json`)), job: JSON.parse(m.files.get(`${CWD}/job/build.json`)) });
        m.agent = true;
        return { processId: 99, exitCode: null, stdout: "", stderr: "" };
      }
      const mv = command.match(/^mv -f '([^']+)' '([^']+)'$/);
      if (mv) {
        m.files.set(mv[2], m.files.get(mv[1]));
        m.files.delete(mv[1]);
        return ok();
      }
      const read = command.match(/agent\.jsonl; if \[ -f "\$f" \]; then tail -c \+(\d+) "\$f" \| head -c (\d+) \| base64 -w0; fi$/);
      if (read) {
        const log = m.files.get(`${A}/agent.jsonl`);
        const from = Number(read[1]) - 1;
        return ok(log == null ? "" : Buffer.from(log).subarray(from, from + Number(read[2])).toString("base64"));
      }
      const stat = command.match(/^stat -c %s '([^']+)' 2>\/dev\/null \|\| echo none$/);
      if (stat) {
        const b = blob(stat[1]);
        return ok(b ? `${b.length}\n` : "none\n");
      }
      const piece = command.match(/^tail -c \+(\d+) '([^']+)' \| head -c (\d+) \| base64 -w0$/);
      if (piece) {
        const from = Number(piece[1]) - 1;
        return ok(blob(piece[2]).subarray(from, from + Number(piece[3])).toString("base64"));
      }
      const session = command.match(/ls -1 ~\/\.claude\/projects\/\*\/([A-Za-z0-9_-]+)\.jsonl/);
      if (session) {
        const file = [...m.files.keys()].find((k) => k.endsWith(`/.claude/projects/-home-user-workspaces-coding-build/${session[1]}.jsonl`));
        if (!file) return { exitCode: 3, stdout: "", stderr: "" };
        m.files.set(`${S}/session.jsonl`, m.files.get(file));
        const todo = m.files.get(`/home/user/.claude/todos/${session[1]}-agent-${session[1]}.json`);
        return ok(todo ? `${session[1]}-agent-${session[1]}.json\t${Buffer.from(todo).toString("base64")}\n` : "");
      }
      if (command.includes("git bundle create")) {
        if (m.secretInTree) return { exitCode: 4, stdout: "secret-in: ./api/.env.local\n", stderr: "" };
        const bundle = Buffer.from(JSON.stringify(m.tree));
        m.bin.set(`${S}/state.bundle`, bundle);
        return ok(`wip=1\nhead=${HEAD}\n${createHash("sha256").update(bundle).digest("hex")}  ${S}/state.bundle\n`);
      }
      if (command.includes("git push -q origin")) {
        host.pushes.push({ machine: id, ref: command.match(/'([^']+)'$/)[1] });
        return ok();
      }
      if (command.includes(".git && echo ok")) return ok(m.tree ? "ok\n" : "");
      if (command.includes("git diff --cached --quiet")) return ok(`${COMMIT}\n`);
      if (command.includes("tar --exclude")) return ok(`${"a".repeat(64)}  /home/user/mynt-out/app.tgz\n`);
      return ok();
    },
    async commandStatus(id, processId) {
      const m = machines.get(id);
      return processId === 99 ? { running: m.agent, exitCode: m.agent ? null : 0 } : { running: false, exitCode: 0 };
    },
    async downloadUrl(id, path) {
      return `https://files.example/${id}${path}?sig=x`;
    },
    ...(canPause
      ? {
          async pause(id) {
            const m = machines.get(id);
            if (m.gone) throw gone();
            m.state = "archived";
            m.paused++;
          },
          async resume(id) {
            const m = machines.get(id);
            if (m.gone) throw gone();
            m.state = "ready";
            m.resumed++;
          },
        }
      : {}),
    // ---- driving the stand-ins ----
    ready(id) {
      machines.get(id).state = "ready";
    },
    last(id) {
      const l = machines.get(id).launches;
      return l[l.length - 1];
    },
    // The agent ends its turn: its log, its state, and Claude Code's own session file (with a key in it, as a
    // transcript might have).
    finishTurn(id, { session = "sess_1", cost = 0.5, ok = true, summary = "Done", delivered = [], lines = [] } = {}) {
      const m = machines.get(id);
      const log = [{ type: "system", subtype: "init", session_id: session }, { type: "assistant", message: { content: [{ type: "text", text: summary }] } }, { type: "result", subtype: ok ? "success" : "error_max_turns", total_cost_usd: cost }];
      m.files.set(`${A}/agent.jsonl`, (m.files.get(`${A}/agent.jsonl`) ?? "") + log.map((l) => JSON.stringify(l) + "\n").join(""));
      m.files.set(`${A}/state.json`, JSON.stringify({ session_id: session, cost_usd: cost, turns: 1, sent: 1, last_subtype: ok ? "success" : "error_max_turns", done: true, exit_code: 0, error: null, summary, delivered }));
      const prior = m.files.get(`${PROJECTS}/${session}.jsonl`) ?? "";
      const added = [...lines, { type: "user", message: { content: "env MYNT_SANDBOX_KEY=mynt_test_abcdefghijklmnop" }, uuid: `u${prior.length}` }, { type: "assistant", message: { content: [{ type: "thinking", thinking: "ok", signature: "sig_mynt_test_abcdefgh" }] } }];
      m.files.set(`${PROJECTS}/${session}.jsonl`, prior + added.map((l) => JSON.stringify(l) + "\n").join(""));
      m.files.set(`/home/user/.claude/todos/${session}-agent-${session}.json`, JSON.stringify([{ content: "Build the form", status: "in_progress" }]));
      m.agent = false;
    },
    // The agent mid-turn (a message sent, no result yet): steers reach it.
    busy(id) {
      machines.get(id).files.set(`${A}/state.json`, JSON.stringify({ session_id: "sess_1", cost_usd: 0.1, turns: 0, sent: 1, last_subtype: null, done: false, exit_code: null, error: null, summary: null, delivered: [] }));
    },
  };
  return host;
}

function fakeRepos() {
  return {
    async installationFor() {
      return 77;
    },
    async tokenFor() {
      return { token: "ghs_short_lived_token_abc", expires_at: new Date(Date.now() + 3600e3).toISOString() };
    },
    installUrl: () => "https://github.com/apps/mynt-builder/installations/new",
    async installationAccount() {
      return { login: "mynt-apps", type: "Organization" };
    },
    async openPullRequest(repo) {
      return `https://github.com/${repo}/pull/1`;
    },
  };
}

function fakeManagedHost() {
  return {
    name: "fake",
    owns: (r) => r.toLowerCase().startsWith("mynt-apps/"),
    async access() {
      return 77;
    },
    async create(name) {
      return { repository: `mynt-apps/${name}`, access: 77 };
    },
    async readCredentials() {
      return { username: "x-access-token", password: "ghs_readonly" };
    },
    cloneUrl: (r) => `https://git.example/${r}.git`,
  };
}

async function setup({ host = fakeHost(), config = {} } = {}) {
  const pg = new PGlite();
  const db = { query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s), close: () => pg.close() };
  const store = await Store.open(db, CATALOG);
  const builds = await BuildService.open(db, store, host, fakeRepos(), { ...buildConfigFromEnv({}), publicUrl: "https://mynt.example.com", agentBackend: { kind: "anthropic", apiKey: "sk-ant-test" }, ...config });
  builds.managedHost = fakeManagedHost();
  const clock = { now: Date.parse("2026-12-07T10:00:00Z") };
  const ws = await AppWorkspaces.open(db, store, builds, { now: () => clock.now, idlePauseMs: () => 10 * 60_000, idleDeleteMs: () => 24 * 3600_000 });
  const as = async (name, roles) => (await store.createUser(name, roles)).user;
  const connect = async (user) => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createServer(store, user, { builds }).connect(s);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(c);
    return client;
  };
  const call = async (client, name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    let data;
    try {
      data = JSON.parse(res.content[0].text);
    } catch {
      data = { error: res.content[0].text };
    }
    return { isError: res.isError ?? false, data };
  };
  const dev = await connect(await as("Dev", ["developer"]));
  const app = (await call(dev, "create_app", { name: "Saver", description: "Savings ideas", audience: "Savers", product_ids: ["fixed-deposit"] })).data;
  // Ticks the worker, moving the clock on a little each time (the machine checks run at most once a minute).
  const tick = async (ms = 1000) => {
    clock.now += ms;
    await ws.tick();
  };
  return { pg, store, builds, ws, host, clock, dev, app, call, connect, as, tick };
}

// The first message: a machine, set up, the turn running on it.
async function firstTurn(ctx, message = "Build a savings goal tracker with a form") {
  const { call, dev, app, host, tick } = ctx;
  const sent = await call(dev, "send_workspace_message", { app_id: app.id, message });
  assert.equal(sent.isError, false, JSON.stringify(sent.data));
  const vm = host.created.at(-1);
  host.ready(vm);
  await tick(); // set up
  await tick(); // turn launched
  return { sent: sent.data, vm };
}

test("the first message makes the app's workspace, and each turn's session and tree are saved outside the machine", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick, pg } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  assert.equal(sent.steered, false);
  const m = host.machines.get(vm);
  assert.equal(m.opts.ttlSeconds, undefined, "a workspace's machine has no fixed lifetime: Mynt pauses and deletes it");
  assert.equal(m.opts.idleDeleteSeconds, 25 * 3600, "the host's own backstop, past Mynt's delete");
  assert.equal(m.opts.maxRunSeconds, 12 * 3600);
  assert.match(m.opts.env.MYNT_SANDBOX_KEY, /^mynt_test_/);
  assert.equal(m.opts.env.GITHUB_TOKEN, undefined, "the push token is a file refreshed each turn, never the machine's environment");
  assert.equal(m.files.get("/home/user/.mynt-git-token"), "ghs_short_lived_token_abc");
  const first = host.last(vm);
  assert.equal(first.config.prompt, FIRST_TURN_PREFIX + "Build a savings goal tracker with a form");
  assert.equal(first.config.turn, true);
  assert.equal(first.config.resume, undefined, "a new conversation starts a new session");
  assert.equal(first.job.build.mode, "workspace");
  assert.equal(first.job.build.branch, `mynt/workspace-${app.id.slice(0, 8)}`);
  assert.equal(first.job.goal, undefined);
  assert.equal(await ctx.builds.agentTokenActive(first.auth.token), true, "the turn's token reaches the model through Mynt's proxy");
  assert.equal((await ctx.builds.agentRun(first.auth.token)).key, `turn:${(await ws.view(app.id)).turn.id}`);

  let view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.state, "warm");
  assert.equal(view.label, "Warm");
  assert.equal(view.turn.status, "running");

  host.finishTurn(vm, { session: "sess_1", summary: "Built the form" });
  await tick(); // turn done: saved, then the preview
  const turn = await ws.turn(sent.turn_id);
  assert.equal(turn.status, "done");
  assert.equal(await ctx.builds.agentTokenActive(first.auth.token), false, "the token dies with its turn");
  const conv = (await pg.query("SELECT agent_session_id, transcript, todos FROM financial_products.workspace_conversations WHERE id = $1", [sent.conversation_id])).rows[0];
  assert.equal(conv.agent_session_id, "sess_1");
  const transcript = gunzipSync(Buffer.from(conv.transcript)).toString();
  assert.ok(!transcript.includes("mynt_test_abcdefghijklmnop"), "the transcript is scrubbed of the keys in it");
  assert.match(transcript, /\[redacted\]/);
  assert.match(transcript, /sig_mynt_test_abcdefgh/, "a thinking signature is left as it is, so the session still resumes");
  for (const line of transcript.trim().split("\n")) JSON.parse(line);
  assert.deepEqual(conv.todos, { "sess_1-agent-sess_1.json": [{ content: "Build the form", status: "in_progress" }] });
  const tree = (await pg.query("SELECT bundle, head_commit, wip, pushed FROM financial_products.app_workspace_trees WHERE app_id = $1", [app.id])).rows[0];
  assert.deepEqual(JSON.parse(Buffer.from(tree.bundle).toString()), { "README.md": "# app" });
  assert.equal(tree.head_commit, HEAD);
  assert.equal(tree.wip, true);
  assert.equal(tree.pushed, true);
  assert.deepEqual(host.pushes.at(-1), { machine: vm, ref: `+HEAD:refs/heads/mynt/workspace-${app.id.slice(0, 8)}` });

  await tick(31_000); // the preview, once the turn is over
  view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.preview_url, `https://${vm}-5173.preview.example`);
  assert.equal(view.turn, null);
  assert.equal(view.conversation.turns, 1);
  assert.equal(view.conversation.resumable, true);

  // The conversation's activity: the developer's message, then the agent's.
  const activity = (await call(dev, "get_workspace_activity", { conversation_id: sent.conversation_id, after: 0 })).data;
  assert.deepEqual(
    activity.activity.filter((a) => a.type === "user" || a.type === "message").map((a) => [a.type, a.summary]),
    [
      ["user", "Build a savings goal tracker with a form"],
      ["message", "Built the form"],
    ],
  );

  // The next message: the same machine, the same session continued (no restore: it's on the machine).
  const next = (await call(dev, "send_workspace_message", { app_id: app.id, message: "Add a chart" })).data;
  assert.equal(next.conversation_id, sent.conversation_id);
  await tick();
  const second = host.last(vm);
  assert.equal(second.config.prompt, "Add a chart", "later turns are the developer's words: the agent has the conversation");
  assert.equal(second.config.resume, "sess_1");
  assert.equal(second.restore, null);
  assert.equal(host.created.length, 1);
});

test("a message mid-turn steers it; one that arrives as the turn ends becomes the next turn", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  host.busy(vm);
  const steer = (await call(dev, "send_workspace_message", { app_id: app.id, message: "Use green buttons" })).data;
  assert.equal(steer.steered, true);
  assert.equal(steer.turn_id, sent.turn_id);
  const inbox = [...host.machines.get(vm).files.entries()].filter(([k]) => k.startsWith(`${A}/inbox/`) && !k.includes("/."));
  assert.deepEqual(JSON.parse(inbox[0][1]), { message: "Use green buttons" });
  // The agent ended its turn without reading it: it becomes the next turn, not lost.
  host.finishTurn(vm, { delivered: [] });
  await tick();
  const view = await ws.view(app.id);
  assert.equal(view.turn.status, "queued");
  await tick();
  assert.equal(host.last(vm).config.prompt, "Use green buttons");
  assert.equal(host.last(vm).config.resume, "sess_1");
});

test("Stop interrupts the turn, keeps its work and saves it; the conversation carries on", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick, pg } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  const stopped = (await call(dev, "stop_workspace_turn", { app_id: app.id })).data;
  assert.equal(stopped.stopped, true);
  const item = [...host.machines.get(vm).files.entries()].find(([k]) => k.startsWith(`${A}/inbox/`) && !k.includes("/."));
  assert.deepEqual(JSON.parse(item[1]), { stop: true });
  await tick(); // still within the grace: the runner is given time to stop the agent itself
  assert.equal(host.machines.get(vm).agent, true);
  await tick(31_000); // past it: killed
  assert.equal(host.machines.get(vm).agent, false);
  const turn = await ws.turn(sent.turn_id);
  assert.equal(turn.status, "stopped");
  assert.ok((await pg.query("SELECT 1 FROM financial_products.app_workspace_trees WHERE app_id = $1", [app.id])).rows.length, "the work so far is saved");
  const activity = (await call(dev, "get_workspace_activity", { conversation_id: sent.conversation_id })).data.activity;
  assert.ok(activity.some((a) => a.type === "workspace" && /^Stopped\./.test(a.summary)));
  // Carry on: the same conversation.
  const again = (await call(dev, "send_workspace_message", { app_id: app.id, message: "Carry on, but simpler" })).data;
  assert.equal(again.conversation_id, sent.conversation_id);
});

test("idle, the workspace is saved and paused; the next message resumes it as it was, in seconds", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick, clock } = ctx;
  const { vm } = await firstTurn(ctx);
  host.finishTurn(vm);
  await tick();
  host.machines.get(vm).cost = 0.4;
  await tick(9 * 60_000); // not yet
  assert.equal((await ws.get(app.id)).state, "warm");
  assert.equal((await ws.view(app.id)).idle.pauses_at !== null, true);
  await tick(2 * 60_000); // past ten minutes idle
  const w = await ws.get(app.id);
  assert.equal(w.state, "paused");
  assert.equal(host.machines.get(vm).paused, 1);
  let view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.label, "Paused");
  assert.equal(view.idle.deletes_at, new Date(clock.now + 24 * 3600_000).toISOString());
  assert.ok(view.events.some((e) => e.kind === "pause"));
  assert.ok(view.month_spend_usd >= 0.9, "the turn's model spend and the machine's time are both counted");

  const sent = (await call(dev, "send_workspace_message", { app_id: app.id, message: "Now add a settings page" })).data;
  assert.equal(host.machines.get(vm).resumed, 1, "resumed, not rebuilt");
  assert.equal(sent.workspace.label, "Restoring");
  await tick(); // resumed: warm
  view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.state, "warm");
  assert.equal(view.restored_from, "paused");
  await tick(); // the turn
  assert.equal(host.created.length, 1, "the same machine");
  assert.equal(host.last(vm).config.resume, "sess_1");
  assert.equal(host.last(vm).restore, null, "the session is still on the machine");
});

test("a paused workspace is deleted after a day; the next message rebuilds it from the saved state and the agent resumes", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick } = ctx;
  const { vm } = await firstTurn(ctx);
  host.machines.get(vm).tree["web/src/App.tsx"] = "export const App = () => 'saved';";
  host.finishTurn(vm, { session: "sess_1" });
  await tick();
  await tick(11 * 60_000); // paused
  await tick(25 * 3600_000); // deleted
  assert.equal(host.machines.get(vm).gone, true);
  let view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.state, "saved");
  assert.equal(view.label, "Saved");
  assert.equal(view.saved.uncommitted_work, true);

  await call(dev, "send_workspace_message", { app_id: app.id, message: "Make the chart blue" });
  const vm2 = host.created.at(-1);
  assert.notEqual(vm2, vm);
  view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.label, "Restoring");
  host.ready(vm2);
  await tick(); // the tree, from the saved bundle
  assert.deepEqual(host.machines.get(vm2).tree, { "README.md": "# app", "web/src/App.tsx": "export const App = () => 'saved';" });
  view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.equal(view.label, "Rebuilt from saved state");
  await tick(); // the turn, with the conversation's session put back first
  const launch = host.last(vm2);
  assert.equal(launch.config.resume, "sess_1");
  assert.ok(launch.restore, "the transcript is restored onto the new machine");
  assert.ok(!launch.restore.includes("mynt_test_abcdefghijklmnop"));
  assert.ok(host.machines.get(vm2).files.has(`${PROJECTS}/sess_1.jsonl`), "where Claude Code looks for it");
  assert.equal(launch.config.prompt, "Make the chart blue");
});

test("a machine that vanishes while warm is noticed and rebuilt from the saved state on the next message", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick } = ctx;
  const { vm } = await firstTurn(ctx);
  host.finishTurn(vm);
  await tick();
  host.machines.get(vm).gone = true; // evicted by its host
  await tick(61_000);
  const w = await ws.get(app.id);
  assert.equal(w.state, "saved");
  assert.equal(w.sandbox_id, null);
  const events = (await call(dev, "get_app_workspace", { app_id: app.id })).data.events;
  assert.ok(events.some((e) => e.kind === "lost"));
  await call(dev, "send_workspace_message", { app_id: app.id, message: "Is it still there?" });
  const vm2 = host.created.at(-1);
  host.ready(vm2);
  await tick();
  await tick();
  assert.equal(host.last(vm2).config.resume, "sess_1");
  assert.ok(host.last(vm2).restore);
});

test("a machine lost mid-turn fails that turn; queued messages carry on on a new machine", async () => {
  const ctx = await setup();
  const { ws, host, app, tick } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  host.machines.get(vm).gone = true;
  await tick(61_000);
  const t = await ws.turn(sent.turn_id);
  assert.equal(t.status, "failed");
  assert.match(t.error, /machine is gone/);
  assert.equal((await ws.get(app.id)).state, "saved");
});

test("two conversations on one workspace: /clear starts afresh on the same tree, /resume brings the old session back", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  host.finishTurn(vm, { session: "sess_1" });
  await tick();
  const fresh = (await call(dev, "new_workspace_conversation", { app_id: app.id })).data;
  assert.notEqual(fresh.conversation_id, sent.conversation_id);
  await call(dev, "send_workspace_message", { app_id: app.id, message: "Write the README" });
  await tick();
  assert.equal(host.last(vm).config.resume, undefined, "a new conversation: fresh context");
  assert.equal(host.last(vm).config.prompt, FIRST_TURN_PREFIX + "Write the README");
  host.finishTurn(vm, { session: "sess_2" });
  await tick();
  const list = (await call(dev, "list_workspace_conversations", { app_id: app.id })).data.conversations;
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((c) => c.current), [true, false]);
  // Back to the first one: its session continues.
  assert.equal((await call(dev, "resume_workspace_conversation", { app_id: app.id, conversation_id: sent.conversation_id })).data.resumable, true);
  await call(dev, "send_workspace_message", { app_id: app.id, message: "Back to the chart" });
  await tick();
  assert.equal(host.last(vm).config.resume, "sess_1");
  assert.equal(host.last(vm).restore, null, "still on this machine");
  // A message for another conversation while a turn runs waits for nothing: it's refused, with what to do.
  const other = await call(dev, "send_workspace_message", { app_id: app.id, message: "x", conversation_id: fresh.conversation_id });
  assert.equal(other.isError, true);
  assert.match(other.data.error, /another conversation/);
  assert.equal((await call(dev, "new_workspace_conversation", { app_id: app.id })).isError, true, "no /clear mid-turn");
  assert.equal((await ws.view(app.id)).conversation.id, sent.conversation_id);
});

test("Ship runs the agent's ship turn, then Mynt verifies the tree as any build; the workspace outlives the build", async () => {
  const ctx = await setup();
  const { ws, host, app, call, dev, tick, builds, pg } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  // Ship pressed while the agent is still working: it waits for that turn.
  const ship = (await call(dev, "ship_workspace", { app_id: app.id })).data;
  assert.deepEqual(ship, { shipping: true, queued: true });
  host.finishTurn(vm);
  await tick(); // the message turn done
  await tick(); // the ship turn launched
  const launch = host.last(vm);
  assert.equal(launch.config.prompt, SHIP_PROMPT);
  assert.equal(launch.config.resume, "sess_1", "shipping happens in the conversation, with its context");
  host.machines.get(vm).files.set(`${CWD}/job/result.json`, JSON.stringify({ notes: "shipped" }));
  host.finishTurn(vm);
  await tick(); // the ship turn done: Mynt pushes a build branch and starts verifying
  const view = (await call(dev, "get_app_workspace", { app_id: app.id })).data;
  assert.ok(view.ship, JSON.stringify(view));
  const build = await builds.get(view.ship.build_id);
  assert.equal(build.status, "verifying");
  assert.equal(build.sandbox_id, vm, "verified from the workspace's tree");
  assert.equal(build.workspace_conversation_id, sent.conversation_id);
  assert.equal(build.branch, `mynt/build-${build.id.slice(0, 8)}`);
  assert.ok(host.pushes.some((p) => p.ref === `HEAD:refs/heads/${build.branch}`));
  assert.ok(build.verify_sandbox_id && build.verify_sandbox_id !== vm, "in a clean sandbox the agent never touched");
  assert.equal((await call(dev, "get_build", { build_id: build.id })).data.workspace_conversation_id, sent.conversation_id);
  // Messages while it's verified wait: the tree mustn't change under the check.
  await call(dev, "send_workspace_message", { app_id: app.id, message: "Next: notifications" });
  const launches = host.machines.get(vm).launches.length;
  await tick(61_000);
  assert.equal(host.machines.get(vm).launches.length, launches);
  assert.equal((await ws.get(app.id)).state, "warm", "and it isn't paused while verified");
  // However the build ends, the workspace's machine stays.
  await builds.stop(build, "Stopped by the test");
  assert.equal(host.machines.get(vm).gone, false);
  await tick(); // the build is over: the held message goes
  await tick();
  assert.equal(host.machines.get(vm).launches.length, launches + 1);
  assert.equal(host.last(vm).config.prompt, "Next: notifications");
  const ended = (await pg.query("SELECT type, summary FROM financial_products.workspace_activity WHERE conversation_id = $1 AND type = 'ship' ORDER BY seq", [sent.conversation_id])).rows;
  assert.equal(ended.at(-1).summary, `${build.id} stopped`);
});

test("a host that can't pause: idle saves the state and deletes the machine; the next message rebuilds it", async () => {
  const ctx = await setup({ host: fakeHost({ canPause: false }) });
  const { ws, host, app, call, dev, tick } = ctx;
  const { vm } = await firstTurn(ctx);
  host.finishTurn(vm);
  await tick();
  assert.equal((await ws.view(app.id)).idle.host_can_pause, false);
  await tick(11 * 60_000);
  assert.equal(host.machines.get(vm).gone, true);
  assert.equal((await ws.get(app.id)).state, "saved");
  const events = (await call(dev, "get_app_workspace", { app_id: app.id })).data.events;
  assert.match(events.find((e) => e.kind === "delete").message, /can't pause/);
});

test("a tree holding a key Mynt gave the machine isn't saved: the last save stands", async () => {
  const ctx = await setup();
  const { host, app, tick, pg } = ctx;
  const { vm } = await firstTurn(ctx);
  host.finishTurn(vm);
  await tick();
  const before = (await pg.query("SELECT saved_at FROM financial_products.app_workspace_trees WHERE app_id = $1", [app.id])).rows[0].saved_at;
  host.machines.get(vm).secretInTree = true;
  await ctx.call(ctx.dev, "send_workspace_message", { app_id: app.id, message: "Add the key to a file" });
  await tick();
  host.finishTurn(vm);
  await tick();
  const after = (await pg.query("SELECT saved_at FROM financial_products.app_workspace_trees WHERE app_id = $1", [app.id])).rows[0].saved_at;
  assert.equal(String(after), String(before));
  const events = (await ctx.call(ctx.dev, "get_app_workspace", { app_id: app.id })).data.events;
  assert.ok(events.some((e) => /wasn't saved: a file in it holds a key/.test(e.message)));
});

test("turns spend the developer's monthly build budget, and stop at their cap", async () => {
  const ctx = await setup({ config: { capUsd: 5, monthlyCapUsd: 5.9 } });
  const { ws, host, app, call, dev, tick, builds } = ctx;
  const { sent, vm } = await firstTurn(ctx);
  const turn = await ws.turn(sent.turn_id);
  assert.equal(turn.cap_usd, 5);
  const devId = turn.developer_id;
  assert.equal(await builds.monthSpend(devId), 5, "a running turn reserves its cap");
  // Over its cap mid-turn: stopped.
  host.machines.get(vm).files.set(`${A}/state.json`, JSON.stringify({ session_id: "s", cost_usd: 5.5, turns: 0, sent: 1, done: false }));
  await tick();
  assert.equal((await ws.turn(sent.turn_id)).status, "over_budget");
  assert.ok((await builds.monthSpend(devId)) >= 5.5);
  const refused = await call(dev, "send_workspace_message", { app_id: app.id, message: "One more thing" });
  assert.equal(refused.isError, true);
  assert.match(refused.data.error, /budget is used up/);
});

test("the workspace tools are a member's only", async () => {
  const ctx = await setup();
  const outsider = await ctx.connect(await ctx.as("Other", ["developer"]));
  const r = await ctx.call(outsider, "get_app_workspace", { app_id: ctx.app.id });
  assert.equal(r.isError, true);
  assert.match(r.data.error, /No app of yours/);
});

test("labels say what the developer sees", () => {
  assert.equal(stateLabel("warm", "new", false), "Warm");
  assert.equal(stateLabel("warm", "paused", true), "Warm");
  assert.equal(stateLabel("warm", "saved_state", true), "Rebuilt from saved state");
  assert.equal(stateLabel("paused", "new", true), "Paused");
  assert.equal(stateLabel("resuming", "new", true), "Restoring");
  assert.equal(stateLabel("provisioning", "new", false), "Starting");
  assert.equal(stateLabel("provisioning", "saved_state", true), "Restoring");
});

test("a transcript is scrubbed value by value and stays valid JSON lines", () => {
  const out = scrubTranscript(
    [
      JSON.stringify({ type: "user", message: { content: "token ghp_abcdefghijklmnopqrstuvwxyz0123" } }),
      "not json",
      JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "x", signature: "keep mynt_test_abcdefghijk" }] } }),
      "",
    ].join("\n"),
  );
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].message.content, "token [redacted]");
  assert.equal(lines[1].message.content[0].signature, "keep mynt_test_abcdefghijk");
});

test("the runner continues a conversation's session (put back first when restored) and stops on a stop item", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawn } = await import("node:child_process");
  const { AGENT_RUNNER, claudeProjectDir } = await import("../dist/agent-runner.js");
  const home = mkdtempSync(join(tmpdir(), "mynt-ws-runner-"));
  const dir = join(home, "mynt-agent");
  const cwd = join(home, "workspaces", "coding-build");
  mkdirSync(join(home, ".mynt-claude", "node_modules", ".bin"), { recursive: true });
  // A stand-in Claude Code: it records its args and whether its session file was there when it started; a turn
  // ends with a result, or (interrupted) with an interrupted result.
  const fake = join(home, ".mynt-claude", "node_modules", ".bin", "claude");
  writeFileSync(
    fake,
    `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
const r = args.indexOf("--resume");
const id = r >= 0 ? args[r + 1] : "sess_new";
const file = path.join(process.env.HOME, ".claude", "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
fs.writeFileSync(process.env.HOME + "/claude-run.json", JSON.stringify({ args, had: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, todos: fs.existsSync(process.env.HOME + "/.claude/todos/t.json") }));
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: id }));
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.type === "control_request") { console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", total_cost_usd: 0.1 })); continue; }
    if (m.type === "user" && /slow/.test(m.message.content)) continue;
    if (m.type === "user") console.log(JSON.stringify({ type: "result", subtype: "success", total_cost_usd: 0.2, result: "done" }));
  }
});
`,
  );
  chmodSync(fake, 0o755);
  const run = async (config, files = {}) => {
    mkdirSync(dir, { recursive: true });
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(dir, p, ".."), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    writeFileSync(join(dir, "runner.mjs"), AGENT_RUNNER);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ cwd, budgetUsd: 2, version: "0.0.0", turn: true, ...config }));
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ token: "t", env: {} }));
    const child = spawn(process.execPath, [join(dir, "runner.mjs"), dir], { env: { ...process.env, HOME: home }, stdio: "ignore" });
    return child;
  };
  // Restored onto a new machine: the transcript and todo lists go where Claude Code keeps them, then --resume.
  let child = await run({ prompt: "Add a chart", resume: "sess_1" }, { "restore/session.jsonl": '{"type":"user"}\n', "restore/todos/t.json": "[]" });
  await new Promise((r) => child.on("exit", r));
  let ran = JSON.parse(readFileSync(join(home, "claude-run.json"), "utf8"));
  assert.deepEqual(ran.args.slice(ran.args.indexOf("--resume"), ran.args.indexOf("--resume") + 2), ["--resume", "sess_1"]);
  assert.equal(ran.had, '{"type":"user"}\n');
  assert.equal(ran.todos, true);
  assert.equal(existsSync(join(home, ".claude", "projects", claudeProjectDir(cwd), "sess_1.jsonl")), true);
  assert.equal(existsSync(join(dir, "restore")), false, "the restore files are gone once used");
  let state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(state.last_subtype, "success");
  assert.deepEqual(state.delivered, []);
  assert.equal(state.stopped, false);
  // Stop mid-turn: the turn is interrupted and the run ends.
  child = await run({ prompt: "slow work", resume: "sess_1" });
  await new Promise((r) => setTimeout(r, 2500));
  mkdirSync(join(dir, "inbox"), { recursive: true });
  writeFileSync(join(dir, "inbox", "1-stop.json"), JSON.stringify({ stop: true }));
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0);
  state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  assert.equal(state.stopped, true);
  assert.equal(state.last_subtype, "error_during_execution");
  assert.equal(state.done, true);
});
