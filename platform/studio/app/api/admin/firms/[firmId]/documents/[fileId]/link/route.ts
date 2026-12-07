import { NextResponse } from "next/server";
import { hasTools, isUuid, UNSUPPORTED } from "@/lib/admin-routes";
import { callAdminTool } from "@/lib/studio-server";
import { asAdmin, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ firmId: string; fileId: string }> };

// GET (?view=1 to open it in the browser): sends a Mynt admin to a link Mynt made for one document of the firm's drive
// (get_entity_document_link), which stops working within minutes. Each link is audited by Mynt.
export async function GET(req: Request, { params }: Params) {
  const { firmId, fileId } = await params;
  if (!isUuid(firmId) || !isUuid(fileId)) return json({ error: "bad_request" }, 400);
  const disposition = new URL(req.url).searchParams.get("view") === "1" ? "inline" : "attachment";
  return asAdmin("opening a firm's document", async (mynt, session) => {
    if (!(await hasTools(mynt, "get_entity_document_link"))) return json(UNSUPPORTED);
    const link = (await callAdminTool(mynt, session, "get_entity_document_link", { entity_id: firmId, file_id: fileId, disposition })) as { url?: unknown } | null;
    if (typeof link?.url !== "string" || !/^https?:\/\//.test(link.url)) return json({ error: "unreachable", message: "Mynt's answer wasn't readable." }, 502);
    const res = NextResponse.redirect(link.url, 303);
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  });
}
