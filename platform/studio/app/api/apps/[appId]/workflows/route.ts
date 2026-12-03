import { z } from "zod";
import { panelApp } from "@/lib/app-panel-server";
import { fromOwnOrigin } from "@/lib/session";
import { callStudioTool, listMyntTools } from "@/lib/studio-server";
import { asDeveloper, json } from "@/lib/studio-route";
import { NO_WORKFLOWS_YET, runFrom, workflowInfo, workflowsFrom, WORKFLOW_KINDS } from "@/lib/workflows";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ appId: string }> };
const APP_ID = /^[A-Za-z0-9_-]{1,200}$/;
const uuid = z.string().uuid();

// An app's (or a service's) workflow runs: the builder chat's run card, the confirmation sheet and the Activity tab.
// GET: the app's runs, the workflows with the limits in force, and whether this person may start them; GET ?id=<run>:
// one run. POST: start one ({ action: "start", kind, args }: the confirmation sheet's labelled Start) or stop one
// ({ action: "stop", id }: Stop run). Same origin and a signed-in developer only; the app must be one Mynt lists as
// theirs, the run must be this app's, and Mynt checks the rest again (who may start which workflow, one at a time,
// the workspace's monthly limit), its refusal coming back as the message.
const Change = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), kind: z.enum(WORKFLOW_KINDS), args: z.object({ area: z.string().trim().min(2).max(200).optional(), fix: z.boolean().optional() }).strict().optional() }).strict(),
  z.object({ action: z.literal("stop"), id: uuid }).strict(),
]);

export async function GET(req: Request, { params }: Params) {
  const { appId } = await params;
  const raw = new URL(req.url).searchParams.get("id");
  const id = raw === null ? null : uuid.safeParse(raw);
  if (!APP_ID.test(appId) || (id && !id.success)) return json({ error: "bad_request" }, 400);
  return asDeveloper("reading workflow runs", async (mynt) => {
    if (!(await listMyntTools(mynt)).some((t) => t.name === "list_workflow_runs")) return json({ error: "unsupported", message: NO_WORKFLOWS_YET }, 501);
    const app = await panelApp(mynt, appId);
    if (!app) return json({ error: "not_found", message: "That app isn't one of yours." }, 404);
    if (id?.success) {
      const run = runFrom(await callStudioTool(mynt, "get_workflow_run", { id: id.data }));
      if (!run || run.appId !== app.id) return json({ error: "not_found", message: "That run isn't this app's." }, 404);
      return json({ run });
    }
    return json(workflowsFrom(await callStudioTool(mynt, "list_workflow_runs", { app_id: app.id })));
  });
}

export async function POST(req: Request, { params }: Params) {
  if (!fromOwnOrigin(req)) return json({ error: "forbidden" }, 403);
  const { appId } = await params;
  if (!APP_ID.test(appId)) return json({ error: "bad_request" }, 400);
  const parsed = Change.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return json({ error: "bad_request", message: "That isn't a change this takes." }, 400);
  const change = parsed.data;
  return asDeveloper(change.action === "start" ? "starting a workflow run" : "stopping a workflow run", async (mynt) => {
    if (!(await listMyntTools(mynt)).some((t) => t.name === (change.action === "start" ? "start_workflow_run" : "stop_workflow_run"))) return json({ error: "unsupported", message: NO_WORKFLOWS_YET }, 501);
    const app = await panelApp(mynt, appId);
    if (!app) return json({ error: "not_found", message: "That app isn't one of yours." }, 404);
    if (change.action === "start") {
      const run = runFrom(await callStudioTool(mynt, "start_workflow_run", { app_id: app.id, kind: change.kind, ...(change.args ? { args: change.args } : {}) }));
      return json({ ok: true, message: `/${change.kind} started. Mynt judges each round; the run shows in the chat as it goes.`, run, title: workflowInfo(change.kind)?.title ?? change.kind });
    }
    const current = runFrom(await callStudioTool(mynt, "get_workflow_run", { id: change.id }));
    if (!current || current.appId !== app.id) return json({ error: "not_found", message: "That run isn't this app's." }, 404);
    const run = runFrom(await callStudioTool(mynt, "stop_workflow_run", { id: change.id }));
    return json({ ok: true, message: "Run stopped, with the build or review it had under way. What it found and spent so far is kept.", run });
  });
}
