// The builder chat on an app's long-running workspace (Mynt's app-workspaces.ts), as pure functions: whether this
// Mynt has workspaces, what its replies say, and a conversation's activity as chat messages. Each message the
// developer sends is a turn of a continuing conversation with the coding agent in the app's workspace; Ship sends the
// workspace's tree to Mynt's verification, which alone decides whether it ships.

import { activityToParts, parseActivity, type ActivityItem, type ChatPart, type HistoryMessage } from "./chat";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** This Mynt runs the builder chat on app workspaces (it offers their tools). */
export function hasWorkspaces(tools: { name: string }[]): boolean {
  const names = new Set(tools.map((t) => t.name));
  return ["send_workspace_message", "get_workspace_activity", "get_app_workspace", "ship_workspace", "stop_workspace_turn"].every((n) => names.has(n));
}

/** get_workspace_activity's options here: the agent's words as it writes them, and its reasoning. */
export function workspaceCapabilities(tools: { name: string; inputSchema?: unknown }[]): { textDeltas?: boolean; reasoning?: boolean } {
  const t = tools.find((x) => x.name === "get_workspace_activity");
  const props = isObj(t?.inputSchema) && isObj(t.inputSchema.properties) ? t.inputSchema.properties : {};
  return { ...("text_deltas" in props ? { textDeltas: true } : {}), ...("reasoning" in props ? { reasoning: true } : {}) };
}

/** The workspace's state as the chat shows it. */
export type WorkspaceState = {
  state: string;
  /** Warm, Paused, Restoring, Rebuilt from saved state, Starting, Saved, Not started, Needs attention. */
  label: string;
  previewUrl: string | null;
  conversationId: string | null;
  /** The turn under way (in any conversation): its status and whether it's stopping. */
  turn: { id: string; conversationId: string; status: string; kind: string; stopping: boolean } | null;
  /** A ship being verified: the build, and how it stands. */
  ship: { buildId: string; status: string } | null;
  pausesAt: string | null;
  deletesAt: string | null;
  pauseAfterMinutes: number | null;
  deleteAfterHours: number | null;
  hostCanPause: boolean;
  monthSpendUsd: number | null;
  usdPerHour: number | null;
  savedAt: string | null;
};

export function workspaceFrom(reply: unknown): WorkspaceState | null {
  if (!isObj(reply) || typeof reply.state !== "string") return null;
  const turn = isObj(reply.turn) && str(reply.turn.id) ? reply.turn : null;
  const ship = isObj(reply.ship) && str(reply.ship.build_id) ? reply.ship : null;
  const idle = isObj(reply.idle) ? reply.idle : {};
  const conv = isObj(reply.conversation) ? reply.conversation : null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    state: reply.state,
    label: str(reply.label) ?? reply.state,
    previewUrl: str(reply.preview_url) ?? null,
    conversationId: str(conv?.id) ?? null,
    turn: turn ? { id: str(turn.id)!, conversationId: str(turn.conversation_id) ?? "", status: str(turn.status) ?? "running", kind: str(turn.kind) ?? "message", stopping: turn.stopping === true } : null,
    ship: ship ? { buildId: str(ship.build_id)!, status: str(ship.status) ?? "verifying" } : null,
    pausesAt: str(idle.pauses_at) ?? null,
    deletesAt: str(idle.deletes_at) ?? null,
    pauseAfterMinutes: num(idle.pause_after_minutes),
    deleteAfterHours: num(idle.delete_after_hours),
    hostCanPause: idle.host_can_pause === true,
    monthSpendUsd: num(reply.month_spend_usd),
    usdPerHour: num(reply.usd_per_hour),
    savedAt: isObj(reply.saved) ? (str(reply.saved.at) ?? null) : null,
  };
}

/** Busy states: the badge looks again soon. */
export const WORKSPACE_TRANSITIONING = new Set(["provisioning", "restoring", "resuming"]);

/** A turn in a conversation's activity reply: whether the agent is still at it there. */
export function turnOpen(reply: unknown): boolean {
  if (!isObj(reply)) return false;
  const turn = isObj(reply.turn) ? reply.turn : null;
  return (!!turn && (turn.status === "running" || turn.status === "queued")) || (typeof reply.queued === "number" && reply.queued > 0);
}

/** The build a ship entry names (`<build id> <status>`), and its status. */
export function shipEntry(item: ActivityItem): { buildId: string; status: string } | null {
  if (item.type !== "ship") return null;
  const [buildId, status] = item.summary.trim().split(/\s+/);
  return buildId ? { buildId, status: status ?? "verifying" } : null;
}

export const SHIP_STATUS_WORDS: Record<string, string> = {
  verifying: "Mynt is verifying it in a clean sandbox",
  succeeded: "Verified by Mynt and shipped",
  blocked: "Mynt's verification blocked it",
  failed: "It didn't pass Mynt's verification",
  stopped: "The ship was stopped",
  over_budget: "The ship went over its cap",
};

/** A workspace note, a developer's message or a ship as a chat line. */
export function noteText(item: ActivityItem): string | null {
  if (item.type === "workspace") return item.summary.trim() ? `_${item.summary.trim()}_` : null;
  const ship = shipEntry(item);
  if (ship) return `_Ship: ${SHIP_STATUS_WORDS[ship.status] ?? ship.status} (build ${ship.buildId.slice(0, 8)})._`;
  return null;
}

/** Activity items as chat parts for a workspace conversation: the agent's own, and the workspace's notes as text. */
export function workspaceParts(items: ActivityItem[]): ChatPart[] {
  return items.flatMap((i): ChatPart[] => {
    const note = noteText(i);
    if (note) return [{ kind: "text", text: note }];
    return activityToParts([i]);
  });
}

/** A conversation's history (get_workspace_activity without a cursor) as chat messages, oldest first. */
export function workspaceToMessages(conversationId: string, activityReply: unknown): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  for (const item of parseActivity(activityReply, false).items) {
    const role = item.type === "user" ? "user" : "assistant";
    const parts: ChatPart[] = role === "user" ? (item.summary.trim() ? [{ kind: "text", text: item.summary }] : []) : workspaceParts([item]);
    if (!parts.length) continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ id: `${conversationId}-${out.length}`, role, parts });
  }
  return out;
}

/** Where the chat follows a conversation on from when its page opens: while a turn is open, the cursor it was read to. */
export function workspaceFollowFrom(activityReply: unknown): { after: number } | null {
  if (!turnOpen(activityReply)) return null;
  const cursor = isObj(activityReply) && typeof activityReply.cursor === "number" ? activityReply.cursor : null;
  return cursor === null ? null : { after: cursor };
}

export const WORKSPACE_WAITING_NOTE =
  "_The agent is waiting for your next message, in this workspace. Press Ship (or type /ship) when you're ready: the agent reviews and checks the work, then Mynt verifies it in a clean sandbox, and only that decides whether it ships. /clear starts a new conversation; /resume opens an earlier one._";
export const WORKSPACE_SHIPPING_NOTE =
  "_Shipping: after anything under way, the agent reviews, checks and commits the work; then Mynt verifies it in a clean sandbox. Only that verification decides whether it ships. You can keep chatting: messages wait until the verification ends._";

/** What the chat says while the workspace comes up for a message. */
export function wakingNote(label: string): string | null {
  if (label === "Restoring") return "_Restoring the workspace: your message goes to the agent as soon as it's up._";
  if (label === "Starting") return "_Starting the app's workspace: your message goes to the agent as soon as it's up._";
  return null;
}

/** Badge tone by state. */
export function badgeTone(state: string): "ok" | "idle" | "busy" | "warn" {
  if (state === "warm") return "ok";
  if (state === "paused" || state === "saved" || state === "none") return "idle";
  if (state === "error") return "warn";
  return "busy";
}

/** One line under the badge: what happens next to the workspace. */
export function badgeDetail(w: WorkspaceState, now = Date.now()): string {
  const mins = (iso: string) => Math.max(0, Math.round((Date.parse(iso) - now) / 60_000));
  if (w.state === "warm" && w.pausesAt) return `Pauses in ${mins(w.pausesAt)} min with nothing happening${w.hostCanPause ? "" : " (saved, then its machine deleted)"}`;
  if (w.state === "warm") return "The agent's machine is running";
  if (w.state === "paused" && w.deletesAt) {
    const h = Math.round(mins(w.deletesAt) / 60);
    return `Paused: memory and disk kept, no machine time billed. Your next message resumes it. Deleted (everything saved) in about ${h} h`;
  }
  if (w.state === "saved") return "Saved in Mynt, no machine: your next message rebuilds it from the saved state";
  if (w.state === "none") return "Starts with your first message";
  if (w.state === "error") return "It couldn't start; your next message tries again";
  return "Bringing the workspace up";
}
