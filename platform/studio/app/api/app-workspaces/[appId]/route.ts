import { z } from "zod";
import { fromOwnOrigin } from "@/lib/session";
import { callStudioTool } from "@/lib/studio-server";
import { asDeveloper, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ appId: string }> };

const ID = /^[A-Za-z0-9_-]{1,200}$/;

// GET: the app's long-running coding workspace (get_app_workspace): Warm, Paused, Restoring or Rebuilt from saved
// state, its preview, the turn under way, a ship being verified, and when it pauses or is deleted when idle. With
// ?conversations=1, also the workspace's conversations, for /resume.
export async function GET(req: Request, { params }: Params) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const { appId } = await params;
  if (!ID.test(appId)) return json({ error: "bad_request" }, 400);
  const withConversations = new URL(req.url).searchParams.get("conversations") === "1";
  return asDeveloper("reading an app workspace", async (mynt) => {
    const workspace = await callStudioTool(mynt, "get_app_workspace", { app_id: appId });
    const conversations = withConversations ? ((await callStudioTool(mynt, "list_workspace_conversations", { app_id: appId, limit: 50 })) as { conversations?: unknown } | null) : null;
    return json({ workspace, ...(withConversations ? { conversations: conversations?.conversations ?? [] } : {}) });
  });
}

const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("ship") }).strict(),
  z.object({ action: z.literal("stop") }).strict(),
  z.object({ action: z.literal("pause") }).strict(),
  z.object({ action: z.literal("new_conversation") }).strict(),
  z.object({ action: z.literal("resume_conversation"), conversationId: z.string().regex(ID) }).strict(),
]);

const obj = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// POST: what the developer does to the workspace, each a labelled action in the chat: ship (ship_workspace: the agent
// wraps up, then Mynt verifies the tree in a clean sandbox, which alone decides whether it ships), stop the turn under
// way, pause now, /clear (a new conversation on the same tree) and /resume (an earlier conversation, its agent
// session restored).
export async function POST(req: Request, { params }: Params) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const { appId } = await params;
  if (!ID.test(appId)) return json({ error: "bad_request" }, 400);
  const parsed = Action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "bad_request" }, 400);
  const body = parsed.data;
  return asDeveloper("acting on an app workspace", async (mynt) => {
    switch (body.action) {
      case "ship":
        return json({ ok: true, ...obj(await callStudioTool(mynt, "ship_workspace", { app_id: appId })) });
      case "stop":
        return json({ ok: true, ...obj(await callStudioTool(mynt, "stop_workspace_turn", { app_id: appId })) });
      case "pause":
        return json({ ok: true, workspace: await callStudioTool(mynt, "pause_app_workspace", { app_id: appId }) });
      case "new_conversation":
        return json({ ok: true, ...obj(await callStudioTool(mynt, "new_workspace_conversation", { app_id: appId })) });
      case "resume_conversation":
        return json({ ok: true, ...obj(await callStudioTool(mynt, "resume_workspace_conversation", { app_id: appId, conversation_id: body.conversationId })) });
    }
  });
}
