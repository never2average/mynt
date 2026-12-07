// What the entity routes share (app/api/workspaces/[workspaceId]/entities, app/api/entities/*): each runs as the
// signed-in developer, takes only ids that are ids, sends Mynt only STUDIO_TOOLS calls (lib/studio-tools.ts), and a
// write must come from the studio's own page. Mynt decides per entity who reads and who writes (core/src/entity-drive.ts)
// and its refusals are passed on in its words; nothing here widens what Mynt allows.
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { NextResponse } from "next/server";
import { isUuid } from "./entities";
import { fromOwnOrigin } from "./session";
import { listMyntTools } from "./studio-server";
import { asDeveloper, json } from "./studio-route";

export type EntityParams = { params: Promise<{ entityId: string }> };
export const NOT_FOUND = { error: "not_found", message: "That entity isn't one you can see." } as const;
export const UNSUPPORTED = { error: "unsupported", message: "Legal entities' documents come with Mynt's next update." } as const;
export const invalid = (message: string) => json({ error: "bad_request", message }, 400);

/** Whether this Mynt has the entity tools yet (an older server doesn't). */
export async function hasEntityTools(mynt: Client): Promise<boolean> {
  return (await listMyntTools(mynt)).some((t) => t.name === "get_entity_overview");
}

/** A read about one entity: its id checked, then Mynt asked as the signed-in developer. */
export async function entityRead(params: EntityParams["params"], what: string, handle: (mynt: Client, entityId: string) => Promise<NextResponse>) {
  const { entityId } = await params;
  if (!isUuid(entityId)) return json(NOT_FOUND, 404);
  return asDeveloper(what, async (mynt) => ((await hasEntityTools(mynt)) ? handle(mynt, entityId) : json({ supported: false, ...UNSUPPORTED })));
}

/** A change to one entity's records: from the studio's own page only, with a JSON body (`jsonBody` false: the route
 * reads its own body, an upload's form, which is read before Mynt is asked anything). */
export async function entityWrite(req: Request, params: EntityParams["params"], what: string, handle: (mynt: Client, entityId: string, body: unknown) => Promise<NextResponse>, jsonBody = true) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const { entityId } = await params;
  if (!isUuid(entityId)) return json(NOT_FOUND, 404);
  const body = jsonBody ? await req.json().catch(() => null) : null;
  return asDeveloper(what, async (mynt) => ((await hasEntityTools(mynt)) ? handle(mynt, entityId, body) : json(UNSUPPORTED, 501)));
}
