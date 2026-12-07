import { EXPIRY_STATES, fromDocumentTypes, fromDriveListing } from "@/lib/entities";
import { hasTools, isUuid, UNSUPPORTED } from "@/lib/admin-routes";
import { callAdminTool } from "@/lib/studio-server";
import { asAdmin, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ firmId: string }> };

// Admin → Regulated firms → a firm's Documents tab: its drive, read-only (list_entity_documents: one folder, or a
// search with ?q=, ?type=, ?expiry=), with Mynt's list of document types for the filters. A Mynt admin reads every
// entity's drive; nothing here changes it.
export async function GET(req: Request, { params }: Params) {
  const { firmId } = await params;
  if (!isUuid(firmId)) return json({ error: "bad_request" }, 400);
  const url = new URL(req.url);
  const folder = url.searchParams.get("folder");
  const q = url.searchParams.get("q")?.trim().slice(0, 100) || undefined;
  const type = url.searchParams.get("type") || undefined;
  const expiry = url.searchParams.get("expiry") || undefined;
  if ((folder && !isUuid(folder)) || (type && !/^[a-z][a-z0-9_]{1,60}$/.test(type)) || (expiry && !EXPIRY_STATES.includes(expiry as (typeof EXPIRY_STATES)[number]))) return json({ error: "bad_request" }, 400);
  return asAdmin("reading a firm's documents", async (mynt, session) => {
    if (!(await hasTools(mynt, "list_entity_documents", "list_entity_document_types"))) return json(UNSUPPORTED);
    const listing = fromDriveListing(
      await callAdminTool(mynt, session, "list_entity_documents", { entity_id: firmId, ...(folder ? { folder_id: folder } : {}), ...(q ? { query: q } : {}), ...(type ? { document_type: type } : {}), ...(expiry ? { expiry } : {}) }),
    );
    const types = fromDocumentTypes(await callAdminTool(mynt, session, "list_entity_document_types", {}));
    return json({ supported: true, listing: { ...listing, write: false }, types });
  });
}
