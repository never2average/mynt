import { NextResponse } from "next/server";
import { isUuid } from "@/lib/entities";
import { entityRead, invalid } from "@/lib/entities-server";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ entityId: string; fileId: string }> };

// GET (?version=<n>, ?view=1 to open it in the browser rather than download it): sends the browser to a link Mynt made
// for one version of one document (get_entity_document_link), which stops working within minutes. A fresh link each
// time, each audited by Mynt. The studio never stores or shows the link itself.
export async function GET(req: Request, { params }: Params) {
  const { fileId } = await params;
  if (!isUuid(fileId)) return invalid("That isn't a document.");
  const url = new URL(req.url);
  const v = url.searchParams.get("version");
  const version = v && /^\d{1,6}$/.test(v) ? Number(v) : undefined;
  const disposition = url.searchParams.get("view") === "1" ? "inline" : "attachment";
  return entityRead(params, "opening an entity document", async (mynt, entityId) => {
    const link = (await callStudioTool(mynt, "get_entity_document_link", { entity_id: entityId, file_id: fileId, disposition, ...(version ? { version } : {}) })) as { url?: unknown } | null;
    if (typeof link?.url !== "string" || !/^https?:\/\//.test(link.url)) return json({ error: "unreachable", message: "Mynt's answer wasn't readable." }, 502);
    const res = NextResponse.redirect(link.url, 303);
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  });
}
