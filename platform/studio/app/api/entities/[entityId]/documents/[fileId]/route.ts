import { fromDocumentDetail, isUuid } from "@/lib/entities";
import { entityRead, invalid } from "@/lib/entities-server";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ entityId: string; fileId: string }> };

// GET: one document's details (get_entity_document): every version, and its history from the audit trail.
export async function GET(_req: Request, { params }: Params) {
  const { fileId } = await params;
  if (!isUuid(fileId)) return invalid("That isn't a document.");
  return entityRead(params, "reading an entity document", async (mynt, entityId) => {
    const detail = fromDocumentDetail(await callStudioTool(mynt, "get_entity_document", { entity_id: entityId, file_id: fileId }));
    return detail ? json({ supported: true, detail }) : json({ error: "not_found", message: "That document isn't one you can see." }, 404);
  });
}
