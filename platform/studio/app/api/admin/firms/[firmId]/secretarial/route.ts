import { fromSecretarial } from "@/lib/entities";
import { hasTools, isUuid, UNSUPPORTED } from "@/lib/admin-routes";
import { callAdminTool } from "@/lib/studio-server";
import { asAdmin, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ firmId: string }> };

// Admin → Regulated firms → a firm's Secretarial tab: its secretarial calendar and totals by status, read-only
// (list_secretarial_obligations). Its corporate housekeeping, not its products' compliance.
export async function GET(_req: Request, { params }: Params) {
  const { firmId } = await params;
  if (!isUuid(firmId)) return json({ error: "bad_request" }, 400);
  return asAdmin("reading a firm's secretarial calendar", async (mynt, session) => {
    if (!(await hasTools(mynt, "list_secretarial_obligations"))) return json(UNSUPPORTED);
    const calendar = fromSecretarial(await callAdminTool(mynt, session, "list_secretarial_obligations", { entity_id: firmId }));
    return json({ supported: true, calendar: { ...calendar, write: false } });
  });
}
