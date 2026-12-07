import { fromDocumentDetail } from "@/lib/entities";
import { hasTools, isUuid, UNSUPPORTED } from "@/lib/admin-routes";
import { callAdminTool } from "@/lib/studio-server";
import { asAdmin, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ firmId: string; fileId: string }> };

// GET: one document of the firm's drive in full (get_entity_document): its versions and history, read-only.
export async function GET(_req: Request, { params }: Params) {
  const { firmId, fileId } = await params;
  if (!isUuid(firmId) || !isUuid(fileId)) return json({ error: "bad_request" }, 400);
  return asAdmin("reading a firm's document", async (mynt, session) => {
    if (!(await hasTools(mynt, "get_entity_document"))) return json(UNSUPPORTED);
    const detail = fromDocumentDetail(await callAdminTool(mynt, session, "get_entity_document", { entity_id: firmId, file_id: fileId }));
    return detail ? json({ supported: true, detail }) : json({ error: "not_found", message: "There's no such document." }, 404);
  });
}
