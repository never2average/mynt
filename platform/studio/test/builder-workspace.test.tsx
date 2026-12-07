// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { UIMessage } from "ai";

// The builder chat on an app's workspace: the workspace's state above the composer, Stop for the turn under way, Ship
// through the workspace, and /clear and /resume.

vi.mock("next/navigation", () => ({
  usePathname: () => "/app-1/conv-1",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined, refresh: () => undefined }),
}));
configure({ asyncUtilTimeout: 5000 });
vi.setConfig({ testTimeout: 20_000 });

const { Assistant, CLEAR_EVENT, RESUME_EVENT, SHIP_EVENT } = await import("@/app/(studio)/[projectId]/assistant");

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

function sse(chunks: Record<string, unknown>[]) {
  const body = [{ type: "start" }, ...chunks, { type: "finish" }].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

const WARM = {
  state: "warm",
  label: "Warm",
  preview_url: "https://p.example",
  conversation: { id: "conv-1" },
  turn: { id: "t1", conversation_id: "conv-1", status: "running", kind: "message", stopping: false },
  ship: null,
  idle: { pauses_at: null, host_can_pause: true },
};

function studio(workspace: Record<string, unknown> = WARM, extra: Record<string, (body: unknown) => Response> = {}) {
  const asked: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      asked.push({ method, url, body });
      if (url.startsWith("/api/app-workspaces/app-1?conversations=1"))
        return json({ workspace, conversations: [{ id: "conv-1", title: "The form", turns: 3, resumable: true, current: true, updated_at: "" }, { id: "conv-0", title: "The README", turns: 2, resumable: true, current: false, updated_at: "" }] });
      if (url.startsWith("/api/app-workspaces/app-1") && method === "GET") return json({ workspace });
      if (url.startsWith("/api/app-workspaces/app-1") && method === "POST") return (extra[(body as { action: string }).action] ?? (() => json({ ok: true })))(body);
      return method === "POST" ? sse([]) : new Response(null, { status: 204 });
    }),
  );
  return asked;
}
const history: UIMessage[] = [{ id: "h0", role: "user", parts: [{ type: "text", text: "Build a savings goal tracker" }] }];

describe("the builder chat on an app's workspace", () => {
  it("shows the workspace's state and preview, offers Stop for the turn under way, and stops it", async () => {
    const asked = studio();
    const previews: (string | null)[] = [];
    window.addEventListener("mynt:workspace-state", (e) => previews.push((e as CustomEvent<{ previewUrl: string | null }>).detail.previewUrl));
    render(<Assistant initialMessages={history} workspace selectedProjectId="app-1" selectedConversationId="conv-1" />);
    expect(await screen.findByText("Workspace: Warm")).toBeTruthy();
    await waitFor(() => expect(previews).toContain("https://p.example"));
    const stop = await screen.findByRole("button", { name: /Stop/ });
    await act(async () => {
      fireEvent.click(stop);
    });
    await waitFor(() => expect(asked.find((a) => a.method === "POST" && a.url === "/api/app-workspaces/app-1")?.body).toEqual({ action: "stop" }));
  });

  it("Ship ships the workspace's work, then follows the conversation (and its verification)", async () => {
    const asked = studio({ ...WARM, turn: null });
    render(<Assistant initialMessages={history} workspace selectedProjectId="app-1" selectedConversationId="conv-1" />);
    expect(await screen.findByText("Workspace: Warm")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SHIP_EVENT, { detail: { projectId: "app-1" } }));
    });
    await waitFor(() => expect(asked.find((a) => a.method === "POST" && a.url === "/api/app-workspaces/app-1")?.body).toEqual({ action: "ship" }));
    await waitFor(() => expect(asked.some((a) => a.url === "/api/chat?projectId=app-1&conversationId=conv-1&shipping=1")).toBe(true));
    expect(asked.some((a) => a.url.includes("/finish"))).toBe(false);
  });

  it("/clear starts a new conversation and opens it; /resume lists the conversations and reopens one", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, origin: "http://localhost:3000" });
    const asked = studio({ ...WARM, turn: null }, {
      new_conversation: () => json({ ok: true, conversation_id: "conv-2" }),
      resume_conversation: () => json({ ok: true, conversation_id: "conv-0", resumable: true }),
    });
    render(<Assistant initialMessages={history} workspace selectedProjectId="app-1" selectedConversationId="conv-1" />);
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CLEAR_EVENT, { detail: { projectId: "app-1" } }));
    });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/app-1/conv-2"));
    await act(async () => {
      window.dispatchEvent(new CustomEvent(RESUME_EVENT, { detail: { projectId: "app-1" } }));
    });
    const older = await screen.findByRole("button", { name: /The README/ });
    expect((screen.getByRole("button", { name: /The form/ }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(older);
    });
    await waitFor(() => expect(asked.find((a) => a.method === "POST" && (a.body as { action?: string })?.action === "resume_conversation")?.body).toEqual({ action: "resume_conversation", conversationId: "conv-0" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/app-1/conv-0"));
  });

  it("says when the workspace is paused, and what the next message does", async () => {
    studio({ ...WARM, state: "paused", label: "Paused", turn: null, idle: { deletes_at: new Date(Date.now() + 5 * 3600_000).toISOString(), host_can_pause: true } });
    render(<Assistant initialMessages={history} workspace selectedProjectId="app-1" selectedConversationId="conv-1" />);
    expect(await screen.findByText("Workspace: Paused")).toBeTruthy();
    expect(await screen.findByText(/Your next message resumes it/)).toBeTruthy();
  });
});
