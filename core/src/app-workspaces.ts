// App workspaces: one long-running coding workspace per app (a Service is an app too), where the builder chat is a
// continuing conversation with the coding agent instead of a string of one-shot builds.
//
// The workspace is a sandbox machine that holds the app's working tree, its installed dependencies, its dev servers
// (the live preview) and the coding agent's own session. Each developer message is a turn: Claude Code run once in
// the machine, continuing the conversation's session (claude --resume), steerable and stoppable while it runs. When
// nothing has happened for WORKSPACE_IDLE_PAUSE_MINUTES the machine is paused, on hosts that can pause one (memory
// and disk kept, compute billing stopped), and resumed on the next message; after WORKSPACE_IDLE_DELETE_HOURS it is
// deleted. Hosts that can't pause have it deleted at the first of those instead.
//
// Everything needed to carry on is kept in Mynt, outside the machine, after every turn: the working tree (a git bundle
// with every branch and the uncommitted work as a WIP commit, also pushed to the workspace's branch in the app's
// repository), and per conversation the agent's session transcript and todo lists, scrubbed of secrets. So a machine
// that is gone (deleted when idle, expired or evicted by its host) is rebuilt from that state on the next message:
// the tree checked out as it was, dependencies installed again, and the agent resuming its conversation.
//
// Shipping is unchanged in what decides it: the agent's ship turn reviews, checks and commits the work, then Mynt
// pushes it to a build branch and verifies it in a clean sandbox (builds.ts shipFromWorkspace). Agents never grade
// their own work; only that verification puts anything online.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { StreamState, activitySummary, type ActivityEntry } from "./activity.js";
import { agentState, launchAgent, AGENT_DIR, workspaceCwd } from "./agent-host.js";
import type { AgentRun } from "./agent-proxy.js";
import { redact, shellQuote } from "./boxes.js";
import { activityLines, ACTIVITY_KEEP, MIN_BUILD_BUDGET_USD, type Build, type BuildService } from "./builds.js";
import { inTransaction, type Db } from "./db.js";
import { operationalSetting } from "./platform-settings.js";
import { sandboxGone, type SandboxHost } from "./sandbox-host.js";
import type { Store, User } from "./store.js";
import { failureMessage } from "./transient.js";
import { serialLoop } from "./worker.js";
import { memberApp } from "./workspaces.js";

export const APP_DIR = "/home/user/workspace/app";
const STATE_DIR = "/home/user/mynt-workspace";
const TOKEN_FILE = "/home/user/.mynt-git-token";
const DEV_PREVIEW = `${workspaceCwd("coding-build")}/scripts/dev_preview.sh`;
export const WORKSPACE_PREVIEW_PORT = 5173;
const READ_CHUNK = 512 * 1024;
// The largest tree bundle and (compressed) agent transcript Mynt keeps. A bigger tree is kept only on its pushed branch.
export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
// A stopped turn is given this long to stop on its own before its processes are killed.
const STOP_GRACE_MS = 30_000;
// How often a workspace's machine time is read from its host, and a paused or warm machine's state checked.
const SAMPLE_MS = 60_000;
const CHECK_MS = 60_000;
// The host's own backstop: a machine that has run this long in one go is paused, should Mynt not get to it.
const MAX_RUN_SECONDS = 12 * 3600;

export const WORKSPACE_STATES = ["none", "provisioning", "restoring", "warm", "resuming", "paused", "saved", "error"] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];
export const TURN_STATUSES = ["queued", "running", "done", "stopped", "failed", "over_budget"] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];
const TURN_OPEN: TurnStatus[] = ["queued", "running"];
const BUILD_ENDED = ["succeeded", "blocked", "failed", "stopped", "over_budget"];

// The settings (platform-settings.ts), read each time they're used.
export const idlePauseMs = (env = process.env) => Number(operationalSetting("WORKSPACE_IDLE_PAUSE_MINUTES", env) ?? 10) * 60_000;
export const idleDeleteMs = (env = process.env) => Number(operationalSetting("WORKSPACE_IDLE_DELETE_HOURS", env) ?? 24) * 3600_000;

// The first turn of a conversation, before the developer's words; later turns are the developer's words alone (the
// agent has the conversation). The ship turn's own message. How the agent works in a workspace is its workspace
// folder's (core/workspaces/coding-build/CLAUDE.md, "Workspace mode"), not this.
export const FIRST_TURN_PREFIX = 'Workspace mode (CLAUDE.md, "Workspace mode"): job/build.json describes the app. The developer\'s request:\n\n';
export const SHIP_PROMPT = 'Ship now: follow CLAUDE.md, "Workspace mode", "Shipping", on the work so far, then stop.';

export interface AppWorkspace {
  app_id: string;
  state: WorkspaceState;
  state_message: string | null;
  sandbox_id: string | null;
  sandbox_started_at: string | null;
  restored_from: "new" | "paused" | "saved_state" | null;
  setup_process_id: number | null;
  repository: string | null;
  branch: string;
  conversation_id: string | null;
  sessions_on_machine: string[];
  sandbox_key_id: string | null;
  live_preview_url: string | null;
  developer_id: string | null;
  last_active_at: string | null;
  paused_at: string | null;
  ship_requested_by: string | null;
  ship_build_id: string | null;
  sandbox_usd_seen: number;
  solana: boolean;
  created_at: string;
  updated_at: string;
}

export interface Turn {
  id: string;
  conversation_id: string;
  app_id: string;
  developer_id: string;
  kind: "message" | "ship";
  message: string;
  status: TurnStatus;
  cap_usd: number;
  cost_usd: number;
  sandbox_usd: number;
  process_id: string | null;
  activity_offset: number;
  steers: { name: string; text: string }[]; // the messages sent to the running agent, by inbox file name
  summary: string | null;
  error: string | null;
  commit_sha: string | null;
  build_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  stop_requested_at: string | null;
}

export interface Conversation {
  id: string;
  app_id: string;
  developer_id: string;
  title: string | null;
  agent_session_id: string | null;
  has_transcript: boolean;
  transcript_bytes: number | null;
  todos: unknown;
  turns: number;
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

const DDL = `
  -- Each app's long-running coding workspace (app-workspaces.ts): its machine and what's on it.
  CREATE TABLE IF NOT EXISTS financial_products.app_workspaces (
    app_id uuid PRIMARY KEY REFERENCES financial_products.apps(id),
    state text NOT NULL DEFAULT 'none',
    state_message text,
    sandbox_id text,
    sandbox_started_at timestamptz,
    restored_from text,
    setup_process_id integer,
    repository text,
    branch text NOT NULL,
    conversation_id uuid,
    -- the conversations whose agent session is on the machine (so it's restored only onto a machine without it)
    sessions_on_machine text[] NOT NULL DEFAULT '{}',
    sandbox_key_id text,
    live_preview_url text,
    -- whose budget the machine's time is charged to: whoever sent the last message
    developer_id uuid,
    last_active_at timestamptz,
    paused_at timestamptz,
    ship_requested_by uuid,
    ship_build_id uuid,
    sandbox_usd_seen numeric NOT NULL DEFAULT 0,
    solana boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- The workspace's tree as last saved: a git bundle of every branch, with the uncommitted work as refs/mynt/wip.
  CREATE TABLE IF NOT EXISTS financial_products.app_workspace_trees (
    app_id uuid PRIMARY KEY REFERENCES financial_products.apps(id),
    bundle bytea,
    bundle_sha256 text,
    bytes integer,
    head_commit text,
    wip boolean NOT NULL DEFAULT false,
    pushed boolean NOT NULL DEFAULT false,
    saved_at timestamptz NOT NULL DEFAULT now()
  );
  -- A conversation with the workspace's coding agent: its Claude Code session (the transcript, gzipped and scrubbed of
  -- secrets, and its todo lists), so it can be resumed on any machine.
  CREATE TABLE IF NOT EXISTS financial_products.workspace_conversations (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL REFERENCES financial_products.apps(id),
    developer_id uuid NOT NULL REFERENCES financial_products.users(id),
    title text,
    agent_session_id text,
    transcript bytea,
    transcript_sha256 text,
    transcript_bytes integer,
    todos jsonb,
    turns integer NOT NULL DEFAULT 0,
    cost_usd numeric NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    saved_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS workspace_conversations_app_idx ON financial_products.workspace_conversations (app_id, updated_at DESC);
  -- Each turn: a developer message (or the ship turn) the agent ran in the workspace. The turn log.
  CREATE TABLE IF NOT EXISTS financial_products.workspace_turns (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES financial_products.workspace_conversations(id),
    app_id uuid NOT NULL REFERENCES financial_products.apps(id),
    developer_id uuid NOT NULL REFERENCES financial_products.users(id),
    kind text NOT NULL DEFAULT 'message',
    message text NOT NULL,
    status text NOT NULL,
    cap_usd numeric NOT NULL,
    cost_usd numeric NOT NULL DEFAULT 0,
    sandbox_usd numeric NOT NULL DEFAULT 0,
    token_hash text,
    process_id text,
    activity_offset bigint NOT NULL DEFAULT 0,
    steers jsonb NOT NULL DEFAULT '[]',
    summary text,
    error text,
    commit_sha text,
    build_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    stop_requested_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS workspace_turns_app_idx ON financial_products.workspace_turns (app_id, created_at);
  CREATE INDEX IF NOT EXISTS workspace_turns_developer_idx ON financial_products.workspace_turns (developer_id, created_at);
  -- What the agent did and said in a conversation, and the developer's messages, in order (seq is the cursor).
  CREATE TABLE IF NOT EXISTS financial_products.workspace_activity (
    conversation_id uuid NOT NULL REFERENCES financial_products.workspace_conversations(id),
    seq integer NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    turn_id uuid,
    type text NOT NULL,
    summary text NOT NULL,
    stream text,
    PRIMARY KEY (conversation_id, seq)
  );
  -- What workspaces spent, by whom: turns' model spend, and machine time as it's measured.
  CREATE TABLE IF NOT EXISTS financial_products.workspace_spend (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL REFERENCES financial_products.apps(id),
    developer_id uuid NOT NULL REFERENCES financial_products.users(id),
    turn_id uuid,
    kind text NOT NULL,
    usd numeric NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS workspace_spend_developer_idx ON financial_products.workspace_spend (developer_id, at);
  CREATE INDEX IF NOT EXISTS workspace_spend_app_idx ON financial_products.workspace_spend (app_id, at);
  -- The workspace's own timeline: machines made, paused, resumed, rebuilt, deleted; state saved; ships.
  CREATE TABLE IF NOT EXISTS financial_products.app_workspace_events (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL REFERENCES financial_products.apps(id),
    at timestamptz NOT NULL DEFAULT now(),
    kind text NOT NULL,
    message text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS app_workspace_events_idx ON financial_products.app_workspace_events (app_id, at DESC);
`;

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
const toWorkspace = (r: Row): AppWorkspace => ({
  app_id: r.app_id as string,
  state: r.state as WorkspaceState,
  state_message: (r.state_message as string | null) ?? null,
  sandbox_id: (r.sandbox_id as string | null) ?? null,
  sandbox_started_at: iso(r.sandbox_started_at),
  restored_from: (r.restored_from as AppWorkspace["restored_from"]) ?? null,
  setup_process_id: r.setup_process_id == null ? null : Number(r.setup_process_id),
  repository: (r.repository as string | null) ?? null,
  branch: r.branch as string,
  conversation_id: (r.conversation_id as string | null) ?? null,
  sessions_on_machine: (r.sessions_on_machine as string[] | null) ?? [],
  sandbox_key_id: (r.sandbox_key_id as string | null) ?? null,
  live_preview_url: (r.live_preview_url as string | null) ?? null,
  developer_id: (r.developer_id as string | null) ?? null,
  last_active_at: iso(r.last_active_at),
  paused_at: iso(r.paused_at),
  ship_requested_by: (r.ship_requested_by as string | null) ?? null,
  ship_build_id: (r.ship_build_id as string | null) ?? null,
  sandbox_usd_seen: Number(r.sandbox_usd_seen ?? 0),
  solana: !!r.solana,
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const toTurn = (r: Row): Turn => ({
  id: r.id as string,
  conversation_id: r.conversation_id as string,
  app_id: r.app_id as string,
  developer_id: r.developer_id as string,
  kind: r.kind === "ship" ? "ship" : "message",
  message: r.message as string,
  status: r.status as TurnStatus,
  cap_usd: Number(r.cap_usd),
  cost_usd: Number(r.cost_usd ?? 0),
  sandbox_usd: Number(r.sandbox_usd ?? 0),
  process_id: (r.process_id as string | null) ?? null,
  activity_offset: Number(r.activity_offset ?? 0),
  steers: Array.isArray(r.steers) ? (r.steers as Turn["steers"]) : [],
  summary: (r.summary as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  commit_sha: (r.commit_sha as string | null) ?? null,
  build_id: (r.build_id as string | null) ?? null,
  created_at: iso(r.created_at)!,
  started_at: iso(r.started_at),
  finished_at: iso(r.finished_at),
  stop_requested_at: iso(r.stop_requested_at),
});
const toConversation = (r: Row): Conversation => ({
  id: r.id as string,
  app_id: r.app_id as string,
  developer_id: r.developer_id as string,
  title: (r.title as string | null) ?? null,
  agent_session_id: (r.agent_session_id as string | null) ?? null,
  has_transcript: !!r.has_transcript,
  transcript_bytes: r.transcript_bytes == null ? null : Number(r.transcript_bytes),
  todos: r.todos ?? null,
  turns: Number(r.turns ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const CONVERSATION_COLUMNS = "id, app_id, developer_id, title, agent_session_id, transcript IS NOT NULL AS has_transcript, transcript_bytes, todos, turns, cost_usd, created_at, updated_at";

// The workspace's branch in the app's repository: Mynt's own, where the tree is pushed after every turn.
export const workspaceBranch = (appId: string) => `mynt/workspace-${appId.slice(0, 8)}`;

// Scrubs a Claude Code transcript (JSONL) of secrets, value by value, so every line stays valid JSON and the session
// still resumes: each string is scrubbed as Mynt scrubs everything it shows (boxes.ts redact). Thinking signatures
// are left as they are (they're not secrets, and a changed one wouldn't verify). A line that isn't JSON is scrubbed
// whole if it still parses after, else dropped.
export function scrubTranscript(jsonl: string): string {
  const scrub = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return key === "signature" ? v : redact(v);
    if (Array.isArray(v)) return v.map((x) => scrub(x));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, k)]));
    return v;
  };
  const out: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.stringify(scrub(JSON.parse(line))));
    } catch {
      // not a JSON line: never kept, since it couldn't be scrubbed value by value
    }
  }
  return out.length ? out.join("\n") + "\n" : "";
}

// Activity type the chat shows as the developer's own message.
export const USER_ENTRY = "user";
// Activity type for the workspace's own notes (paused, resumed, rebuilt, shipped), shown in the chat as such.
export const WORKSPACE_ENTRY = "workspace";

export class AppWorkspaces {
  private timer: NodeJS.Timeout | null = null;
  private lastSample = new Map<string, number>();
  private lastCheck = new Map<string, number>();
  private streams = new Map<string, { offset: number; state: StreamState }>();
  // The secrets each live machine was given, while Mynt holds them (to scrub what it reads back).
  private secrets = new Map<string, string[]>();

  private constructor(
    private readonly db: Db,
    private readonly store: Store,
    private readonly builds: BuildService,
    readonly opts: { idlePauseMs: () => number; idleDeleteMs: () => number; now: () => number },
  ) {}

  static async open(db: Db, store: Store, builds: BuildService, opts: Partial<AppWorkspaces["opts"]> = {}) {
    await db.exec(DDL);
    const ws = new AppWorkspaces(db, store, builds, { idlePauseMs: opts.idlePauseMs ?? (() => idlePauseMs()), idleDeleteMs: opts.idleDeleteMs ?? (() => idleDeleteMs()), now: opts.now ?? (() => Date.now()) });
    builds.workspaces = ws;
    return ws;
  }

  get sandboxes(): SandboxHost | null {
    return this.builds.sandboxes;
  }

  get enabled() {
    return this.builds.enabled;
  }

  private nowIso() {
    return new Date(this.opts.now()).toISOString();
  }

  private async one(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows[0] as Row | undefined;
  }

  // ---- persistence ----

  async get(appId: string): Promise<AppWorkspace | null> {
    const r = await this.one("SELECT * FROM financial_products.app_workspaces WHERE app_id = $1", [appId]);
    return r ? toWorkspace(r) : null;
  }

  private async ensure(appId: string): Promise<AppWorkspace> {
    await this.db.query("INSERT INTO financial_products.app_workspaces (app_id, branch) VALUES ($1, $2) ON CONFLICT (app_id) DO NOTHING", [appId, workspaceBranch(appId)]);
    return (await this.get(appId))!;
  }

  private async set(appId: string, fields: Partial<Record<keyof AppWorkspace, unknown>>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    await this.db.query(`UPDATE financial_products.app_workspaces SET ${sets}, updated_at = now() WHERE app_id = $1`, [appId, ...keys.map((k) => (fields as Record<string, unknown>)[k])]);
  }

  private async setTurn(id: string, fields: Partial<Record<keyof Turn | "token_hash", unknown>>) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    await this.db.query(`UPDATE financial_products.workspace_turns SET ${sets} WHERE id = $1`, [
      id,
      ...keys.map((k) => {
        const v = (fields as Record<string, unknown>)[k];
        return k === "steers" ? JSON.stringify(v) : v;
      }),
    ]);
  }

  async turn(id: string) {
    const r = await this.one("SELECT * FROM financial_products.workspace_turns WHERE id = $1", [id]);
    return r ? toTurn(r) : null;
  }

  private async openTurns(appId: string) {
    return ((await this.db.query("SELECT * FROM financial_products.workspace_turns WHERE app_id = $1 AND status = ANY($2) ORDER BY created_at", [appId, TURN_OPEN])).rows as Row[]).map(toTurn);
  }

  async conversation(id: string) {
    const r = await this.one(`SELECT ${CONVERSATION_COLUMNS} FROM financial_products.workspace_conversations WHERE id::text = $1`, [id]);
    return r ? toConversation(r) : null;
  }

  async conversations(appId: string, limit = 50) {
    const rows = (await this.db.query(`SELECT ${CONVERSATION_COLUMNS} FROM financial_products.workspace_conversations WHERE app_id = $1 ORDER BY updated_at DESC LIMIT $2`, [appId, limit])).rows as Row[];
    return rows.map(toConversation);
  }

  async event(appId: string, kind: string, message: string, data: unknown = {}) {
    await this.db.query("INSERT INTO financial_products.app_workspace_events (id, app_id, kind, message, data) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), appId, kind, message, JSON.stringify(data)]);
  }

  async events(appId: string, limit = 20) {
    const rows = (await this.db.query("SELECT at, kind, message, data FROM financial_products.app_workspace_events WHERE app_id = $1 ORDER BY at DESC LIMIT $2", [appId, limit])).rows as Row[];
    return rows.map((r) => ({ at: iso(r.at)!, kind: r.kind as string, message: r.message as string, data: r.data ?? {} }));
  }

  // Entries in a conversation's activity, each the next seq.
  private async addActivity(conversationId: string, turnId: string | null, entries: ActivityEntry[]) {
    if (!entries.length) return;
    await inTransaction(this.db, async (tx) => {
      // One writer per conversation at a time: the row lock orders them.
      await tx.query("SELECT id FROM financial_products.workspace_conversations WHERE id = $1 FOR UPDATE", [conversationId]);
      let top = Number(((await tx.query("SELECT COALESCE(MAX(seq), 0) AS m FROM financial_products.workspace_activity WHERE conversation_id = $1", [conversationId])).rows[0] as Row).m);
      for (const e of entries) {
        await tx.query("INSERT INTO financial_products.workspace_activity (conversation_id, seq, turn_id, type, summary, stream) VALUES ($1, $2, $3, $4, $5, $6)", [
          conversationId,
          ++top,
          turnId,
          e.type,
          e.summary,
          e.stream ?? null,
        ]);
      }
      await tx.query("DELETE FROM financial_products.workspace_activity WHERE conversation_id = $1 AND seq <= $2", [conversationId, top - ACTIVITY_KEEP]);
    });
  }

  // A note in the workspace's current conversation (when there is one), and on its timeline.
  private async note(w: Pick<AppWorkspace, "app_id" | "conversation_id">, kind: string, message: string, data: unknown = {}) {
    await this.event(w.app_id, kind, message, data);
    if (w.conversation_id) await this.addActivity(w.conversation_id, null, [{ type: WORKSPACE_ENTRY, summary: activitySummary(message) }]);
  }

  // The conversation's activity: without `after` the latest `limit`, newest first; with it, what follows, oldest first.
  async activity(conversationId: string, opts: { limit?: number; after?: number; textDeltas?: boolean; reasoning?: boolean } = {}) {
    const n = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)));
    const hidden = [...(opts.textDeltas === true ? [] : ["text_delta"]), ...(opts.reasoning === true ? [] : ["thinking"]), ...(opts.reasoning === true && opts.textDeltas === true ? [] : ["thinking_delta"])];
    const rows = (
      opts.after == null
        ? await this.db.query("SELECT seq, at, turn_id, type, summary, stream FROM financial_products.workspace_activity WHERE conversation_id = $1 AND NOT (type = ANY($3::text[])) ORDER BY seq DESC LIMIT $2", [conversationId, n, hidden])
        : await this.db.query("SELECT seq, at, turn_id, type, summary, stream FROM financial_products.workspace_activity WHERE conversation_id = $1 AND seq > $2 AND NOT (type = ANY($4::text[])) ORDER BY seq LIMIT $3", [conversationId, opts.after, n, hidden])
    ).rows as Row[];
    const activity = rows.map((r) => ({ seq: Number(r.seq), at: iso(r.at)!, type: r.type as string, summary: r.summary as string, ...(r.turn_id ? { turn_id: r.turn_id as string } : {}), ...(r.stream ? { stream: r.stream as string } : {}) }));
    const first = await this.one("SELECT MIN(seq) AS m FROM financial_products.workspace_activity WHERE conversation_id = $1", [conversationId]);
    const top = await this.one("SELECT MAX(seq) AS m FROM financial_products.workspace_activity WHERE conversation_id = $1", [conversationId]);
    return { activity, cursor: activity.reduce((m, a) => Math.max(m, a.seq), opts.after ?? 0), first_seq: first?.m == null ? null : Number(first.m), last_seq: top?.m == null ? 0 : Number(top.m) };
  }

  // ---- spend ----

  // A developer's spend in workspaces this month: what's in the ledger, and each running or queued turn at its cap
  // (as a build reserves its cap), less what of it is already in the ledger.
  async monthSpend(developerId: string) {
    const r = await this.one(
      `SELECT COALESCE((SELECT SUM(usd) FROM financial_products.workspace_spend WHERE developer_id = $1 AND at >= date_trunc('month', now())), 0)
            + COALESCE((SELECT SUM(GREATEST(cap_usd - sandbox_usd, cost_usd)) FROM financial_products.workspace_turns WHERE developer_id = $1 AND status = ANY($2)), 0) AS s`,
      [developerId, TURN_OPEN],
    );
    return Number(r?.s ?? 0);
  }

  async workspaceMonthSpend(workspaceId: string) {
    const r = await this.one(
      `SELECT COALESCE((SELECT SUM(s.usd) FROM financial_products.workspace_spend s JOIN financial_products.apps a ON a.id = s.app_id WHERE a.workspace_id = $1 AND s.at >= date_trunc('month', now())), 0)
            + COALESCE((SELECT SUM(GREATEST(t.cap_usd - t.sandbox_usd, t.cost_usd)) FROM financial_products.workspace_turns t JOIN financial_products.apps a ON a.id = t.app_id WHERE a.workspace_id = $1 AND t.status = ANY($2)), 0) AS s`,
      [workspaceId, TURN_OPEN],
    );
    return Number(r?.s ?? 0);
  }

  private async spend(appId: string, developerId: string, turnId: string | null, kind: "model" | "sandbox", usd: number) {
    if (!(usd > 0)) return;
    await this.db.query("INSERT INTO financial_products.workspace_spend (id, app_id, developer_id, turn_id, kind, usd) VALUES ($1, $2, $3, $4, $5, $6)", [randomUUID(), appId, developerId, turnId, kind, usd]);
  }

  // What the workspace's machine has cost since last read, charged to whoever's message it's warm for (and, while a
  // turn runs, counted against that turn's cap).
  private async sampleMachine(w: AppWorkspace, force = false) {
    if (!w.sandbox_id || !this.sandboxes || !w.developer_id) return;
    if (!force && this.opts.now() - (this.lastSample.get(w.app_id) ?? 0) < SAMPLE_MS) return;
    this.lastSample.set(w.app_id, this.opts.now());
    // Only the time it ran: a paused workspace isn't billed for compute (its storage, a fraction of a cent an hour,
    // isn't metered).
    const total = await this.sandboxes.costDollars(w.sandbox_id, { runningOnly: true });
    const delta = total - w.sandbox_usd_seen;
    if (!(delta > 0)) return;
    const running = (await this.openTurns(w.app_id)).find((t) => t.status === "running");
    await this.db.query("UPDATE financial_products.app_workspaces SET sandbox_usd_seen = $2 WHERE app_id = $1", [w.app_id, total]);
    await this.spend(w.app_id, running?.developer_id ?? w.developer_id, running?.id ?? null, "sandbox", delta);
    if (running) await this.db.query("UPDATE financial_products.workspace_turns SET sandbox_usd = sandbox_usd + $2 WHERE id = $1", [running.id, delta]);
    w.sandbox_usd_seen = total;
  }

  // What's left of the developer's (and the app's workspace's) monthly budgets, the smaller of them.
  private async budgetLeft(developerId: string, appId: string) {
    const config = this.builds.config;
    let left = config.monthlyCapUsd - (await this.builds.monthSpend(developerId));
    const wsCap = config.workspaceMonthlyCapUsd ?? null;
    const team = wsCap ? (await this.store.getApp(appId))?.workspace_id : null;
    if (team && wsCap) left = Math.min(left, wsCap - (await this.builds.workspaceMonthSpend(team)));
    return Math.max(0, left);
  }

  // ---- the proxy ----

  async agentRun(token: string): Promise<AgentRun | null> {
    const r = await this.one("SELECT id, cap_usd, sandbox_usd FROM financial_products.workspace_turns WHERE token_hash = $1 AND status = 'running'", [hashToken(token)]);
    return r ? { key: `turn:${r.id}`, capUsd: Number(r.cap_usd) } : null;
  }

  // ---- what developers do ----

  // The developer's message: the next turn of the conversation (the current one, unless another is named). While a
  // turn runs in the same conversation, it steers it (interrupts it and becomes its next message), as steer_build
  // does; anything else waits its turn. A paused workspace is resumed and a gone one rebuilt first.
  async send(user: User, appId: string, message: string, conversationId?: string | null) {
    if (!this.enabled) throw new Error("Coding agents aren't configured on this deployment");
    const text = message.trim();
    if (!text) throw new Error("Type a message first");
    let w = await this.ensure(appId);
    let conv = conversationId ? await this.conversation(conversationId) : w.conversation_id ? await this.conversation(w.conversation_id) : null;
    if (conversationId && (!conv || conv.app_id !== appId)) throw new Error(`No conversation '${conversationId}' in this app's workspace`);
    const open = await this.openTurns(appId);
    if (conv && open.length && open.some((t) => t.conversation_id !== conv!.id))
      throw new Error("The agent is working in another conversation of this app: stop that turn first, or send it there");
    if (!conv) conv = await this.createConversation(user, appId, text);
    if (conv.id !== w.conversation_id) {
      await this.set(appId, { conversation_id: conv.id });
      w = { ...w, conversation_id: conv.id };
    }
    const running = open.find((t) => t.status === "running" && t.conversation_id === conv!.id);
    await this.addActivity(conv.id, running?.id ?? null, [{ type: USER_ENTRY, summary: activitySummary(text, 4000) }]);
    await this.db.query("UPDATE financial_products.workspace_conversations SET updated_at = now(), title = COALESCE(title, $2) WHERE id = $1", [conv.id, text.slice(0, 120)]);
    if (running && running.developer_id === user.id && running.kind === "message" && !running.stop_requested_at && (await this.steerable(w, running))) {
      const name = await this.toInbox(w.sandbox_id!, { message: text });
      await this.setTurn(running.id, { steers: [...running.steers, { name, text }] });
      await this.set(appId, { last_active_at: this.nowIso() });
      return { conversation_id: conv.id, turn_id: running.id, steered: true, workspace: await this.view(appId) };
    }
    const turn = await this.queueTurn(user, w, conv.id, "message", text);
    await this.wake(w, user.id);
    return { conversation_id: conv.id, turn_id: turn.id, steered: false, workspace: await this.view(appId) };
  }

  // A running turn takes a steer while the agent is mid-turn; once it has answered (and is ending), the message is the
  // next turn instead, so it's never sent to an agent that has stopped reading.
  private async steerable(w: AppWorkspace, t: Turn) {
    if (!w.sandbox_id || !t.process_id || w.state !== "warm") return false;
    try {
      const a = await agentState(this.sandboxes!, w.sandbox_id, t.process_id);
      return a.running && !!a.state && a.state.turns < a.state.sent;
    } catch {
      return false;
    }
  }

  private async createConversation(user: User, appId: string, title: string | null) {
    const id = randomUUID();
    await this.db.query("INSERT INTO financial_products.workspace_conversations (id, app_id, developer_id, title) VALUES ($1, $2, $3, $4)", [id, appId, user.id, title ? title.slice(0, 120) : null]);
    return (await this.conversation(id))!;
  }

  private async queueTurn(user: User, w: AppWorkspace, conversationId: string, kind: Turn["kind"], message: string) {
    const left = await this.budgetLeft(user.id, w.app_id);
    if (left < MIN_BUILD_BUDGET_USD) throw new Error(`This month's build budget is used up (US$${left.toFixed(2)} left); the workspace's turns spend it as builds do`);
    const cap = Math.min(this.builds.config.capUsd, left);
    const id = randomUUID();
    await this.db.query("INSERT INTO financial_products.workspace_turns (id, conversation_id, app_id, developer_id, kind, message, status, cap_usd) VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7)", [
      id,
      conversationId,
      w.app_id,
      user.id,
      kind,
      message,
      cap,
    ]);
    await this.set(w.app_id, { developer_id: user.id, last_active_at: this.nowIso() });
    return (await this.turn(id))!;
  }

  // /clear: a new conversation on the same workspace. The tree and the machine stay; the agent starts with a fresh
  // context.
  async newConversation(user: User, appId: string) {
    const open = await this.openTurns(appId);
    if (open.length) throw new Error("The agent is still working: stop its turn first, then start a new conversation");
    await this.ensure(appId);
    const conv = await this.createConversation(user, appId, null);
    await this.set(appId, { conversation_id: conv.id });
    await this.event(appId, "conversation", "A new conversation started: same workspace and tree, the agent's context fresh", { conversation_id: conv.id });
    return conv;
  }

  // /resume: an earlier conversation becomes the current one; its agent session is restored onto the machine at its
  // next turn, if the machine doesn't have it.
  async resumeConversation(user: User, appId: string, conversationId: string) {
    const conv = await this.conversation(conversationId);
    if (!conv || conv.app_id !== appId) throw new Error(`No conversation '${conversationId}' in this app's workspace`);
    const open = await this.openTurns(appId);
    if (open.some((t) => t.conversation_id !== conv.id)) throw new Error("The agent is working in another conversation: stop its turn first");
    await this.ensure(appId);
    await this.set(appId, { conversation_id: conv.id });
    await this.event(appId, "conversation", "An earlier conversation resumed", { conversation_id: conv.id, by: user.id });
    return conv;
  }

  // Stop: the running turn is interrupted (its work so far is kept and saved), and queued ones are dropped.
  async stopTurn(user: User, appId: string) {
    const w = await this.get(appId);
    const open = await this.openTurns(appId);
    if (!w || !open.length) return { stopped: false, message: "Nothing is running" };
    for (const t of open.filter((t) => t.status === "queued")) {
      await this.setTurn(t.id, { status: "stopped", finished_at: this.nowIso(), error: "Stopped before it started" });
    }
    await this.set(appId, { ship_requested_by: null });
    const running = open.find((t) => t.status === "running");
    if (running && !running.stop_requested_at) {
      await this.setTurn(running.id, { stop_requested_at: this.nowIso() });
      if (w.sandbox_id) await this.toInbox(w.sandbox_id, { stop: true }).catch((e) => console.error(`Workspace ${appId} stop: ${(e as Error).message}`));
      await this.event(appId, "stop", "The developer stopped the agent's turn", { turn_id: running.id, by: user.id });
    }
    return { stopped: true, turn_id: running?.id ?? null };
  }

  // Ship: the agent's ship turn (after any turn under way), then Mynt pushes and verifies the tree as any build.
  async ship(user: User, appId: string) {
    const w = await this.get(appId);
    if (!w?.conversation_id) throw new Error("There's nothing in this app's workspace to ship yet: send the agent a message first");
    if (w.ship_build_id) {
      const b = await this.builds.get(w.ship_build_id);
      if (b && !BUILD_ENDED.includes(b.status)) throw new Error(`The workspace is shipping already (build ${b.id}, ${b.status})`);
    }
    const open = await this.openTurns(appId);
    if (open.some((t) => t.kind === "ship")) return { shipping: true, queued: true };
    const saved = await this.one("SELECT 1 FROM financial_products.app_workspace_trees WHERE app_id = $1", [appId]);
    if (!w.sandbox_id && !saved) throw new Error("There's nothing in this app's workspace to ship yet: send the agent a message first");
    await this.queueTurn(user, w, w.conversation_id, "ship", "Ship");
    await this.event(appId, "ship", open.length ? "Ship requested: after the turn under way, the agent wraps up and Mynt verifies the work" : "Ship requested", { by: user.id });
    await this.addActivity(w.conversation_id, null, [{ type: WORKSPACE_ENTRY, summary: "Shipping: the agent reviews, checks and commits the work, then Mynt verifies it in a clean sandbox. Only that verification decides whether it ships." }]);
    await this.wake(w, user.id);
    return { shipping: true, queued: open.length > 0 };
  }

  // Saves the workspace and pauses its machine now (or deletes it, on a host that can't pause).
  async pauseNow(user: User, appId: string) {
    const w = await this.get(appId);
    if (!w || w.state !== "warm") throw new Error(`The workspace is ${w?.state ?? "not started"}; only a warm one can be paused`);
    if ((await this.openTurns(appId)).length) throw new Error("The agent is working: stop its turn first");
    await this.idleOut(w, "developer");
    return this.view(appId);
  }

  // ---- what developers see ----

  async view(appId: string) {
    const w = await this.get(appId);
    const tree = await this.one("SELECT bytes, head_commit, wip, pushed, saved_at FROM financial_products.app_workspace_trees WHERE app_id = $1", [appId]);
    const open = await this.openTurns(appId);
    const conv = w?.conversation_id ? await this.conversation(w.conversation_id) : null;
    const ship = w?.ship_build_id ? await this.builds.get(w.ship_build_id) : null;
    const state = w?.state ?? "none";
    const pauseMs = this.opts.idlePauseMs();
    const deleteMs = this.opts.idleDeleteMs();
    const lastActive = w?.last_active_at ? Date.parse(w.last_active_at) : null;
    return {
      app_id: appId,
      state,
      label: stateLabel(state, w?.restored_from ?? null, !!tree),
      restored_from: w?.restored_from ?? null,
      state_message: w?.state_message ?? null,
      // The live preview: the workspace's dev server, while there's a machine (a visit wakes a paused one).
      preview_url: state === "warm" || state === "paused" || state === "resuming" ? (w?.live_preview_url ?? null) : null,
      branch: w?.branch ?? workspaceBranch(appId),
      repository: w?.repository ?? null,
      conversation: conv ? { id: conv.id, title: conv.title, turns: conv.turns, resumable: !!conv.agent_session_id, cost_usd: conv.cost_usd, updated_at: conv.updated_at } : null,
      turn: open[0] ? turnView(open.find((t) => t.status === "running") ?? open[0]) : null,
      queued: open.filter((t) => t.status === "queued").length,
      ship: ship ? { build_id: ship.id, status: ship.status, phase_message: ship.phase_message, error: ship.error } : null,
      saved: tree ? { at: iso(tree.saved_at), head_commit: tree.head_commit ?? null, uncommitted_work: !!tree.wip, bytes: tree.bytes == null ? null : Number(tree.bytes), pushed: !!tree.pushed } : null,
      last_active_at: w?.last_active_at ?? null,
      paused_at: w?.paused_at ?? null,
      idle: {
        pause_after_minutes: Math.round(pauseMs / 60_000),
        delete_after_hours: Math.round(deleteMs / 3600_000),
        pauses_at: state === "warm" && lastActive && !open.length ? new Date(lastActive + pauseMs).toISOString() : null,
        deletes_at: state === "paused" && w?.paused_at ? new Date(Date.parse(w.paused_at) + deleteMs).toISOString() : null,
        host_can_pause: !!this.sandboxes?.pause && !!this.sandboxes?.resume,
      },
      usd_per_hour: Number(operationalSetting("FREESTYLE_USD_PER_HOUR") ?? 0.2),
      month_spend_usd: Math.round(Number((await this.one("SELECT COALESCE(SUM(usd), 0) AS s FROM financial_products.workspace_spend WHERE app_id = $1 AND at >= date_trunc('month', now())", [appId]))?.s ?? 0) * 100) / 100,
    };
  }

  // ---- the machine ----

  // Brings the workspace's machine up for the next turn: resumes a paused one, makes one (from the saved state) when
  // there is none. A warm one is checked on the next tick.
  private async wake(w: AppWorkspace, developerId: string) {
    if (w.state === "paused" && w.sandbox_id && this.sandboxes?.resume) {
      await this.set(w.app_id, { state: "resuming", state_message: "Resuming the paused workspace" });
      try {
        await this.sandboxes.resume(w.sandbox_id);
        await this.note(w, "resume", "Resuming the paused workspace: its tree, dependencies, dev server and the agent's session are as they were");
      } catch (e) {
        if (!sandboxGone(e)) {
          // Already running (a visit to the preview woke it), or a passing error: the tick looks at it again.
          console.error(`Workspace ${w.app_id} resume: ${(e as Error).message}`);
          return;
        }
        await this.lost(w, "The paused workspace's machine is gone");
      }
      return;
    }
    if (w.state === "none" || w.state === "saved" || w.state === "error") await this.makeMachine((await this.get(w.app_id))!, developerId);
  }

  // A new machine for the workspace, to restore the saved state onto (or start fresh when there's none).
  private async makeMachine(w: AppWorkspace, developerId: string) {
    const sandboxes = this.sandboxes!;
    const developer = await this.store.getUser(developerId);
    if (!developer) throw new Error("Unknown developer");
    const saved = !!(await this.one("SELECT 1 FROM financial_products.app_workspace_trees WHERE app_id = $1", [w.app_id]));
    const env: Record<string, string> = { MYNT_APP_ID: w.app_id };
    if (this.builds.config.publicUrl) env.MYNT_API_BASE = `${this.builds.config.publicUrl}/v1`;
    // A sandbox key for the app, so the agent and the dev server work against Mynt's sandbox (simulated hand-offs).
    const { key, secret } = await this.store.createApiKey(developerId, { app_id: w.app_id, environment: "sandbox", label: `workspace ${w.app_id.slice(0, 8)}`, allowed_origins: [] });
    env.MYNT_SANDBOX_KEY = secret;
    if (w.sandbox_key_id) await this.store.revokeApiKey(w.sandbox_key_id).catch(() => undefined);
    const solana = w.solana || (!!this.builds.solana && (await this.builds.solana.programsForApp(w.app_id)).length > 0);
    const s = await sandboxes.createSandbox({
      name: `mynt-ws-${w.app_id}-${Date.now().toString(36)}`,
      type: this.builds.config.sandboxType,
      labels: { mynt_app: w.app_id, mynt_role: "workspace" },
      env,
      maxRunSeconds: MAX_RUN_SECONDS,
      idleDeleteSeconds: Math.round(this.opts.idleDeleteMs() / 1000) + 3600,
    });
    this.secrets.set(s.id, [secret]);
    await this.set(w.app_id, {
      state: "provisioning",
      state_message: saved ? "Rebuilding the workspace from its saved state" : "Starting the workspace",
      sandbox_id: s.id,
      sandbox_started_at: this.nowIso(),
      restored_from: saved ? "saved_state" : "new",
      sessions_on_machine: [],
      sandbox_key_id: key.id,
      live_preview_url: null,
      sandbox_usd_seen: 0,
      paused_at: null,
      setup_process_id: null,
      developer_id: developerId,
      solana,
    });
    this.lastSample.delete(w.app_id);
    await this.note(w, "machine", saved ? "Rebuilding the workspace from its saved state: the tree as it was, dependencies installed again, the agent resuming the conversation" : "Starting the app's workspace", { sandbox_id: s.id });
  }

  // The machine is gone (deleted, expired, evicted): the workspace is its saved state until the next message
  // rebuilds it. A turn that was running is lost from its last save; queued ones carry on on a new machine.
  private async lost(w: AppWorkspace, why: string) {
    for (const t of await this.openTurns(w.app_id))
      if (t.status === "running") {
        await this.setTurn(t.id, { status: "failed", finished_at: this.nowIso(), error: `${why} while the agent was working; its work since the last save is lost`, token_hash: null });
        await this.spend(w.app_id, t.developer_id, t.id, "model", t.cost_usd);
      }
    if (w.sandbox_key_id) await this.store.revokeApiKey(w.sandbox_key_id).catch(() => undefined);
    if (w.sandbox_id) this.secrets.delete(w.sandbox_id);
    await this.set(w.app_id, { state: "saved", state_message: `${why}; the next message rebuilds it from the saved state`, sandbox_id: null, sessions_on_machine: [], live_preview_url: null, sandbox_key_id: null, paused_at: null });
    await this.note(w, "lost", `${why}: Mynt rebuilds it from the saved state on the next message`);
    const queued = (await this.openTurns(w.app_id)).find((t) => t.status === "queued");
    if (queued) await this.makeMachine((await this.get(w.app_id))!, queued.developer_id);
  }

  // Sets the machine up once it's up: git (the push token through a credential helper reading a file only the
  // machine's user can read, never in a URL), the tree from the saved state (else the app's repository, else empty),
  // and the dependencies installed in the background.
  private async setUp(w: AppWorkspace) {
    const sandboxes = this.sandboxes!;
    const sid = w.sandbox_id!;
    const developer = await this.store.getUser(w.developer_id!);
    const access = developer ? await this.builds.repoAccessFor(developer, w.app_id).catch((e) => {
      console.error(`Workspace ${w.app_id} repository: ${(e as Error).message}`);
      return null;
    }) : null;
    if (access) await this.writeToken(sid, access.token);
    const tree = await this.one("SELECT bundle, head_commit FROM financial_products.app_workspace_trees WHERE app_id = $1 AND bundle IS NOT NULL", [w.app_id]);
    if (tree?.bundle) {
      const bytes = Buffer.from(tree.bundle as Uint8Array);
      await sandboxes.writeFile(sid, `${STATE_DIR}/state.bundle.b64`, bytes.toString("base64"));
    }
    const repo = access?.repository ?? w.repository;
    const helper = `!f() { echo username=x-access-token; echo "password=$(cat ${TOKEN_FILE} 2>/dev/null)"; }; f`;
    const remote = repo ? `https://github.com/${repo}.git` : "";
    const br = shellQuote(w.branch);
    const r = await sandboxes.exec(
      sid,
      [
        "set -e",
        `git config --global credential.helper ${shellQuote(helper)}`,
        `git config --global user.name "Mynt"; git config --global user.email "builds@mynt.invalid"; git config --global init.defaultBranch main`,
        `mkdir -p ${STATE_DIR} ~/workspace`,
        `if [ -d ${APP_DIR}/.git ]; then echo already; exit 0; fi`,
        `if [ -f ${STATE_DIR}/state.bundle.b64 ]; then`,
        `  base64 -d ${STATE_DIR}/state.bundle.b64 > ${STATE_DIR}/state.bundle; rm -f ${STATE_DIR}/state.bundle.b64`,
        `  git init -q ${APP_DIR}; cd ${APP_DIR}; git fetch -q ${STATE_DIR}/state.bundle '+refs/*:refs/*'`,
        `  git checkout -q -f ${br} 2>/dev/null || git checkout -q -f -b ${br}`,
        `  if git rev-parse -q --verify refs/mynt/wip >/dev/null; then git stash apply -q refs/mynt/wip >/dev/null 2>&1 && echo wip-restored || echo wip-conflict; fi`,
        `  ${remote ? `git remote add origin ${shellQuote(remote)} 2>/dev/null || git remote set-url origin ${shellQuote(remote)}` : "true"}`,
        `  echo from-saved`,
        remote ? `elif git clone -q ${shellQuote(remote)} ${APP_DIR}; then cd ${APP_DIR}; git checkout -q ${br} 2>/dev/null || git checkout -q -b ${br}; echo from-repository` : "",
        `else`,
        `  git init -q ${APP_DIR}; cd ${APP_DIR}; git checkout -q -b ${br}; echo from-nothing`,
        `fi`,
        `cd ${APP_DIR}; git rev-parse -q --verify HEAD >/dev/null || git commit -q --allow-empty -m "Mynt workspace"`,
      ]
        .filter(Boolean)
        .join("\n"),
      { timeoutSeconds: 300 },
    );
    if (r.exitCode !== 0) throw new Error(`Couldn't set the workspace's tree up: ${redact(r.stderr).slice(-300)}`);
    const how = r.stdout.includes("from-saved") ? "saved" : r.stdout.includes("from-repository") ? "repository" : r.stdout.includes("already") ? "already" : "empty";
    if (r.stdout.includes("wip-conflict")) await this.note(w, "restore", "The uncommitted work saved with the tree didn't apply cleanly: it is kept as refs/mynt/wip in the tree");
    // Dependencies, in the background: the dev server waits for them (scripts/dev_preview.sh), the agent can start.
    const install = await sandboxes.exec(
      sid,
      `cd ${APP_DIR} && if [ -f package.json ]; then (npm ci --no-audit --no-fund || npm install --no-audit --no-fund) && for p in packages/*/; do [ -f "$p/package.json" ] && npm run build --if-present --prefix "$p"; done; fi > ${STATE_DIR}/install.log 2>&1`,
      { detached: true },
    );
    await this.set(w.app_id, { state: "warm", state_message: null, repository: repo ?? null, setup_process_id: install.processId ?? null, last_active_at: this.nowIso() });
    const words = { saved: "The tree is as it was saved", repository: `The tree is checked out from ${repo} (${w.branch})`, empty: "The workspace starts empty", already: "The tree is on the machine" }[how];
    await this.note(w, "ready", `The workspace is up. ${words}; dependencies are installing in the background`, { tree: how });
  }

  private async writeToken(sid: string, token: string) {
    await this.sandboxes!.writeFile(sid, TOKEN_FILE, token);
    await this.sandboxes!.exec(sid, `chmod 600 ${TOKEN_FILE}`, { timeoutSeconds: 30 });
    this.secrets.set(sid, [...(this.secrets.get(sid) ?? []), token]);
  }

  // ---- saving the state, outside the machine ----

  // Reads a file out of the machine, in chunks (base64, so the bytes stay exact). Null when it isn't there.
  private async readBinary(sid: string, path: string, max: number): Promise<Buffer | null> {
    const size = await this.sandboxes!.exec(sid, `stat -c %s ${shellQuote(path)} 2>/dev/null || echo none`, { timeoutSeconds: 30 });
    const n = Number(size.stdout.trim());
    if (!Number.isFinite(n) || size.stdout.trim() === "none") return null;
    if (n > max) throw Object.assign(new Error(`${path} is ${n} bytes, over the ${max} Mynt keeps`), { tooLarge: true });
    const parts: Buffer[] = [];
    for (let at = 0; at < n; at += READ_CHUNK) {
      const r = await this.sandboxes!.exec(sid, `tail -c +${at + 1} ${shellQuote(path)} | head -c ${READ_CHUNK} | base64 -w0`, { timeoutSeconds: 120 });
      if (r.exitCode !== 0) throw new Error(`Couldn't read ${path}`);
      parts.push(Buffer.from(r.stdout.trim(), "base64"));
    }
    const out = Buffer.concat(parts);
    if (out.length !== n) throw new Error(`Read ${out.length} of ${n} bytes of ${path}`);
    return out;
  }

  // The tree: uncommitted work as a WIP commit (refs/mynt/wip, the index left as HEAD), every ref bundled and kept in
  // Mynt, HEAD pushed to the workspace's branch. Refused (the last save stands) when a file in the tree holds a key
  // Mynt gave the machine.
  async saveTree(w: AppWorkspace, why: string) {
    const sandboxes = this.sandboxes!;
    const sid = w.sandbox_id!;
    const r = await sandboxes.exec(
      sid,
      [
        "set -e",
        `cd ${APP_DIR}`,
        `mkdir -p ${STATE_DIR}`,
        // The keys the machine holds, as patterns: a tree with one in it isn't kept.
        `( printf '%s\\n' "\${MYNT_SANDBOX_KEY:-}"; cat ${TOKEN_FILE} 2>/dev/null; echo ) | grep -v '^$' > ${STATE_DIR}/.keys || true`,
        `if [ -s ${STATE_DIR}/.keys ] && grep -rIlF -f ${STATE_DIR}/.keys --exclude-dir=node_modules --exclude-dir=.git . > ${STATE_DIR}/.found 2>/dev/null; then rm -f ${STATE_DIR}/.keys; echo "secret-in: $(head -3 ${STATE_DIR}/.found | tr '\\n' ' ')"; exit 4; fi`,
        `rm -f ${STATE_DIR}/.keys ${STATE_DIR}/.found`,
        `git add -A -- . ':(exclude,glob)**/node_modules/**' >/dev/null 2>&1 || true`,
        `w=$(git stash create "Mynt: work in progress" 2>/dev/null || true); git reset -q`,
        `if [ -n "$w" ]; then git update-ref refs/mynt/wip "$w"; echo wip=1; else git update-ref -d refs/mynt/wip 2>/dev/null || true; echo wip=0; fi`,
        `git bundle create -q ${STATE_DIR}/state.bundle --all`,
        `echo "head=$(git rev-parse HEAD)"`,
        `sha256sum ${STATE_DIR}/state.bundle`,
      ].join("\n"),
      { timeoutSeconds: 300 },
    );
    if (r.exitCode === 4) {
      await this.note(w, "save", `The tree wasn't saved: a file in it holds a key Mynt gave the workspace (${r.stdout.replace(/^.*secret-in: /s, "").trim().slice(0, 200)}). Remove it; the last save stands`);
      return false;
    }
    if (r.exitCode !== 0) throw new Error(`Couldn't save the workspace's tree: ${redact(r.stderr).slice(-300)}`);
    const head = /head=([0-9a-f]{40})/.exec(r.stdout)?.[1] ?? null;
    const wip = /wip=1/.test(r.stdout);
    const sha = /^([0-9a-f]{64})\s/m.exec(r.stdout)?.[1] ?? null;
    let bundle: Buffer | null = null;
    try {
      bundle = await this.readBinary(sid, `${STATE_DIR}/state.bundle`, MAX_BUNDLE_BYTES);
    } catch (e) {
      if (!(e as { tooLarge?: boolean }).tooLarge) throw e;
      await this.note(w, "save", `The tree is over ${MAX_BUNDLE_BYTES / 1024 / 1024} MB, so Mynt keeps it only on its pushed branch (${w.branch})`);
    }
    if (bundle && sha && createHash("sha256").update(bundle).digest("hex") !== sha) throw new Error("The saved tree changed while Mynt read it");
    const pushed = await this.pushBranch(w).catch((e) => {
      console.error(`Workspace ${w.app_id} push: ${(e as Error).message}`);
      return false;
    });
    await this.db.query(
      `INSERT INTO financial_products.app_workspace_trees (app_id, bundle, bundle_sha256, bytes, head_commit, wip, pushed, saved_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (app_id) DO UPDATE SET bundle = COALESCE(EXCLUDED.bundle, app_workspace_trees.bundle), bundle_sha256 = COALESCE(EXCLUDED.bundle_sha256, app_workspace_trees.bundle_sha256),
         bytes = COALESCE(EXCLUDED.bytes, app_workspace_trees.bytes), head_commit = EXCLUDED.head_commit, wip = EXCLUDED.wip, pushed = EXCLUDED.pushed, saved_at = now()`,
      [w.app_id, bundle, bundle ? sha : null, bundle?.length ?? null, head, wip, pushed],
    );
    await this.event(w.app_id, "save", `Saved the workspace's tree (${why})`, { head_commit: head, uncommitted_work: wip, bytes: bundle?.length ?? null, pushed });
    return true;
  }

  // HEAD to the workspace's own branch in the app's repository (Mynt's branch: it follows the tree, rewritten if the
  // agent rewrote its history). Never the default branch.
  private async pushBranch(w: AppWorkspace) {
    if (!w.repository || !w.developer_id) return false;
    const developer = await this.store.getUser(w.developer_id);
    const access = developer ? await this.builds.repoAccessFor(developer, w.app_id) : null;
    if (!access) return false;
    await this.writeToken(w.sandbox_id!, access.token);
    const r = await this.sandboxes!.exec(w.sandbox_id!, `cd ${APP_DIR} && git push -q origin ${shellQuote(`+HEAD:refs/heads/${w.branch}`)}`, { timeoutSeconds: 120 });
    if (r.exitCode !== 0) throw new Error(`push failed: ${redact(r.stderr).slice(-200)}`);
    return true;
  }

  // The conversation's agent session: its transcript (scrubbed, gzipped) and todo lists, read from the machine.
  async saveSession(w: AppWorkspace, conversationId: string, sessionId: string) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) return false;
    const sid = w.sandbox_id!;
    const prep = await this.sandboxes!.exec(
      sid,
      `f=$(ls -1 ~/.claude/projects/*/${sessionId}.jsonl 2>/dev/null | head -1); [ -n "$f" ] || exit 3; mkdir -p ${STATE_DIR}; cp "$f" ${STATE_DIR}/session.jsonl; for t in ~/.claude/todos/${sessionId}*.json; do [ -f "$t" ] && printf '%s\\t%s\\n' "$(basename "$t")" "$(base64 -w0 "$t")"; done; true`,
      { timeoutSeconds: 60 },
    );
    if (prep.exitCode === 3) return false;
    if (prep.exitCode !== 0) throw new Error("Couldn't find the agent's session");
    const raw = await this.readBinary(sid, `${STATE_DIR}/session.jsonl`, MAX_TRANSCRIPT_BYTES * 8);
    if (!raw) return false;
    const scrubbed = scrubTranscript(raw.toString("utf8"));
    const { gzipSync } = await import("node:zlib");
    const gz = gzipSync(Buffer.from(scrubbed));
    if (gz.length > MAX_TRANSCRIPT_BYTES) {
      await this.note(w, "save", "The agent's session is too long for Mynt to keep; on a new machine it starts this conversation afresh (the tree is kept)");
      return false;
    }
    const todos: Record<string, unknown> = {};
    for (const line of prep.stdout.split("\n")) {
      const [name, b64] = line.split("\t");
      if (!name || !b64 || !/^[A-Za-z0-9_.-]+\.json$/.test(name)) continue;
      try {
        todos[name] = JSON.parse(redact(Buffer.from(b64, "base64").toString("utf8")));
      } catch {
        // not JSON: not kept
      }
    }
    await this.db.query(
      "UPDATE financial_products.workspace_conversations SET agent_session_id = $2, transcript = $3, transcript_sha256 = $4, transcript_bytes = $5, todos = $6, saved_at = now(), updated_at = now() WHERE id = $1",
      [conversationId, sessionId, gz, createHash("sha256").update(gz).digest("hex"), scrubbed.length, JSON.stringify(todos)],
    );
    return true;
  }

  // ---- turns ----

  private async launchTurn(w: AppWorkspace, t: Turn) {
    const conv = (await this.conversation(t.conversation_id))!;
    const developer = await this.store.getUser(t.developer_id);
    if (!developer) throw new Error("Unknown developer");
    const sid = w.sandbox_id!;
    const access = w.repository ? await this.builds.repoAccessFor(developer, w.app_id).catch(() => null) : null;
    if (access) await this.writeToken(sid, access.token);
    const jobFiles = await this.builds.workspaceJobFiles(developer, w.app_id, { conversation_id: conv.id, repository: w.repository, branch: w.branch, solana: w.solana });
    jobFiles["job/turn.json"] = JSON.stringify({ conversation_id: conv.id, turn_id: t.id, kind: t.kind, number: conv.turns + 1 }, null, 2);
    // The conversation's session: on the machine already, or restored from what Mynt kept.
    let resume = conv.agent_session_id;
    let restore: { session: string; todos?: Record<string, string> } | null = null;
    if (resume && !w.sessions_on_machine.includes(conv.id)) {
      const row = await this.one("SELECT transcript, todos FROM financial_products.workspace_conversations WHERE id = $1", [conv.id]);
      if (row?.transcript) {
        restore = {
          session: gunzipSync(Buffer.from(row.transcript as Uint8Array)).toString("utf8"),
          todos: Object.fromEntries(Object.entries((row.todos as Record<string, unknown> | null) ?? {}).map(([k, v]) => [k, JSON.stringify(v)])),
        };
        await this.addActivity(conv.id, t.id, [{ type: WORKSPACE_ENTRY, summary: "The agent's session for this conversation is restored onto the workspace: it carries on with its context" }]);
      } else {
        resume = null;
        await this.addActivity(conv.id, t.id, [{ type: WORKSPACE_ENTRY, summary: "Mynt has no saved session for this conversation, so the agent starts it afresh (the tree is as it was)" }]);
      }
    }
    const prompt = t.kind === "ship" ? SHIP_PROMPT : resume ? t.message : FIRST_TURN_PREFIX + t.message;
    const token = `mynt_agent_${randomBytes(24).toString("base64url")}`;
    await this.setTurn(t.id, { token_hash: hashToken(token), status: "running", started_at: this.nowIso() });
    const processId = await launchAgent(this.sandboxes!, this.builds.config, sid, {
      prompt,
      budgetUsd: t.cap_usd,
      token,
      workspace: "coding-build",
      jobFiles,
      turn: { resume, restore },
    });
    this.secrets.set(sid, [...(this.secrets.get(sid) ?? []), token]);
    await this.setTurn(t.id, { process_id: processId, activity_offset: 0 });
    this.streams.delete(t.id);
    const on = Array.from(new Set([...w.sessions_on_machine, conv.id]));
    await this.set(w.app_id, { sessions_on_machine: on, last_active_at: this.nowIso(), developer_id: t.developer_id });
  }

  private async toInbox(sid: string, item: unknown) {
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}.json`;
    const tmp = `${AGENT_DIR}/inbox/.${name}`;
    await this.sandboxes!.writeFile(sid, tmp, JSON.stringify(item));
    const r = await this.sandboxes!.exec(sid, `mv -f ${shellQuote(tmp)} ${shellQuote(`${AGENT_DIR}/inbox/${name}`)}`, { timeoutSeconds: 30 });
    if (r.exitCode !== 0) throw new Error("Couldn't deliver the message to the agent");
    return name;
  }

  // Reads what the agent wrote since last time into the conversation's activity (as builds.ts does for a build).
  private async collect(w: AppWorkspace, t: Turn, maxChunks = 8) {
    let offset = t.activity_offset;
    for (let i = 0; i < maxChunks; i++) {
      const from = Math.max(0, offset - 1);
      const want = READ_CHUNK / 2 + (offset > 0 ? 1 : 0);
      const r = await this.sandboxes!.exec(w.sandbox_id!, `f=${AGENT_DIR}/agent.jsonl; if [ -f "$f" ]; then tail -c +${from + 1} "$f" | head -c ${want} | base64 -w0; fi`, { timeoutSeconds: 60 });
      if (r.exitCode !== 0) return;
      const buf = Buffer.from(r.stdout.trim(), "base64");
      const { consumed, lines } = activityLines(buf, offset > 0, READ_CHUNK / 2);
      if (consumed === 0) return;
      const known = this.streams.get(t.id);
      const state = known && known.offset === offset ? known.state.clone() : new StreamState();
      const entries: ActivityEntry[] = [];
      for (const line of lines) {
        try {
          entries.push(...state.entries(JSON.parse(line) as Record<string, unknown>));
        } catch {
          // not JSON
        }
      }
      entries.push(...state.flush());
      const moved = await this.one("UPDATE financial_products.workspace_turns SET activity_offset = $3 WHERE id = $1 AND activity_offset = $2 RETURNING id", [t.id, offset, offset + consumed]);
      if (!moved) return;
      await this.addActivity(t.conversation_id, t.id, entries);
      offset += consumed;
      t.activity_offset = offset;
      this.streams.set(t.id, { offset, state });
      if (buf.length < want) return;
    }
  }

  // Someone is following the conversation: its running turn's log is read now (at most once a second).
  private lastFresh = new Map<string, number>();
  async freshen(conversationId: string) {
    const r = await this.one("SELECT t.*, w.sandbox_id AS w_sandbox FROM financial_products.workspace_turns t JOIN financial_products.app_workspaces w ON w.app_id = t.app_id WHERE t.conversation_id = $1 AND t.status = 'running' AND w.state = 'warm'", [conversationId]);
    if (!r || this.opts.now() - (this.lastFresh.get(conversationId) ?? 0) < 1000) return;
    this.lastFresh.set(conversationId, this.opts.now());
    const w = await this.get(r.app_id as string);
    if (w) await this.collect(w, toTurn(r), 1).catch(() => undefined);
  }

  // A running turn: its spend against its cap, its activity, a stop that didn't take; and once the agent is done,
  // everything saved, then the next turn (or the ship).
  private async followTurn(w: AppWorkspace, t: Turn) {
    const sandboxes = this.sandboxes!;
    const sid = w.sandbox_id!;
    const agent = await agentState(sandboxes, sid, t.process_id!);
    const model = Math.max(agent.cost, this.builds.meter ? await this.builds.meter.spent(`turn:${t.id}`) : 0);
    if (model !== t.cost_usd) await this.setTurn(t.id, { cost_usd: model });
    await this.collect(w, t).catch((e) => console.error(`Workspace ${w.app_id} activity: ${(e as Error).message}`));
    const over = model + t.sandbox_usd > t.cap_usd;
    const stopFor = t.stop_requested_at ? this.opts.now() - Date.parse(t.stop_requested_at) : 0;
    if (agent.running && (over || stopFor > STOP_GRACE_MS)) {
      if (over && !t.stop_requested_at) await this.setTurn(t.id, { stop_requested_at: this.nowIso() });
      await sandboxes.exec(sid, `pkill -TERM -f '${AGENT_DIR}/[r]unner.mjs'; pkill -TERM -f '[.]mynt-claude/node_modules'; sleep 2; pkill -KILL -f '${AGENT_DIR}/[r]unner.mjs'; pkill -KILL -f '[.]mynt-claude/node_modules'; true`, { timeoutSeconds: 60 }).catch(() => undefined);
      if (over) await this.addActivity(t.conversation_id, t.id, [{ type: WORKSPACE_ENTRY, summary: `Stopped at US$${(model + t.sandbox_usd).toFixed(2)}: over this turn's US$${t.cap_usd.toFixed(2)} cap` }]);
    } else if (agent.running) return;
    // Done: the rest of its log, then what it leaves.
    await this.collect(w, (await this.turn(t.id))!, 64).catch(() => undefined);
    this.streams.delete(t.id);
    const state = agent.state;
    const status: TurnStatus = over ? "over_budget" : t.stop_requested_at ? "stopped" : agent.ok ? "done" : "failed";
    const error = status === "failed" ? `The agent ${state?.error ?? state?.last_subtype ?? `exited with code ${state?.exit_code ?? "unknown"}`}` : null;
    // Steers the agent never read (it was ending its turn as they arrived) become the next turn.
    const delivered = new Set(state?.delivered ?? []);
    const undelivered = t.steers.filter((s) => !delivered.has(s.name)).map((s) => s.text);
    await this.setTurn(t.id, { status, error, summary: state?.summary ?? null, finished_at: this.nowIso(), token_hash: null, cost_usd: model });
    await this.spend(w.app_id, t.developer_id, t.id, "model", model);
    await this.db.query("UPDATE financial_products.workspace_conversations SET turns = turns + 1, cost_usd = cost_usd + $2, updated_at = now() WHERE id = $1", [t.conversation_id, model + t.sandbox_usd]);
    await this.set(w.app_id, { last_active_at: this.nowIso() });
    // Saved before anything else happens: the session, then the tree.
    if (state?.session_id) await this.saveSession(w, t.conversation_id, state.session_id).catch((e) => console.error(`Workspace ${w.app_id} session: ${(e as Error).message}`));
    const saved = await this.saveTree(w, "after a turn").catch(async (e) => {
      await this.note(w, "save", `The tree couldn't be saved after this turn: ${failureMessage(e)}`);
      return false;
    });
    if (status === "failed" && error) await this.addActivity(t.conversation_id, t.id, [{ type: WORKSPACE_ENTRY, summary: activitySummary(error) }]);
    if (status === "stopped" && !over) await this.addActivity(t.conversation_id, t.id, [{ type: WORKSPACE_ENTRY, summary: "Stopped. The work so far is kept in the workspace; send a message to carry on." }]);
    const developer = await this.store.getUser(t.developer_id);
    for (const text of undelivered) if (developer) await this.queueTurn(developer, w, t.conversation_id, "message", text).catch(() => undefined);
    if (t.kind === "ship") {
      if (status === "done" && saved !== null) await this.shipBuild((await this.get(w.app_id))!, t);
      else await this.addActivity(t.conversation_id, t.id, [{ type: WORKSPACE_ENTRY, summary: "The ship turn didn't finish, so nothing was sent to verification. Press Ship again when ready." }]);
    }
  }

  // The ship turn is done: Mynt commits what's left, pushes it to a build branch and verifies it in a clean sandbox.
  private async shipBuild(w: AppWorkspace, t: Turn) {
    const developer = (await this.store.getUser(t.developer_id))!;
    const sid = w.sandbox_id!;
    const commit = await this.sandboxes!.exec(
      sid,
      `cd ${APP_DIR} && git add -A -- . ':(exclude,glob)**/node_modules/**' && (git diff --cached --quiet || git commit -q -m "Mynt: the workspace's work as shipped") && git rev-parse HEAD`,
      { timeoutSeconds: 120 },
    );
    if (commit.exitCode !== 0) {
      await this.addActivity(t.conversation_id, t.id, [{ type: WORKSPACE_ENTRY, summary: `Couldn't commit the work to ship it: ${activitySummary(commit.stderr, 300)}` }]);
      return;
    }
    const conv = (await this.conversation(t.conversation_id))!;
    const build: Build = await this.builds.shipFromWorkspace(developer, {
      app_id: w.app_id,
      conversation_id: t.conversation_id,
      sandbox_id: sid,
      goal: conv.title ?? "Ship the app workspace's work",
      repository: w.repository,
      solana: w.solana,
      push: async (branch) => {
        const access = await this.builds.repoAccessFor(developer, w.app_id);
        if (access) await this.writeToken(sid, access.token);
        const r = await this.sandboxes!.exec(sid, `cd ${APP_DIR} && git push -q origin ${shellQuote(`HEAD:refs/heads/${branch}`)}`, { timeoutSeconds: 180 });
        if (r.exitCode !== 0) throw new Error(`Couldn't push the work to ${branch}: ${redact(r.stderr).slice(-200)}`);
      },
    });
    await this.setTurn(t.id, { build_id: build.id, commit_sha: commit.stdout.trim().split("\n").at(-1) ?? null });
    await this.set(w.app_id, { ship_build_id: build.id, live_preview_url: null });
    await this.addActivity(t.conversation_id, t.id, [{ type: "ship", summary: `${build.id} ${build.status}` }]);
    await this.event(w.app_id, "ship", `Build ${build.id} is ${build.status}`, { build_id: build.id });
  }

  // The live preview: the workspace's dev servers (scripts/dev_preview.sh), served at a private link once per machine.
  private async ensurePreview(w: AppWorkspace) {
    try {
      const r = await this.sandboxes!.exec(w.sandbox_id!, `bash ${DEV_PREVIEW} ${APP_DIR}`, { timeoutSeconds: 45 });
      const said = r.stdout.trim().split("\n").at(-1);
      if (r.exitCode !== 0 || (said !== "started" && said !== "running") || w.live_preview_url) return;
      const { url } = await this.sandboxes!.host(w.sandbox_id!, WORKSPACE_PREVIEW_PORT);
      await this.set(w.app_id, { live_preview_url: url });
    } catch (e) {
      console.error(`Workspace ${w.app_id} preview: ${(e as Error).message}`);
    }
  }

  // Idle: the state is saved, then the machine paused (memory and disk kept, compute billing stopped), or deleted
  // on a host that can't pause.
  private async idleOut(w: AppWorkspace, why: "idle" | "developer" | "budget") {
    await this.sampleMachine(w, true).catch(() => undefined);
    const saved = await this.saveTree(w, why === "idle" ? "before pausing" : "paused").catch(async (e) => {
      await this.event(w.app_id, "save", `The tree couldn't be saved before pausing: ${failureMessage(e)}`);
      return false;
    });
    const words = { idle: `Nothing happened for ${Math.round(this.opts.idlePauseMs() / 60_000)} minutes`, developer: "The developer paused it", budget: "This month's build budget is used up" }[why];
    if (this.sandboxes!.pause) {
      await this.sandboxes!.pause(w.sandbox_id!);
      await this.set(w.app_id, { state: "paused", state_message: null, paused_at: this.nowIso() });
      await this.note(w, "pause", `${words}: the workspace is saved and paused. The next message resumes it in seconds`);
      return;
    }
    // A host that can't pause: the machine goes, but only once the state is safe.
    if (!saved) {
      await this.set(w.app_id, { last_active_at: this.nowIso() });
      return;
    }
    await this.deleteMachine(w, `${words}: the workspace is saved and its machine deleted (this host can't pause one); the next message rebuilds it`);
  }

  private async deleteMachine(w: AppWorkspace, message: string) {
    await this.sampleMachine(w, true).catch(() => undefined);
    await this.sandboxes!.stop(w.sandbox_id!).catch((e) => {
      if (!sandboxGone(e)) throw e;
    });
    if (w.sandbox_key_id) await this.store.revokeApiKey(w.sandbox_key_id).catch(() => undefined);
    this.secrets.delete(w.sandbox_id!);
    await this.set(w.app_id, { state: "saved", state_message: null, sandbox_id: null, sessions_on_machine: [], live_preview_url: null, sandbox_key_id: null, paused_at: null });
    await this.note(w, "delete", message);
  }

  // ---- the worker ----

  startWorker(intervalMs = Number(process.env.WORKSPACE_POLL_MS ?? process.env.BUILD_POLL_MS ?? 5000)) {
    if (this.timer || !this.sandboxes) return;
    this.timer = serialLoop(() => this.tick(), intervalMs, "app workspaces");
  }

  stopWorker() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (!this.sandboxes) return;
    const rows = (await this.db.query("SELECT * FROM financial_products.app_workspaces WHERE state <> ALL($1) OR app_id IN (SELECT app_id FROM financial_products.workspace_turns WHERE status = 'queued')", [["none", "saved", "error"]])).rows as Row[];
    for (const r of rows) {
      const w = toWorkspace(r);
      try {
        await this.advance(w);
      } catch (e) {
        if (sandboxGone(e) && w.sandbox_id) {
          await this.lost((await this.get(w.app_id))!, "The workspace's machine is gone").catch((err) => console.error(`Workspace ${w.app_id}: ${(err as Error).message}`));
          continue;
        }
        console.error(`Workspace ${w.app_id}: ${(e as Error).message}`);
        if (w.state === "provisioning" || w.state === "restoring") {
          // A machine that couldn't be set up: it goes, and the queued turns say why.
          if (w.sandbox_id) await this.sandboxes.stop(w.sandbox_id).catch(() => undefined);
          for (const t of await this.openTurns(w.app_id)) await this.setTurn(t.id, { status: "failed", finished_at: this.nowIso(), error: failureMessage(e) });
          await this.set(w.app_id, { state: "error", state_message: failureMessage(e), sandbox_id: null, sessions_on_machine: [], live_preview_url: null });
          await this.note(w, "error", `The workspace couldn't start: ${failureMessage(e)}. The next message tries again`);
        }
      }
    }
  }

  private async advance(w: AppWorkspace) {
    const sandboxes = this.sandboxes!;
    const now = this.opts.now();
    const open = await this.openTurns(w.app_id);
    if ((w.state === "none" || w.state === "saved" || w.state === "error") && open.some((t) => t.status === "queued")) {
      await this.makeMachine(w, open[0].developer_id);
      return;
    }
    if (w.state === "provisioning" || w.state === "restoring") {
      const s = await sandboxes.getSandbox(w.sandbox_id!);
      if (s.state === "error" || s.state === "cancelled") throw new Error(`The workspace's machine is ${s.state}: ${s.error ?? "no detail"}`);
      if (!["ready", "idle", "running"].includes(s.state)) return;
      if (w.state === "provisioning") await this.set(w.app_id, { state: "restoring", state_message: "Setting up the tree" });
      await this.setUp(w);
      return;
    }
    if (w.state === "resuming") {
      const s = await sandboxes.getSandbox(w.sandbox_id!);
      if (s.state === "error" || s.state === "cancelled") return this.lost(w, `The paused workspace's machine is ${s.state}`);
      if (!["ready", "idle", "running"].includes(s.state)) {
        // Still paused: the resume may not have reached the host. Asked again, briefly.
        if (s.state === "archived" && sandboxes.resume) await sandboxes.resume(w.sandbox_id!).catch((e) => (sandboxGone(e) ? this.lost(w, "The paused workspace's machine is gone") : undefined));
        return;
      }
      const ok = await sandboxes.exec(w.sandbox_id!, `test -d ${APP_DIR}/.git && echo ok`, { timeoutSeconds: 30 });
      if (!ok.stdout.includes("ok")) return this.lost(w, "The resumed machine had lost the workspace's tree");
      await this.set(w.app_id, { state: "warm", state_message: null, restored_from: "paused", paused_at: null, last_active_at: this.nowIso() });
      await this.event(w.app_id, "resume", "The workspace is warm again");
      return;
    }
    if (w.state === "paused") {
      // A visit to the preview wakes a paused machine on hosts that route to it: it's warm again, and idles out anew.
      if (now - (this.lastCheck.get(w.app_id) ?? 0) >= CHECK_MS * 5) {
        this.lastCheck.set(w.app_id, now);
        const s = await sandboxes.getSandbox(w.sandbox_id!);
        if (s.state === "ready" || s.state === "running" || s.state === "idle") {
          await this.set(w.app_id, { state: "warm", restored_from: "paused", paused_at: null, last_active_at: this.nowIso() });
          await this.event(w.app_id, "resume", "A visit to the preview woke the workspace");
          return;
        }
        if (s.state === "error" || s.state === "cancelled") return this.lost(w, `The paused workspace's machine is ${s.state}`);
      }
      if (open.some((t) => t.status === "queued")) return this.wake(w, open[0].developer_id);
      if (w.paused_at && now - Date.parse(w.paused_at) > this.opts.idleDeleteMs())
        await this.deleteMachine(w, `Paused for ${Math.round(this.opts.idleDeleteMs() / 3600_000)} hours: the machine is deleted. Everything is saved; the next message rebuilds it`);
      return;
    }
    if (w.state !== "warm") return;
    // Warm: the machine still there (checked now and then), its time metered, the running turn followed.
    if (now - (this.lastCheck.get(w.app_id) ?? 0) >= CHECK_MS) {
      this.lastCheck.set(w.app_id, now);
      const s = await sandboxes.getSandbox(w.sandbox_id!);
      if (s.state === "error" || s.state === "cancelled") return this.lost(w, `The workspace's machine is ${s.state}`);
      if (s.state === "archived") {
        // The host paused it itself (its own run limit, or its plan's allowance): resumed when there's work.
        await this.set(w.app_id, { state: "paused", paused_at: this.nowIso() });
        await this.note(w, "pause", "The host paused the workspace's machine; the next message resumes it");
        return;
      }
    }
    await this.sampleMachine(w).catch((e) => console.error(`Workspace ${w.app_id} usage: ${(e as Error).message}`));
    const running = open.find((t) => t.status === "running");
    if (running) return this.followTurn(w, running);
    // A ship being verified holds the workspace as it is: its tree is what's being checked against.
    if (w.ship_build_id) {
      const b = await this.builds.get(w.ship_build_id);
      if (b && !BUILD_ENDED.includes(b.status)) return;
      await this.set(w.app_id, { ship_build_id: null, last_active_at: this.nowIso() });
      if (b && w.conversation_id) {
        const turn = await this.one("SELECT conversation_id FROM financial_products.workspace_turns WHERE build_id = $1", [b.id]);
        const conv = (turn?.conversation_id as string | undefined) ?? w.conversation_id;
        await this.addActivity(conv, null, [{ type: "ship", summary: `${b.id} ${b.status}` }]);
      }
      await this.event(w.app_id, "ship", `Build ${b?.id ?? w.ship_build_id} ended: ${b?.status ?? "gone"}`);
      await this.ensurePreview(w);
      return;
    }
    const next = open.find((t) => t.status === "queued");
    if (next) return this.launchTurn(w, next);
    if (!w.live_preview_url || now - (this.lastCheck.get(`preview:${w.app_id}`) ?? 0) > 30_000) {
      this.lastCheck.set(`preview:${w.app_id}`, now);
      await this.ensurePreview(w);
    }
    // The month's budget gone: the machine's time stops too.
    if (w.developer_id && (await this.budgetLeft(w.developer_id, w.app_id)) <= 0) return this.idleOut(w, "budget");
    const last = w.last_active_at ? Date.parse(w.last_active_at) : Date.parse(w.updated_at);
    if (now - last > this.opts.idlePauseMs()) await this.idleOut(w, "idle");
  }
}

export function stateLabel(state: WorkspaceState, restoredFrom: AppWorkspace["restored_from"], saved: boolean) {
  switch (state) {
    case "warm":
      return restoredFrom === "saved_state" ? "Rebuilt from saved state" : "Warm";
    case "paused":
      return "Paused";
    case "resuming":
      return "Restoring";
    case "provisioning":
    case "restoring":
      return restoredFrom === "saved_state" || saved ? "Restoring" : "Starting";
    case "saved":
      return "Saved";
    case "error":
      return "Needs attention";
    default:
      return "Not started";
  }
}

function turnView(t: Turn) {
  return {
    id: t.id,
    conversation_id: t.conversation_id,
    kind: t.kind,
    status: t.status,
    cost_usd: Math.round((t.cost_usd + t.sandbox_usd) * 100) / 100,
    cap_usd: t.cap_usd,
    started_at: t.started_at,
    stopping: !!t.stop_requested_at,
  };
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });

// The tools: a developer's app workspaces, through Mynt Studio's builder chat or any MCP client.
export function registerAppWorkspaceTools(server: McpServer, store: Store, user: User, ws: AppWorkspaces) {
  const app = async (id: string) => {
    const a = await memberApp(store, user, id);
    if (!a) throw new Error(`No app of yours with id '${id}'`);
    return a;
  };
  const attempt = async (f: () => Promise<unknown>) => {
    try {
      return json(await f());
    } catch (e) {
      return fail((e as Error).message);
    }
  };

  server.registerTool(
    "get_app_workspace",
    {
      title: "An app's coding workspace",
      description:
        "Developer: the app's long-running coding workspace: whether it's warm, paused, being restored or rebuilt from saved state, its live preview, the current conversation and turn, a ship under way, what was last saved, and when it pauses and is deleted when idle.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id }) =>
      attempt(async () => {
        await app(app_id);
        return { ...(await ws.view(app_id)), events: await ws.events(app_id, 10) };
      }),
  );

  server.registerTool(
    "send_workspace_message",
    {
      title: "Message the app's coding agent",
      description:
        "Developer: your next message to the coding agent in the app's workspace. It's a turn of the conversation (the current one, or conversation_id): the agent carries on with everything before it. While the agent is mid-turn in that conversation, the message steers it. A paused workspace is resumed and a deleted one rebuilt from its saved state first. Follow it with get_workspace_activity. Nothing ships until ship_workspace.",
      inputSchema: { app_id: z.string(), message: z.string().min(1).max(8000), conversation_id: z.string().optional() },
    },
    async ({ app_id, message, conversation_id }) =>
      attempt(async () => {
        await app(app_id);
        return ws.send(user, app_id, message, conversation_id ?? null);
      }),
  );

  server.registerTool(
    "get_workspace_activity",
    {
      title: "What the workspace's agent is doing",
      description:
        "Developer: a conversation's activity in the app's workspace: your messages, the agent's messages, commands and edits, and the workspace's own notes (paused, resumed, rebuilt, shipped). Without `after`, the latest entries, newest first; pass the `cursor` back as `after` to follow it. Also says the turn under way and the workspace's state.",
      inputSchema: {
        conversation_id: z.string(),
        limit: z.number().int().min(1).max(200).default(30),
        after: z.number().int().min(0).optional(),
        text_deltas: z.boolean().default(false).describe("Also the words of a message as the agent writes them"),
        reasoning: z.boolean().default(false).describe("Also the agent's reasoning, scrubbed of secrets"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ conversation_id, limit, after, text_deltas, reasoning }) =>
      attempt(async () => {
        const conv = await ws.conversation(conversation_id);
        if (!conv || !(await memberApp(store, user, conv.app_id))) throw new Error(`No conversation of yours with id '${conversation_id}'`);
        if (after !== undefined || text_deltas) await ws.freshen(conv.id);
        const view = await ws.view(conv.app_id);
        return {
          conversation_id: conv.id,
          app_id: conv.app_id,
          current: view.conversation?.id === conv.id,
          turn: view.turn && view.turn.conversation_id === conv.id ? view.turn : null,
          queued: view.turn && view.turn.conversation_id === conv.id ? view.queued : 0,
          workspace: { state: view.state, label: view.label, preview_url: view.preview_url },
          ship: view.ship,
          ...(await ws.activity(conv.id, { limit, after, textDeltas: text_deltas, reasoning })),
        };
      }),
  );

  server.registerTool(
    "stop_workspace_turn",
    {
      title: "Stop the agent's turn",
      description: "Developer: stop what the coding agent is doing in the app's workspace now. Its work so far stays in the workspace and is saved; queued messages are dropped. Send a message to carry on.",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) =>
      attempt(async () => {
        await app(app_id);
        return ws.stopTurn(user, app_id);
      }),
  );

  server.registerTool(
    "list_workspace_conversations",
    {
      title: "The workspace's conversations",
      description: "Developer: the conversations in the app's workspace, newest first, with whether each can be resumed with the agent's context (resume_workspace_conversation).",
      inputSchema: { app_id: z.string(), limit: z.number().int().min(1).max(200).default(50) },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, limit }) =>
      attempt(async () => {
        await app(app_id);
        const current = (await ws.get(app_id))?.conversation_id ?? null;
        return {
          conversations: (await ws.conversations(app_id, limit)).map((c) => ({ id: c.id, title: c.title, turns: c.turns, resumable: !!c.agent_session_id, cost_usd: c.cost_usd, current: c.id === current, created_at: c.created_at, updated_at: c.updated_at })),
        };
      }),
  );

  server.registerTool(
    "new_workspace_conversation",
    {
      title: "Start a new conversation (/clear)",
      description: "Developer: a new conversation in the app's workspace: the same machine and tree, the agent's context fresh. Earlier conversations stay and can be resumed.",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) =>
      attempt(async () => {
        await app(app_id);
        const c = await ws.newConversation(user, app_id);
        return { conversation_id: c.id };
      }),
  );

  server.registerTool(
    "resume_workspace_conversation",
    {
      title: "Resume an earlier conversation (/resume)",
      description: "Developer: make an earlier conversation the current one. Its next turn continues the agent's session from that conversation, restored onto the workspace if the machine doesn't have it.",
      inputSchema: { app_id: z.string(), conversation_id: z.string() },
    },
    async ({ app_id, conversation_id }) =>
      attempt(async () => {
        await app(app_id);
        const c = await ws.resumeConversation(user, app_id, conversation_id);
        return { conversation_id: c.id, resumable: !!c.agent_session_id };
      }),
  );

  server.registerTool(
    "ship_workspace",
    {
      title: "Ship the workspace's work",
      description:
        "Developer: ship what's in the app's workspace. After any turn under way, the agent reviews, checks and commits the work; then Mynt pushes it to a build branch and verifies it in a clean sandbox exactly as any build: only that verification decides whether it ships. The workspace and conversation carry on afterwards. Follow the build with get_build (the workspace names it).",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) =>
      attempt(async () => {
        await app(app_id);
        const r = await ws.ship(user, app_id);
        await store.audit(user.id, "ship_workspace", app_id, { queued: r.queued });
        return r;
      }),
  );

  server.registerTool(
    "pause_app_workspace",
    {
      title: "Pause the workspace now",
      description: "Developer: save the app's workspace and pause its machine now instead of waiting for it to idle (on a host that can't pause, its machine is deleted, everything saved). The next message resumes or rebuilds it.",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) =>
      attempt(async () => {
        await app(app_id);
        const v = await ws.pauseNow(user, app_id);
        await store.audit(user.id, "pause_app_workspace", app_id);
        return v;
      }),
  );
}
