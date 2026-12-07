import type { UIMessage } from "ai";
import { buildStateFrom, buildToMessages, followFrom, type BuildState, type HistoryMessage } from "./chat";
import { connectMynt } from "./mynt-client";
import { currentSession } from "./session";
import { sessionStore } from "./session-store";
import { workspaceProductFrom } from "./product-panel";
import { callStudioTool, logLine } from "./studio-server";
import { workspaceFollowFrom, workspaceToMessages } from "./workspace-chat";

// History messages in the AI SDK's shape, as the chat panel draws them.
export function toUIMessages(history: HistoryMessage[]): UIMessage[] {
  return history.map((m) => ({
    id: m.id,
    role: m.role,
    parts: m.parts.map((p, i) =>
      p.kind === "text"
        ? { type: "text" as const, text: p.text }
        : ({ type: `tool-${p.toolName}`, toolCallId: `${m.id}-${i}`, state: "output-available", input: p.input, output: {} } as UIMessage["parts"][number]),
    ),
  }));
}

// One of the user's builds of this app, as a conversation. Empty when it can't be read (not
// signed in, not theirs, not this app's, or Mynt unreachable): the page then just shows the
// project's welcome. A build that's still going comes with where to follow it from (`follow`):
// the chat carries on showing what the agent and Mynt do from there, live.
export async function loadConversation(
  appId: string,
  buildId: string,
): Promise<{ messages: UIMessage[]; follow: { after: number } | null; build: BuildState | null; workspace?: boolean }> {
  const none = { messages: [], follow: null, build: null };
  const session = await currentSession();
  if (!session?.tokens) return none;
  try {
    const mynt = await connectMynt(session);
    try {
      // A conversation in the app's workspace (Mynt's app workspaces), when the id is one: its messages and the
      // agent's, and where to follow on from while a turn is open.
      const conversation = (await callStudioTool(mynt, "get_workspace_activity", { conversation_id: buildId, limit: 200 }).catch(() => null)) as { app_id?: unknown } | null;
      if (conversation) {
        if (conversation.app_id !== appId) return none;
        return { messages: toUIMessages(workspaceToMessages(buildId, conversation)), follow: workspaceFollowFrom(conversation), build: null, workspace: true };
      }
      const build = (await callStudioTool(mynt, "get_build", { build_id: buildId })) as { app_id?: unknown } | null;
      if (build?.app_id !== appId) return none;
      const activity = await callStudioTool(mynt, "get_build_activity", { build_id: buildId, limit: 200 });
      return { messages: toUIMessages(buildToMessages(build, activity)), follow: followFrom(build, activity), build: buildStateFrom(build) };
    } finally {
      await mynt.close().catch(() => undefined);
    }
  } catch (err) {
    console.error(logLine("loading a conversation", err));
    return none;
  } finally {
    await sessionStore()
      .save(session)
      .catch(() => undefined);
  }
}

// The app's name for the browser tab, or "App" when it can't be read (not signed in, not one of
// the user's apps, or Mynt unreachable). Never throws: a title isn't worth failing a page over.
export async function loadAppName(appId: string): Promise<string> {
  const session = await currentSession();
  if (!session?.tokens) return "App";
  try {
    const mynt = await connectMynt(session);
    try {
      return appNameIn(await callStudioTool(mynt, "list_my_apps", {}), appId);
    } finally {
      await mynt.close().catch(() => undefined);
    }
  } catch (err) {
    console.error(logLine("loading an app's name", err));
    return "App";
  } finally {
    await sessionStore()
      .save(session)
      .catch(() => undefined);
  }
}

// One of the user's own products' name (a product's workspace's tab title), else "Financial product".
export async function loadProductName(productId: string): Promise<string> {
  const session = await currentSession();
  if (!session?.tokens) return "Financial product";
  try {
    const mynt = await connectMynt(session);
    try {
      const p = workspaceProductFrom(await callStudioTool(mynt, "list_my_products", { include_archived: true }), productId);
      return p ? p.name.slice(0, 80) : "Financial product";
    } finally {
      await mynt.close().catch(() => undefined);
    }
  } catch (err) {
    console.error(logLine("loading a product's name", err));
    return "Financial product";
  } finally {
    await sessionStore()
      .save(session)
      .catch(() => undefined);
  }
}

// An app's name from list_my_apps' reply, else "App".
export function appNameIn(appsReply: unknown, appId: string): string {
  const app = Array.isArray(appsReply)
    ? (appsReply.find((a) => a !== null && typeof a === "object" && (a as { id?: unknown }).id === appId) as { name?: unknown } | undefined)
    : undefined;
  const name = typeof app?.name === "string" ? app.name.trim() : "";
  return name ? name.slice(0, 80) : "App";
}

// The conversation reopening the app resumes: its workspace's current one, on a Mynt with app workspaces. Null when
// there's none yet (or no workspaces, or Mynt can't be read): the page then opens empty.
export async function currentWorkspaceConversation(appId: string): Promise<string | null> {
  const session = await currentSession();
  if (!session?.tokens) return null;
  try {
    const mynt = await connectMynt(session);
    try {
      const w = (await callStudioTool(mynt, "get_app_workspace", { app_id: appId }).catch(() => null)) as { conversation?: { id?: unknown } | null } | null;
      const id = w?.conversation?.id;
      return typeof id === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : null;
    } finally {
      await mynt.close().catch(() => undefined);
    }
  } catch (err) {
    console.error(logLine("opening the app's conversation", err));
    return null;
  } finally {
    await sessionStore()
      .save(session)
      .catch(() => undefined);
  }
}
