// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useChat } from "@ai-sdk/react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import type { ChatTransport, UIMessage } from "ai";
import type { Session } from "@/lib/session-store";

// The builder chat's workflow commands: the slash menu (groups, argument hints, loose matching, highlighted letters,
// the empty state, the keys), the confirmation sheet a workflow opens before anything starts, the live timeline card
// of a run, the Activity tab's runs, and the route between them and Mynt. Mynt is a stand-in: nothing real starts.

const fake = {
  session: undefined as Session | undefined,
  tools: [] as { name: string }[],
  calls: [] as { name: string; args: Record<string, unknown> }[],
  run: null as Record<string, unknown> | null,
};
vi.mock("next/navigation", () => ({
  usePathname: () => "/app-1",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined, refresh: () => undefined }),
}));
vi.mock("@/lib/session", () => ({ currentSession: async () => fake.session, fromOwnOrigin: () => true, setSessionCookie: () => undefined }));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: fake.tools.map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } })) }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      fake.calls.push({ name, args });
      const ok = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
      switch (name) {
        case "whoami":
          return ok({ id: "u1", effective_roles: ["developer"] });
        case "list_my_apps":
          return ok([{ id: "a1", name: "Saver", status: "draft", stage: "staging", workspace_id: "w1", owner_id: "u1" }]);
        case "list_workflow_runs":
          return ok({ runs: fake.run ? [fake.run] : [], limits: { cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 200 }, available: true, can_start: true, can_start_managed: true, workspace_usage: { usd: 12.5, limit_usd: 200, month: "December 2026" } });
        case "get_workflow_run":
        case "stop_workflow_run":
          return ok(fake.run);
        case "start_workflow_run":
          return ok({ ...RUN, kind: args.kind, args: args.args ?? {}, status: "queued", steps: [] });
        default:
          return ok({ ok: true });
      }
    },
    close: async () => undefined,
  }),
}));

const { Thread } = await import("@/components/assistant-ui/thread");
const { builderCommands, MANAGER } = await import("@/app/(studio)/[projectId]/assistant");
const { WorkflowRunCard, WorkflowStartSheet, RiskDraftsSheet } = await import("@/components/workflow-run");
const { ActivityView } = await import("@/components/app-panel-tabs");
const { groupCommands, matchCommands, matchedLetters, typedCommand } = await import("@/lib/slash-commands");
const { runFrom, workflowsFrom, WORKFLOWS, WORKFLOW_KINDS } = await import("@/lib/workflows");
const { OPEN_PROMOTION_EVENT } = await import("@/components/promotion-view");
const { PUT_ONLINE_EVENT } = await import("@/components/hosting-control");
const route = await import("@/app/api/apps/[appId]/workflows/route");
const { HelpSheet, ResumeSheet, StopSheet } = await import("@/components/builder-chat-sheets");

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
  Element.prototype.scrollTo ??= function () {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  fake.session = { id: "s", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" }, roles: ["developer"], rolesAt: Date.now() } as Session;
  fake.tools = ["list_my_apps", "list_workflow_runs", "get_workflow_run", "start_workflow_run", "stop_workflow_run"].map((name) => ({ name }));
  fake.calls = [];
  fake.run = null;
});

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const BUILD = "22222222-2222-4222-8222-222222222222";
const REVIEW = "33333333-3333-4333-8333-333333333333";
const RUN = {
  id: RUN_ID,
  app_id: "a1",
  kind: "infosec-loop",
  title: "Infosec loop",
  args: {},
  status: "running",
  status_words: "Running",
  rounds: 1,
  max_rounds: 3,
  cap_usd: 40,
  spent_usd: 10.5,
  current_step: "Round 1: fix 2 verified finding(s)",
  end_reason: null,
  reason: null,
  next_action: null,
  output: null,
  judge: "Mynt's staging code review of the newest verified build",
  never: ["deploy or put anything online"],
  started_by: { id: "u1", name: "Ana" },
  created_at: "2026-12-03T10:00:00.000Z",
  finished_at: null,
  steps: [
    { seq: 1, kind: "review", title: "Staging code review of build 22222222", status: "passed", output: "Complete: 0 critical, 2 high", build_id: BUILD, review_id: REVIEW, cost_usd: 6.5 },
    { seq: 2, kind: "judge", title: "Mynt's judgement of the review", status: "done", output: "2 critical or high finding(s)", build_id: BUILD, review_id: REVIEW, cost_usd: null },
    { seq: 3, kind: "build", title: "Round 1: fix 2 verified finding(s)", status: "running", output: null, build_id: BUILD, review_id: null, cost_usd: 4 },
  ],
};

function fakeTransport(sent: string[]): ChatTransport<UIMessage> {
  return {
    sendMessages: async ({ messages }) => {
      sent.push(messages.at(-1)!.parts.map((p) => (p.type === "text" ? p.text : "")).join(""));
      return new ReadableStream({ start: (c) => c.close() });
    },
    reconnectToStream: async () => null,
  };
}
const go = () => ({ workflow: vi.fn(), ship: vi.fn(), stop: vi.fn(), clear: vi.fn(), resume: vi.fn(), help: vi.fn() });
function BuilderChat({ actions = go(), sent = [] }: { actions?: ReturnType<typeof go>; sent?: string[] }) {
  const [transport] = useState(() => fakeTransport(sent));
  const [id] = useState(() => `w-${Math.random()}`);
  const chat = useChat<UIMessage>({ id, transport });
  const runtime = useAISDKRuntime(chat);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread commands={builderCommands(actions)} roles={[MANAGER]} />
    </AssistantRuntimeProvider>
  );
}
const input = () => screen.getByRole("textbox", { name: "Message input" }) as HTMLTextAreaElement;
const type = async (text: string) => act(async () => void fireEvent.change(input(), { target: { value: text } }));
const press = async (key: string) => act(async () => void fireEvent.keyDown(input(), { key }));
const names = () => [...document.querySelectorAll("[data-slash-menu] [data-slash-command]")].map((r) => r.getAttribute("data-slash-command"));
const sel = () => document.querySelector('[data-slash-menu] [data-slash-command][aria-selected="true"]')?.getAttribute("data-slash-command");
const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));

describe("matching", () => {
  const commands = builderCommands(go());
  it("ignores dashes and case: /infosec finds /infosec-loop, /testloop finds /test-loop, best first", () => {
    expect(matchCommands(commands, "infosec")[0].name).toBe("infosec-loop");
    expect(matchCommands(commands, "testloop")[0].name).toBe("test-loop");
    expect(matchCommands(commands, "TEST-LOOP")[0].name).toBe("test-loop");
    expect(matchCommands(commands, "golive")[0].name).toBe("go-live");
    expect(matchCommands(commands, "xyz")).toEqual([]);
    // The letters that matched, in the name, for highlighting: one run across the dash.
    expect(matchedLetters("infosec-loop", "infosecl")).toEqual([0, 1, 2, 3, 4, 5, 6, 8]);
    expect(matchedLetters("go-live", "gl")).toEqual([0, 3]);
    expect(matchedLetters("go-live", "zz")).toBeNull();
  });
  it("groups as Workflows, Conversation, Help, the best match's group first", () => {
    expect(groupCommands(commands).map((g) => g.group)).toEqual(["Workflows", "Conversation", "Help"]);
    expect(groupCommands(matchCommands(commands, "pla")).map((g) => g.group)).toEqual(["Conversation", "Workflows"]);
  });
  it("reads a whole command typed with its argument", () => {
    expect(typedCommand(commands, "/test-loop sign-up")).toMatchObject({ command: { name: "test-loop" }, arg: "sign-up" });
    expect(typedCommand(commands, "/plan something")).toBeNull();
    expect(typedCommand(commands, "fix the header")).toBeNull();
  });
  it("lists every workflow Mynt has, each with Mynt's judge", () => {
    expect(WORKFLOWS.map((w) => w.kind)).toEqual([...WORKFLOW_KINDS]);
    expect(WORKFLOWS.filter((w) => w.managers).map((w) => w.kind)).toEqual(["infosec-loop", "secrets-sweep", "compliance-signoff", "go-live"]);
    for (const w of WORKFLOWS) expect(w.judge).toMatch(/Mynt/);
  });
});

describe("the slash menu in the builder chat", () => {
  it("shows three groups under their headings, each row /name, its argument hint and its one line", async () => {
    render(<BuilderChat />);
    await type("/");
    expect([...document.querySelectorAll("[data-slash-menu] [cmdk-group-heading]")].map((h) => h.textContent)).toEqual(["Workflows", "Conversation", "Help"]);
    const testLoop = document.querySelector('[data-slash-command="test-loop"]')!;
    expect(testLoop.querySelector("[data-slash-hint]")!.textContent).toBe("<area>");
    expect(testLoop.textContent).toBe("/test-loop <area> Write tests for an area until Mynt's tests check passes");
    expect(document.querySelector('[data-slash-command="disclosure-check"] [data-slash-hint]')!.textContent).toBe("[fix]");
    expect(document.querySelector('[data-slash-command="infosec-loop"] [data-slash-hint]')).toBeNull();
    // A fixed maximum height; the list scrolls inside.
    expect(document.querySelector("[data-slash-list]")!.className).toContain("max-h-72");
    expect(document.querySelector("[data-slash-list]")!.className).toContain("overflow-y-auto");
  });

  it("filters loosely and highlights the letters that matched", async () => {
    render(<BuilderChat />);
    await type("/infosec");
    expect(names()[0]).toBe("infosec-loop");
    const hits = [...document.querySelectorAll('[data-slash-command="infosec-loop"] [data-slash-match]')].map((x) => x.textContent).join("");
    expect(hits).toBe("infosec");
    await type("/testl");
    expect(names()[0]).toBe("test-loop");
    expect([...document.querySelectorAll('[data-slash-command="test-loop"] [data-slash-match]')].map((x) => x.textContent).join("")).toBe("testl");
  });

  it('says "No commands match" when nothing does, and Enter there sends nothing', async () => {
    const sent: string[] = [];
    render(<BuilderChat sent={sent} />);
    await type("/xyz");
    expect(document.querySelector("[data-slash-empty]")!.textContent).toBe('No commands match "/xyz"');
    expect(names()).toEqual([]);
    await press("Enter");
    await settle();
    expect(sent).toEqual([]);
    expect(document.querySelector("[data-slash-menu]")).toBeNull();
  });

  it("Up/Down move, Enter chooses, Tab chooses, Esc closes", async () => {
    const actions = go();
    render(<BuilderChat actions={actions} />);
    await type("/");
    expect(sel()).toBe("infosec-loop");
    await press("ArrowDown");
    expect(sel()).toBe("audit-fix");
    await press("ArrowUp");
    await press("ArrowUp");
    expect(sel()).toBe("help");
    await press("Enter");
    expect(actions.help).toHaveBeenCalledOnce();
    await type("/res");
    await press("Tab");
    expect(actions.resume).toHaveBeenCalledOnce();
    await type("/sto");
    await press("Escape");
    expect(document.querySelector("[data-slash-menu]")).toBeNull();
    expect(input().value).toBe("/sto");
    expect(actions.stop).not.toHaveBeenCalled();
  });
});

describe("the confirmation sheet", () => {
  const state = workflowsFrom({ runs: [], limits: { cap_usd: 40, max_rounds: 3, workspace_monthly_usd: 200 }, available: true, can_start: true, can_start_managed: true, workspace_usage: { usd: 12.5, limit_usd: 200, month: "December 2026" } });

  it("says what it will do, who judges, its cap and rounds, and what it will never do, before anything starts", async () => {
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, message: "/infosec-loop started. Mynt judges each round; the run shows in the chat as it goes." }), { status: 200 });
    });
    render(<WorkflowStartSheet appId="a1" kind="infosec-loop" state={state} onClose={() => undefined} />);
    const sheet = document.querySelector('[data-workflow-sheet="infosec-loop"]') as HTMLElement;
    expect(sheet.querySelector('[data-summary-row="judge"]')!.textContent).toContain("Mynt's staging code review");
    expect(sheet.querySelector('[data-summary-row="cap"]')!.textContent).toContain("Up to US$40.00");
    expect(sheet.querySelector('[data-summary-row="rounds"]')!.textContent).toContain("Up to 3 fix round(s); it stops early when a round makes no progress");
    expect(sheet.querySelector('[data-summary-row="month"]')!.textContent).toContain("US$12.50 of US$200.00");
    expect([...sheet.querySelectorAll("[data-workflow-never] li")].map((l) => l.textContent)).toEqual(["Deploy or put anything online", "Promote or demote the app", "Sign or approve anything", "Unpublish anything"]);
    expect(posted).toEqual([]);
    await act(async () => void fireEvent.click(within(sheet).getByRole("button", { name: "Start /infosec-loop" })));
    await settle();
    expect(posted).toEqual([{ action: "start", kind: "infosec-loop" }]);
    expect(sheet.querySelector("[data-workflow-result]")!.textContent).toMatch(/started/);
  });

  it("asks /test-loop for its area, /disclosure-check whether to fix; a member can't start an owners-only workflow", async () => {
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, message: "started" }), { status: 200 });
    });
    const { rerender } = render(<WorkflowStartSheet appId="a1" kind="test-loop" arg="" state={state} onClose={() => undefined} />);
    const start = () => screen.getByRole("button", { name: "Start /test-loop" }) as HTMLButtonElement;
    expect(start().disabled).toBe(true);
    expect(document.querySelector("[data-workflow-why]")!.textContent).toBe("Name the area to write tests for.");
    await act(async () => void fireEvent.change(document.querySelector("[data-workflow-area]")!, { target: { value: "sign-up" } }));
    await act(async () => void fireEvent.click(start()));
    await settle();
    expect(posted).toEqual([{ action: "start", kind: "test-loop", args: { area: "sign-up" } }]);

    rerender(<WorkflowStartSheet appId="a1" kind="disclosure-check" arg="fix" state={state} onClose={() => undefined} />);
    expect((document.querySelector("[data-workflow-fix]") as HTMLInputElement).checked).toBe(true);
    expect(document.querySelector('[data-summary-row="rounds"]')!.textContent).toContain("Up to 1 fix round(s)");

    rerender(<WorkflowStartSheet appId="a1" kind="go-live" state={{ ...state, canStartManaged: false }} onClose={() => undefined} />);
    expect((screen.getByRole("button", { name: "Start /go-live" }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector("[data-workflow-why]")!.textContent).toBe("Only the workspace's owners and admins start this one. Ask one of them.");
  });
});

describe("the run's timeline card", () => {
  it("shows each step with its status and links, spend against the cap, rounds, and Stop run", () => {
    const run = runFrom(RUN)!;
    const stop = vi.fn();
    render(<WorkflowRunCard run={run} appId="a1" onStop={stop} />);
    const card = document.querySelector(`[data-workflow-card="${RUN_ID}"]`) as HTMLElement;
    expect(card.querySelector("[data-workflow-badge]")!.textContent).toBe("Running");
    expect(card.querySelector("[data-workflow-spend]")!.textContent).toBe("US$10.50 of US$40.00 · round 1 of 3");
    expect([...card.querySelectorAll("[data-workflow-step]")].map((s) => [s.getAttribute("data-workflow-step"), s.getAttribute("data-step-status")])).toEqual([
      ["review", "passed"],
      ["judge", "done"],
      ["build", "running"],
    ]);
    expect(card.querySelector("[data-step-build]")!.getAttribute("href")).toBe(`/a1/${BUILD}`);
    expect(card.querySelector("[data-step-review]")!.textContent).toBe("Review 33333333");
    fireEvent.click(within(card).getByRole("button", { name: "Stop run" }));
    expect(stop).toHaveBeenCalledOnce();
  });

  it("never shows an unmeasured spend as 0", () => {
    render(<WorkflowRunCard run={runFrom({ ...RUN, spent_usd: null })!} appId="a1" />);
    expect(document.querySelector("[data-workflow-spend]")!.textContent).toBe("Not measured of US$40.00 · round 1 of 3");
  });

  it("waiting for a person: the exact next labelled action, which opens the top bar's sheet; never done by the run", async () => {
    const asked: unknown[] = [];
    const listen = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_PROMOTION_EVENT, listen);
    render(<WorkflowRunCard run={runFrom({ ...RUN, kind: "go-live", status: "waiting_for_person", reason: "Every Staging check passes. Next: Move to staging", next_action: { label: "Move to staging", action: "promote_app", to_stage: "staging", tab: null, who: "owner_or_admin", why: "Every Staging check passes" } })!} appId="a1" onStop={() => undefined} />);
    expect(document.querySelector("[data-workflow-badge]")!.textContent).toBe("Waiting for you");
    const next = screen.getByRole("button", { name: "Move to staging" });
    expect(next.getAttribute("data-workflow-next")).toBe("promote_app");
    fireEvent.click(next);
    window.removeEventListener(OPEN_PROMOTION_EVENT, listen);
    expect(asked).toEqual([{ appId: "a1" }]);
    expect(document.body.textContent).toContain("An owner or admin of the workspace does this");
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
  });

  it("an incident's fix is put online by a person: Put online opens the top bar's sheet", () => {
    const asked: unknown[] = [];
    const listen = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener(PUT_ONLINE_EVENT, listen);
    render(<WorkflowRunCard run={runFrom({ ...RUN, kind: "incident", status: "succeeded", reason: "Nothing was deployed", next_action: { label: "Put online", action: "deploy_app", who: "owner_or_admin", why: "the fix" } })!} appId="a1" />);
    fireEvent.click(screen.getByRole("button", { name: "Put online" }));
    window.removeEventListener(PUT_ONLINE_EVENT, listen);
    expect(asked).toEqual([{ projectId: "a1" }]);
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
  });

  it("risk drafts are added only when a person presses Add to register", async () => {
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      posted.push([url, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify({ ok: true, message: "Risk added." }), { status: 200 });
    });
    const drafts = [{ title: "Rate shown without APY basis", category: "conduct", likelihood: 3, impact: 4, description: "web/Offer.tsx", mitigation: "Show the basis" }];
    render(<RiskDraftsSheet appId="a1" drafts={drafts} open onClose={() => undefined} />);
    expect(posted).toEqual([]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Add to register" })));
    await settle();
    expect(posted).toEqual([["/api/apps/a1/risks", { action: "add", title: "Rate shown without APY basis", category: "conduct", likelihood: 3, impact: 4, description: "web/Offer.tsx", mitigation: "Show the basis" }]]);
  });
});

describe("the Activity tab", () => {
  it("lists the app's workflow runs, a waiting one with its next action; Not available yet without Mynt's runs", () => {
    const runs = [runFrom({ ...RUN, status: "waiting_for_person", next_action: { label: "Put online", action: "deploy_app", who: "owner_or_admin", why: "" } })!];
    const { rerender } = render(<ActivityView data={{ available: true, builds: [], events: [], eventsReason: null, workflows: runs }} />);
    const row = document.querySelector(`[data-workflow-run="${RUN_ID}"]`)!;
    expect(row.textContent).toContain("/infosec-loop");
    expect(row.textContent).toContain("Waiting for you: Put online");
    expect(row.textContent).toContain("1 of 3");
    expect(row.textContent).toContain("US$10.50 of US$40.00");
    rerender(<ActivityView data={{ available: true, builds: [], events: [], eventsReason: null, workflows: null }} />);
    expect(document.querySelector("#app-workflow-runs")?.textContent ?? document.body.textContent).toContain("Not available yet.");
  });
});

describe("the workflows route", () => {
  const req = (path: string, method = "GET", body?: unknown) => new Request(`http://localhost:3000${path}`, body === undefined ? { method } : { method, headers: { origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify(body) });
  const app = (appId: string) => ({ params: Promise.resolve({ appId }) });

  it("reads the app's runs and limits; says so when Mynt has no workflow runs", async () => {
    fake.run = RUN;
    const body = await (await route.GET(req("/api/apps/a1/workflows"), app("a1"))).json();
    expect(body.limits).toEqual({ capUsd: 40, maxRounds: 3, workspaceMonthlyUsd: 200 });
    expect(body.runs[0]).toMatchObject({ id: RUN_ID, kind: "infosec-loop", spentUsd: 10.5 });
    expect(fake.calls.find((c) => c.name === "list_workflow_runs")!.args).toEqual({ app_id: "a1" });
    fake.tools = [{ name: "list_my_apps" }];
    const none = await route.GET(req("/api/apps/a1/workflows"), app("a1"));
    expect(none.status).toBe(501);
    expect((await none.json()).message).toBe("Workflow runs aren't available on this Mynt yet.");
  });

  it("starts a run with its kind and arguments, and stops only this app's run", async () => {
    const started = await (await route.POST(req("/api/apps/a1/workflows", "POST", { action: "start", kind: "test-loop", args: { area: "sign-up" } }), app("a1"))).json();
    expect(fake.calls.find((c) => c.name === "start_workflow_run")!.args).toEqual({ app_id: "a1", kind: "test-loop", args: { area: "sign-up" } });
    expect(started.run.kind).toBe("test-loop");
    expect((await route.POST(req("/api/apps/a1/workflows", "POST", { action: "start", kind: "deploy" }), app("a1"))).status).toBe(400);
    fake.run = { ...RUN, app_id: "other" };
    expect((await route.POST(req("/api/apps/a1/workflows", "POST", { action: "stop", id: RUN_ID }), app("a1"))).status).toBe(404);
    expect(fake.calls.some((c) => c.name === "stop_workflow_run")).toBe(false);
    fake.run = RUN;
    expect((await route.POST(req("/api/apps/a1/workflows", "POST", { action: "stop", id: RUN_ID }), app("a1"))).status).toBe(200);
    expect(fake.calls.filter((c) => c.name === "stop_workflow_run")).toHaveLength(1);
  });
});

describe("the conversation and help sheets", () => {
  it("/help lists every command under its group, with its argument and what it does", () => {
    render(<HelpSheet open onClose={() => undefined} commands={builderCommands(go())} />);
    expect([...document.querySelectorAll("[data-help-group]")].map((g) => g.getAttribute("data-help-group"))).toEqual(["Workflows", "Conversation", "Help"]);
    expect(document.querySelector('[data-help-command="test-loop"]')!.textContent).toBe("/test-loop <area>Write tests for an area until Mynt's tests check passes");
    expect(document.querySelectorAll("[data-help-command]")).toHaveLength(16);
  });

  it("/resume lists the app's earlier conversations, each with Open", () => {
    const opened: string[] = [];
    const conversations = [
      { id: "b2", title: "Add a card screen", status: "succeeded", phaseMessage: null, previewUrl: null, createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z" },
      { id: "b1", title: "Fix the ledger sync", status: "failed", phaseMessage: null, previewUrl: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
    ];
    render(<ResumeSheet open onClose={() => undefined} conversations={conversations} current="b2" onOpen={(id) => opened.push(id)} />);
    expect(within(document.querySelector('[data-resume-conversation="b2"]') as HTMLElement).queryByRole("button")).toBeNull();
    fireEvent.click(within(document.querySelector('[data-resume-conversation="b1"]') as HTMLElement).getByRole("button", { name: "Open" }));
    expect(opened).toEqual(["b1"]);
  });

  it("/stop offers Stop run for a run; a build is never stopped from the studio on its own", async () => {
    function WithRuntime({ children }: { children: React.ReactNode }) {
      const [transport] = useState(() => fakeTransport([]));
      const chat = useChat<UIMessage>({ id: "stop-sheet", transport });
      return <AssistantRuntimeProvider runtime={useAISDKRuntime(chat)}>{children}</AssistantRuntimeProvider>;
    }
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      posted.push([url, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify({ ok: true, message: "Run stopped." }), { status: 200 });
    });
    const { rerender } = render(
      <WithRuntime>
        <StopSheet open onClose={() => undefined} projectId="a1" build={{ buildId: BUILD, status: "coding", session: false, finishing: false }} run={runFrom(RUN)} />
      </WithRuntime>,
    );
    expect(screen.queryByRole("button", { name: "Stop build" })).toBeNull();
    expect(document.querySelector('[data-stop-item="build"]')!.textContent).toContain("Stopping the run below stops this build with it.");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Stop run" })));
    await settle();
    expect(posted).toEqual([["/api/apps/a1/workflows", { action: "stop", id: RUN_ID }]]);
    rerender(
      <WithRuntime>
        <StopSheet open onClose={() => undefined} projectId="a1" build={{ buildId: BUILD, status: "coding", session: false, finishing: false }} run={null} />
      </WithRuntime>,
    );
    expect(document.querySelector('[data-stop-item="build"]')!.textContent).toContain("Mynt Studio doesn't stop builds");
  });
});
