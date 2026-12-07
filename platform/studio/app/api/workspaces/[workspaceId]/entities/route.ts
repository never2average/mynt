import { z } from "zod";
import { fromWorkspaceEntities, isUuid } from "@/lib/entities";
import { hasEntityTools, invalid, UNSUPPORTED } from "@/lib/entities-server";
import { fromOwnOrigin } from "@/lib/session";
import { callStudioTool } from "@/lib/studio-server";
import { asDeveloper, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ workspaceId: string }> };
const NOT_YOURS = { error: "not_found", message: "That workspace isn't one of yours." } as const;
const Link = z.object({ entity_id: z.string().uuid("Choose a firm.") }).strict();

// Settings → Entities: the legal entities (firms) the workspace acts for (list_workspace_entities), each with what the
// caller may do with it and, where they may read it, its drive's and secretarial calendar's totals; and which firm
// they may link. Any member of the workspace sees the list; Mynt says what each may read.
export async function GET(_req: Request, { params }: Params) {
  const { workspaceId } = await params;
  if (!isUuid(workspaceId)) return json(NOT_YOURS, 404);
  return asDeveloper("loading a workspace's entities", async (mynt) => {
    if (!(await hasEntityTools(mynt))) return json({ supported: false, ...UNSUPPORTED });
    return json({ supported: true, ...fromWorkspaceEntities(await callStudioTool(mynt, "list_workspace_entities", { workspace_id: workspaceId })) });
  });
}

// POST: Link entity (link_workspace_entity). DELETE: Unlink (unlink_workspace_entity). Mynt allows linking only a
// firm the caller is a member of, by an owner or admin of the workspace (or a Mynt admin), and says so in its words.
async function change(req: Request, params: Params["params"], tool: "link_workspace_entity" | "unlink_workspace_entity", done: string) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const { workspaceId } = await params;
  if (!isUuid(workspaceId)) return json(NOT_YOURS, 404);
  const p = Link.safeParse(await req.json().catch(() => null));
  if (!p.success) return invalid(p.error.issues[0]?.message ?? "Choose a firm.");
  return asDeveloper(tool === "link_workspace_entity" ? "linking an entity" : "unlinking an entity", async (mynt) => {
    if (!(await hasEntityTools(mynt))) return json(UNSUPPORTED, 501);
    await callStudioTool(mynt, tool, { workspace_id: workspaceId, entity_id: p.data.entity_id });
    return json({ ok: true, message: done });
  });
}

export async function POST(req: Request, { params }: Params) {
  return change(req, params, "link_workspace_entity", "Linked. Its drive is ready, with its default folders.");
}

export async function DELETE(req: Request, { params }: Params) {
  return change(req, params, "unlink_workspace_entity", "Unlinked. Nothing was deleted; the firm's own members still read its records.");
}
