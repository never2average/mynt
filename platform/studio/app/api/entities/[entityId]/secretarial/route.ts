import { z } from "zod";
import { FREQUENCIES, fromObligationTypes, fromSecretarial } from "@/lib/entities";
import { entityRead, entityWrite, invalid, type EntityParams } from "@/lib/entities-server";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

// GET: the entity's secretarial calendar (list_secretarial_obligations), with Mynt's catalogue of obligation types for
// Add obligation. Its corporate housekeeping only: its products' compliance stays on the products and Licences.
export async function GET(_req: Request, { params }: EntityParams) {
  return entityRead(params, "loading an entity's secretarial calendar", async (mynt, entityId) => {
    const calendar = fromSecretarial(await callStudioTool(mynt, "list_secretarial_obligations", { entity_id: entityId }));
    const types = fromObligationTypes(await callStudioTool(mynt, "list_secretarial_obligation_types", {}));
    return json({ supported: true, calendar, types });
  });
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD");
const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().max(max);
const Action = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("add"),
      type_id: z.string().regex(/^[a-z][a-z0-9_]{2,60}$/, "Choose a type."),
      title: z.string().trim().min(3).max(200).optional(),
      authority: text(200).optional(),
      jurisdiction: text(100).optional(),
      frequency: z.enum(FREQUENCIES).optional(),
      due_rule: text(500).optional(),
      next_due: day.optional(),
      responsible_user_id: uuid.optional(),
      notes: text(2000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("update"),
      obligation_id: uuid,
      title: z.string().trim().min(3).max(200).optional(),
      authority: text(200).nullable().optional(),
      jurisdiction: text(100).nullable().optional(),
      frequency: z.enum(FREQUENCIES).optional(),
      due_rule: text(500).nullable().optional(),
      next_due: day.nullable().optional(),
      responsible_user_id: uuid.nullable().optional(),
      notes: text(2000).nullable().optional(),
      not_applicable: z.boolean().optional(),
      retire: z.boolean().optional(),
    })
    .strict(),
  z.object({ action: z.literal("done"), obligation_id: uuid, done_on: day.optional(), evidence_file_ids: z.array(uuid).max(20).optional(), note: text(2000).optional(), next_due: day.nullable().optional() }).strict(),
]);

// POST: Add obligation, Change obligation (or mark it not applicable, or remove it from the calendar) and Mark done
// with evidence: each a labelled action's sheet. Mynt checks who keeps the calendar and that the evidence is the
// entity's own.
export async function POST(req: Request, { params }: EntityParams) {
  return entityWrite(req, params, "changing an entity's secretarial calendar", async (mynt, entity_id, body) => {
    const p = Action.safeParse(body);
    if (!p.success) return invalid(p.error.issues[0]?.message ?? "That isn't a change this takes.");
    const { action, ...args } = p.data;
    if (action === "add") {
      const r = (await callStudioTool(mynt, "add_secretarial_obligation", { entity_id, ...args })) as { obligation?: { id?: unknown } } | null;
      // The new obligation's id: the drawer shades its row in the calendar behind it.
      const id = typeof r?.obligation?.id === "string" ? r.obligation.id : null;
      return json({ ok: true, id, message: "Added to the calendar." });
    }
    if (action === "update") {
      await callStudioTool(mynt, "update_secretarial_obligation", { entity_id, ...args });
      return json({ ok: true, message: "retire" in args && args.retire ? "Removed from the calendar; its history stays." : "Saved." });
    }
    await callStudioTool(mynt, "mark_secretarial_obligation_done", { entity_id, ...args });
    return json({ ok: true, message: "Marked done. Its next due date moved on by its frequency." });
  });
}
