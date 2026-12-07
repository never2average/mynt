import { z } from "zod";
import { EXPIRY_STATES, fromDocumentTypes, fromDriveListing, isUuid } from "@/lib/entities";
import { entityRead, entityWrite, invalid, type EntityParams } from "@/lib/entities-server";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD");
const name = z.string().trim().min(1, "Give it a name.").max(200);
const kind = z.enum(["file", "folder"]);
const uuid = z.string().uuid();

// GET: one folder of the entity's drive (?folder=<id>; the top without it), or a search across it (?q=, ?type=,
// ?expiry=), with Mynt's list of document types for the filters and the Upload sheet. ?deleted=1 adds deleted items
// (Mynt shows them only to those who change the drive), to restore them.
export async function GET(req: Request, { params }: EntityParams) {
  const url = new URL(req.url);
  const folder = url.searchParams.get("folder");
  const q = url.searchParams.get("q")?.trim().slice(0, 100) || undefined;
  const type = url.searchParams.get("type") || undefined;
  const expiry = url.searchParams.get("expiry") || undefined;
  if (folder && !isUuid(folder)) return invalid("That isn't a folder.");
  if (type && !/^[a-z][a-z0-9_]{1,60}$/.test(type)) return invalid("That isn't a document type.");
  if (expiry && !EXPIRY_STATES.includes(expiry as (typeof EXPIRY_STATES)[number])) return invalid("That isn't an expiry filter.");
  return entityRead(params, "browsing an entity's drive", async (mynt, entityId) => {
    const listing = fromDriveListing(
      await callStudioTool(mynt, "list_entity_documents", {
        entity_id: entityId,
        ...(folder ? { folder_id: folder } : {}),
        ...(q ? { query: q } : {}),
        ...(type ? { document_type: type } : {}),
        ...(expiry ? { expiry } : {}),
        ...(url.searchParams.get("deleted") === "1" ? { include_deleted: true } : {}),
      }),
    );
    const types = fromDocumentTypes(await callStudioTool(mynt, "list_entity_document_types", {}));
    return json({ supported: true, listing, types });
  });
}

// POST: one change to the drive, each a labelled action's sheet: New folder, Rename, Move, Delete (soft, confirmed),
// Restore, Share with sponsors, and a document's details. Mynt checks who may and says why not.
const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create_folder"), parent_id: uuid.optional(), name: name.max(120) }).strict(),
  z.object({ action: z.literal("rename"), kind, id: uuid, name }).strict(),
  z.object({ action: z.literal("move"), kind, id: uuid, to_folder_id: uuid.optional() }).strict(),
  z.object({ action: z.literal("delete"), kind, id: uuid, reason: z.string().trim().max(500).optional(), confirm: z.literal(true, { error: "Confirm the delete." }) }).strict(),
  z.object({ action: z.literal("restore"), kind, id: uuid }).strict(),
  z.object({ action: z.literal("share"), folder_id: uuid, shared: z.boolean() }).strict(),
  z
    .object({ action: z.literal("details"), file_id: uuid, document_type: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/).optional(), effective_date: day.nullable().optional(), expiry_date: day.nullable().optional(), obligation_id: uuid.nullable().optional() })
    .strict(),
]);

export async function POST(req: Request, { params }: EntityParams) {
  return entityWrite(req, params, "changing an entity's drive", async (mynt, entity_id, body) => {
    const p = Action.safeParse(body);
    if (!p.success) return invalid(p.error.issues[0]?.message ?? "That isn't a change this takes.");
    const a = p.data;
    switch (a.action) {
      case "create_folder":
      {
        const r = (await callStudioTool(mynt, "create_entity_folder", { entity_id, name: a.name, ...(a.parent_id ? { parent_id: a.parent_id } : {}) })) as { folder?: { id?: unknown } } | null;
        // The new folder's id: the drawer shades its row in the drive behind it.
        return json({ ok: true, id: typeof r?.folder?.id === "string" ? r.folder.id : null, message: `Folder '${a.name}' added.` });
      }
      case "rename":
        await callStudioTool(mynt, "rename_entity_drive_item", { entity_id, kind: a.kind, id: a.id, name: a.name });
        return json({ ok: true, message: `Renamed to '${a.name}'.` });
      case "move":
        await callStudioTool(mynt, "move_entity_drive_item", { entity_id, kind: a.kind, id: a.id, ...(a.to_folder_id ? { to_folder_id: a.to_folder_id } : {}) });
        return json({ ok: true, message: "Moved." });
      case "delete":
        await callStudioTool(mynt, "delete_entity_drive_item", { entity_id, kind: a.kind, id: a.id, confirm: true, ...(a.reason ? { reason: a.reason } : {}) });
        return json({ ok: true, message: "Deleted. It can be restored: show deleted items to find it." });
      case "restore":
        await callStudioTool(mynt, "restore_entity_drive_item", { entity_id, kind: a.kind, id: a.id });
        return json({ ok: true, message: "Restored." });
      case "share":
        await callStudioTool(mynt, "share_entity_folder", { entity_id, folder_id: a.folder_id, shared: a.shared });
        return json({ ok: true, message: a.shared ? "Shared with the firm's sponsors: they read this folder and everything in it." : "No longer shared with sponsors." });
      case "details": {
        const { action: _a, file_id, ...rest } = a;
        await callStudioTool(mynt, "update_entity_document", { entity_id, file_id, ...rest });
        return json({ ok: true, message: "Details saved." });
      }
    }
  });
}
