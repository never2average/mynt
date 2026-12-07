import { fromEntityOverview } from "@/lib/entities";
import { entityRead, NOT_FOUND, type EntityParams } from "@/lib/entities-server";
import { callStudioTool } from "@/lib/studio-server";
import { json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

// An entity's page (/settings/entities/<id>): its metadata card (facts, what you may do, its totals), its licences
// and members, and what this Mynt's drive takes (get_entity_overview). Mynt answers only someone who may see it.
export async function GET(_req: Request, { params }: EntityParams) {
  return entityRead(params, "loading an entity", async (mynt, entityId) => {
    const overview = fromEntityOverview(await callStudioTool(mynt, "get_entity_overview", { entity_id: entityId }));
    return overview ? json({ supported: true, overview }) : json(NOT_FOUND, 404);
  });
}
