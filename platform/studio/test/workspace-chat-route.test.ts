import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/lib/session-store";

// The builder chat on a Mynt with app workspaces: each message is the next turn of the app's conversation, streamed
// from get_workspace_activity until the agent has answered.
const WS_TOOLS = ["send_workspace_message", "get_workspace_activity", "get_app_workspace", "ship_workspace", "stop_workspace_turn", "list_workspace_conversations", "new_workspace_conversation", "resume_workspace_conversation"];
const fake = {
  session: undefined as Session | undefined,
  tools: [] as { name: string; inputSchema?: unknown }[],
  calls: [] as { name: string; args: Record<string, unknown> }[],
  activity: [] as unknown[],
  workspace: null as Record<string, unknown> | null,
  sendReply: null as Record<string, unknown> | null,
  probe: null as Record<string, unknown> | null, // get_workspace_activity with limit 1 (the page's conversation)
};

vi.mock("@/lib/session", () => ({
  currentSession: async () => fake.session,
  fromOwnOrigin: (req: Request) => {
    const o = req.headers.get("origin");
    return o === null || o === "http://localhost:3000";
  },
}));
vi.mock("@/lib/session-store", () => ({
  sessionStore: () => ({
    save: async () => true,
    claim: async () => async () => undefined,
  }),
}));
vi.mock("@/lib/mynt-client", () => {
  class NotSignedInError extends Error {}
  class NotAllowedError extends Error {}
  return {
    NotSignedInError,
    NotAllowedError,
    connectMynt: async () => ({ listTools: async () => ({ tools: fake.tools }), close: async () => undefined }),
    callMyntTool: async (_client: unknown, name: string, args: Record<string, unknown>) => {
      fake.calls.push({ name, args });
      const reply = (data: unknown) => ({ isError: false, text: JSON.stringify(data) });
      switch (name) {
        case "whoami":
          return reply({ id: "u1", effective_roles: ["developer"] });
        case "get_app_workspace":
          return reply(fake.workspace ?? { state: "none", label: "Not started", conversation: null });
        case "send_workspace_message":
          return reply(fake.sendReply);
        case "get_workspace_activity": {
          if (args.limit === 1) return fake.probe ? reply(fake.probe) : { isError: true, text: JSON.stringify({ error: "No conversation of yours" }) };
          const next = fake.activity.shift();
          return reply(next ?? { app_id: "app1", turn: null, queued: 0, activity: [], cursor: args.after ?? 0, first_seq: 1, workspace: { state: "warm", label: "Warm" } });
        }
        case "start_build":
        case "steer_build":
          return { isError: true, text: JSON.stringify({ error: "the workspace chat never starts builds" }) };
        default:
          return { isError: true, text: JSON.stringify({ error: `unexpected ${name}` }) };
      }
    },
  };
});

const { GET, POST } = await import("@/app/api/chat/route");

const post = (body: unknown) => POST(new Request("http://localhost:3000/api/chat", { method: "POST", headers: { origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify(body) }));
const userMessage = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });
async function chunks(res: Response): Promise<Record<string, unknown>[]> {
  return (await res.text())
    .split("\n")
    .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
    .map((l) => JSON.parse(l.slice(6)));
}

beforeEach(() => {
  fake.session = { id: "s", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" } } as Session;
  fake.tools = WS_TOOLS.map((name) => ({ name, inputSchema: { type: "object", properties: name === "get_workspace_activity" ? { text_deltas: {}, reasoning: {} } : {} } }));
  fake.calls = [];
  fake.activity = [];
  fake.workspace = null;
  fake.probe = null;
  fake.sendReply = { conversation_id: "conv1", turn_id: "t1", steered: false, workspace: { state: "warm", label: "Warm", conversation: { id: "conv1" } } };
});

describe("/api/chat on app workspaces", () => {
  it("sends the message as the next turn of the page's conversation and streams the agent's answer", async () => {
    fake.probe = { app_id: "app1", last_seq: 12, activity: [] };
    fake.activity = [
      { app_id: "app1", turn: { id: "t1", status: "running" }, activity: [{ seq: 13, type: "user", summary: "Add a chart" }, { seq: 14, type: "tool_use", summary: 'Bash {"command":"npm test"}' }], cursor: 14, first_seq: 1, workspace: { state: "warm", label: "Warm", preview_url: "https://p.example" } },
      { app_id: "app1", turn: null, activity: [{ seq: 15, type: "message", summary: "Added the chart" }], cursor: 15, first_seq: 1, workspace: { state: "warm", label: "Warm" } },
    ];
    const out = await chunks(await post({ projectId: "app1", conversationId: "conv1", messages: [userMessage("Add a chart")] }));
    expect(fake.calls.find((c) => c.name === "send_workspace_message")?.args).toEqual({ app_id: "app1", message: "Add a chart", conversation_id: "conv1" });
    expect(fake.calls.some((c) => c.name === "start_build" || c.name === "steer_build")).toBe(false);
    // Followed from what the conversation held before the message.
    expect(fake.calls.filter((c) => c.name === "get_workspace_activity" && c.args.limit === 200)[0].args).toEqual({ conversation_id: "conv1", limit: 200, after: 12, text_deltas: true, reasoning: true });
    expect(out).toContainEqual(expect.objectContaining({ type: "data-conversation", data: expect.objectContaining({ conversationId: "conv1" }) }));
    expect(out).toContainEqual(expect.objectContaining({ type: "data-workspace", data: expect.objectContaining({ label: "Warm", previewUrl: "https://p.example" }) }));
    expect(out).toContainEqual(expect.objectContaining({ type: "tool-input-available", toolName: "bashTool" }));
    const texts = out.filter((c) => c.type === "text-delta").map((c) => c.delta as string);
    expect(texts).toContain("Added the chart");
    expect(texts.some((t) => t.includes("Add a chart"))).toBe(false); // the developer's own message isn't echoed
    expect(texts.some((t) => t.includes("waiting for your next message"))).toBe(true);
  }, 20_000);

  it("on an old build's page (or a new app), it goes to the workspace's current conversation and says when the workspace is coming up", async () => {
    fake.workspace = { state: "paused", label: "Paused", conversation: { id: "conv1" } };
    fake.probe = null; // "build-9" isn't a conversation
    fake.sendReply = { conversation_id: "conv1", turn_id: "t2", steered: false, workspace: { state: "resuming", label: "Restoring", conversation: { id: "conv1" } } };
    fake.activity = [{ app_id: "app1", turn: null, activity: [{ seq: 3, type: "workspace", summary: "Resuming the paused workspace" }, { seq: 4, type: "message", summary: "Done" }], cursor: 4, first_seq: 1, workspace: { state: "warm", label: "Warm" } }];
    const out = await chunks(await post({ projectId: "app1", conversationId: "build-9", messages: [userMessage("Carry on with the form")] }));
    expect(fake.calls.find((c) => c.name === "send_workspace_message")?.args).toEqual({ app_id: "app1", message: "Carry on with the form" });
    const texts = out.filter((c) => c.type === "text-delta").map((c) => c.delta as string);
    expect(texts[0]).toMatch(/Restoring the workspace/);
    expect(texts).toContain("_Resuming the paused workspace_");
  }, 20_000);

  it("hands a ship over to the build's verification", async () => {
    fake.probe = { app_id: "app1", last_seq: 1 };
    fake.activity = [{ app_id: "app1", turn: null, ship: { build_id: "b1", status: "verifying" }, activity: [{ seq: 2, type: "ship", summary: "b1 verifying" }], cursor: 2, first_seq: 1, workspace: { state: "warm", label: "Warm" } }];
    const out = await chunks(await post({ projectId: "app1", conversationId: "conv1", messages: [userMessage("ship it please")] }));
    expect(out).toContainEqual(expect.objectContaining({ type: "data-follow", data: { buildId: "b1", after: null } }));
    expect(out.filter((c) => c.type === "text-delta").map((c) => c.delta)).toContain("_Ship: Mynt is verifying it in a clean sandbox (build b1)._");
  });

  it("follows a conversation on (GET) while a turn is open, and answers 204 when there's nothing to follow", async () => {
    fake.probe = { app_id: "app1", last_seq: 5, turn: null, queued: 0 };
    let res = await GET(new Request("http://localhost:3000/api/chat?projectId=app1&conversationId=conv1"));
    expect(res.status).toBe(204);
    fake.probe = { app_id: "other", last_seq: 5 };
    res = await GET(new Request("http://localhost:3000/api/chat?projectId=app1&conversationId=conv1"));
    expect(res.status).toBe(404);
    fake.probe = { app_id: "app1", last_seq: 5, turn: { id: "t", status: "running" } };
    fake.activity = [{ app_id: "app1", turn: null, activity: [{ seq: 6, type: "message", summary: "Finished" }], cursor: 6, workspace: { state: "warm", label: "Warm" } }];
    res = await GET(new Request("http://localhost:3000/api/chat?projectId=app1&conversationId=conv1&shipping=1"));
    const out = await chunks(res);
    const texts = out.filter((c) => c.type === "text-delta").map((c) => c.delta as string);
    expect(texts[0]).toMatch(/^_Shipping:/);
    expect(texts).toContain("Finished");
    expect(fake.calls.filter((c) => c.name === "get_workspace_activity" && c.args.limit === 200)[0].args.after).toBe(5);
  }, 20_000);

  it("refuses an empty message without sending anything", async () => {
    const out = await chunks(await post({ projectId: "app1", conversationId: null, messages: [userMessage("   ")] }));
    expect(out.filter((c) => c.type === "text-delta").map((c) => c.delta)).toEqual(["Type a message first."]);
    expect(fake.calls.some((c) => c.name === "send_workspace_message")).toBe(false);
  });
});
