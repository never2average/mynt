import { z } from "zod";
import { toDriveFile } from "@/lib/entities";
import { entityWrite, invalid, type EntityParams } from "@/lib/entities-server";
import { fromOwnOrigin } from "@/lib/session";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

// The most the studio passes on in one upload; Mynt's own limit (ENTITY_DOCS_MAX_MB, at most 200 MB) is checked by Mynt.
const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Fields = z
  .object({
    folder_id: z.string().uuid("Choose a folder."),
    document_type: z.string().regex(/^[a-z][a-z0-9_]{1,60}$/).optional(),
    effective_date: day.optional(),
    expiry_date: day.optional(),
    obligation_id: z.string().uuid().optional(),
  })
  .strict();
const FIELDS = ["folder_id", "document_type", "effective_date", "expiry_date", "obligation_id"] as const;

const field = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

// POST (multipart: file, folder_id, document_type, effective_date, expiry_date, obligation_id): Upload. The file goes
// from the browser to the studio's server, which asks Mynt for a link that stores one object
// (request_entity_document_upload), sends the bytes to that link and nowhere else, then has Mynt check what arrived and
// record it (complete_entity_document_upload: size, type by its first bytes, sha256, malware scan when the server has
// one). The document store's key never reaches the studio; the link works for minutes and stores one object.
export async function POST(req: Request, { params }: EntityParams) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !(file instanceof File)) return invalid("Choose a file to upload.");
  if (!file.size) return invalid("That file is empty.");
  if (file.size > UPLOAD_MAX_BYTES) return invalid("That file is over 200 MB.");
  const p = Fields.safeParse(Object.fromEntries(FIELDS.flatMap((k) => (field(form, k) ? [[k, field(form, k)]] : []))));
  if (!p.success) return invalid(p.error.issues[0]?.message ?? "Check the document's details.");
  const name = file.name.slice(0, 200);
  return entityWrite(
    req,
    params,
    "uploading an entity document",
    async (mynt, entity_id) => {
      const asked = (await callStudioTool(mynt, "request_entity_document_upload", { entity_id, name, size_bytes: file.size, ...p.data })) as {
        upload_id?: unknown;
        version?: unknown;
        upload?: { method?: unknown; url?: unknown; headers?: Record<string, string> };
      } | null;
      const url = typeof asked?.upload?.url === "string" ? asked.upload.url : null;
      if (!asked || typeof asked.upload_id !== "string" || !url || asked.upload?.method !== "PUT" || !/^https?:\/\//.test(url)) return json({ error: "unreachable", message: "Mynt's answer wasn't readable." }, 502);
      const put = await fetch(url, { method: "PUT", body: Buffer.from(await file.arrayBuffer()), headers: { "Content-Type": asked.upload.headers?.["Content-Type"] ?? "application/octet-stream" }, redirect: "error" }).catch(() => null);
      if (!put?.ok) return json({ error: "unreachable", message: "The document store didn't take the file. Please try again." }, 502);
      const done = (await callStudioTool(mynt, "complete_entity_document_upload", { entity_id, upload_id: asked.upload_id })) as { document?: unknown; scan?: { status?: unknown } } | null;
      const scan = typeof done?.scan?.status === "string" ? done.scan.status : null;
      const version = typeof asked.version === "number" ? asked.version : 1;
      return json({
        ok: true,
        document: toDriveFile(done?.document),
        message: `${version > 1 ? `Uploaded as version ${version} of '${name}'; the earlier versions are kept.` : `Uploaded '${name}'.`} ${scan === "clean" ? "Scanned: clean." : scan === "scan_failed" ? "The malware scan failed, and it's recorded so." : "Not scanned: this Mynt has no malware scanner set up."}`,
      });
    },
    false,
  );
}
