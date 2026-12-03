// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useChat } from "@ai-sdk/react";
import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";

// Slash commands in the chat composers (Earn, Ask AI, an app's builder chat): typing "/" lists the
// chat's commands, one row each, "/command description"; Enter, Tab or a click runs an action or
// fills a prompt; Esc closes; the "/" button opens the same menu; plain Enter still sends.

vi.mock("next/navigation", () => ({
  usePathname: () => "/app-1",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined, refresh: () => undefined }),
}));

const { EarnWorkspace } = await import("@/components/earn-assistant");
const { Thread } = await import("@/components/assistant-ui/thread");
const { builderCommands, MANAGER, PLAN_TEMPLATE } = await import("@/app/(studio)/[projectId]/assistant");
const { WORKFLOW_KINDS } = await import("@/lib/workflows");
const { matchCommands, slashQuery, visibleCommands } = await import("@/lib/slash-commands");
const { fromPools, fromPositions } = await import("@/lib/liquidity");
type LiquidityData = import("@/lib/liquidity").LiquidityData;
type LiquidityActions = import("@/components/earn-view").LiquidityActions;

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
afterEach(cleanup);

const POOL = "11111111-1111-4111-8111-111111111111";
const pools = fromPools([
  {
    id: POOL,
    name: "Card float",
    product_id: "card-credit",
    sponsor_entity_id: "22222222-2222-4222-8222-222222222222",
    sandbox: false,
    status: "open",
    min_reserve_bps: 2000,
    min_reserve_floor_cents: 0,
    notice_period_days: 90,
    min_commitment_cents: 100_000,
    max_commitment_cents: 10_000_000,
    deposit_rail_id: "33333333-3333-4333-8333-333333333333",
    withdrawal_rail_id: "44444444-4444-4444-8444-444444444444",
    approved_at: "2026-11-01T00:00:00Z",
    offering_cleared: true,
  },
]).map((p) => ({ ...p, productLine: "credit", queueLength: null, health: null }));
const positions = fromPositions([{ pool_id: POOL, name: "Card float", product_id: "card-credit", state: "us-ny", balance_cents: 500_000, available_to_withdraw_cents: 200_000 }]);
const lpData: LiquidityData = { supported: true, access: { builder: false, liquidityProvider: true }, provider: { pools, positions, withdrawals: [], canCommit: true, canWithdraw: true } };
const builderData: LiquidityData = { supported: true, access: { builder: true, liquidityProvider: false }, builder: { pools: [], proposable: [], withdrawalsShown: true } };
const actions: LiquidityActions = {
  propose: async () => ({ ok: true, reply: null }),
  commit: async () => ({ ok: true, reply: null }),
  withdraw: async () => ({ ok: true, reply: null }),
};

function fakeTransport(sent: string[]): ChatTransport<UIMessage> {
  return {
    sendMessages: async ({ messages }) => {
      const last = messages[messages.length - 1];
      sent.push(last.parts.map((p) => (p.type === "text" ? p.text : "")).join(""));
      const chunks: UIMessageChunk[] = [{ type: "start" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Done." }, { type: "text-end", id: "t" }, { type: "finish" }];
      return new ReadableStream({
        start(c) {
          for (const ch of chunks) c.enqueue(ch);
          c.close();
        },
      });
    },
    reconnectToStream: async () => null,
  };
}

function Earn({ data, sent = [], owner = null }: { data: LiquidityData; sent?: string[]; owner?: string | null }) {
  const [id] = useState(() => `t-${Math.random()}`);
  const [transport] = useState(() => fakeTransport(sent));
  const chat = useChat<UIMessage>({ id, transport });
  return <EarnWorkspace chat={chat} status="enabled" data={data} actions={actions} isMobile={false} historyOwner={owner} />;
}

const input = () => screen.getByRole("textbox", { name: "Message input" }) as HTMLTextAreaElement;
const type = async (text: string) => act(async () => void fireEvent.change(input(), { target: { value: text } }));
const press = async (key: string) => act(async () => void fireEvent.keyDown(input(), { key }));
const menu = () => document.querySelector("[data-slash-menu]");
const rows = () => [...document.querySelectorAll("[data-slash-menu] [data-slash-command]")];
const names = () => rows().map((r) => r.getAttribute("data-slash-command"));
const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));
const selectedTab = () => document.querySelector('[data-panel-tab][aria-selected="true"]')?.getAttribute("data-panel-tab");

describe("the slash-command list", () => {
  it("matches what's typed after the slash; hides commands the user's roles can't use", () => {
    const cmds = [
      { name: "pools", description: "Open the Pools tab" },
      { name: "propose", description: "Draft a pool proposal", roles: ["builder"] },
      { name: "strategies", description: "Open My strategies" },
    ];
    expect(slashQuery("/")).toBe("");
    expect(slashQuery("/po")).toBe("po");
    expect(slashQuery("/commit $5")).toBeNull();
    expect(slashQuery("hello /x")).toBeNull();
    expect(matchCommands(cmds, "p").map((c) => c.name)).toEqual(["pools", "propose"]);
    // Names starting with it first, then names or descriptions containing it.
    expect(matchCommands(cmds, "pool").map((c) => c.name)).toEqual(["pools", "propose"]);
    expect(matchCommands(cmds, "my").map((c) => c.name)).toEqual(["strategies"]);
    expect(visibleCommands(cmds, ["liquidity-provider"]).map((c) => c.name)).toEqual(["pools", "strategies"]);
    expect(visibleCommands(cmds, ["builder"]).map((c) => c.name)).toEqual(["pools", "propose", "strategies"]);
  });
});

describe("slash commands in Earn's composer", () => {
  // Earn's commands are its real actions and its conversation commands; its tab shortcuts are gone (the tabs are a
  // click away). The rows now carry an argument hint, and Conversation is a group with its heading.
  it("typing / opens the menu: Earn's actions, then Conversation; only the liquidity provider's", async () => {
    render(<Earn data={lpData} owner="u1" />);
    expect(menu()).toBeNull();
    await type("/");
    expect(menu()).toBeTruthy();
    expect(names()).toEqual(["commit", "withdraw", "new", "history"]);
    for (const gone of ["pools", "invested", "strategies", "my-pools", "propose"]) expect(names()).not.toContain(gone);
    for (const row of rows()) {
      // One line: the command in mono, its argument hint when it takes one, then its description, truncated; no icon.
      expect(row.querySelector("[data-slash-name]")!.className).toContain("font-mono");
      expect(row.querySelector("[data-slash-description]")!.className).toContain("truncate");
      expect(row.querySelector("svg")).toBeNull();
      expect(row.textContent).toMatch(/^\/[a-z-]+ \S/);
    }
    expect(rows()[0].textContent).toBe("/commit <amount> <pool> Draft a commitment to a pool");
    expect(rows()[2].textContent).toBe("/new Start a new conversation");
    expect([...document.querySelectorAll("[data-slash-menu] [cmdk-group-heading]")].map((h) => h.textContent)).toEqual(["Conversation"]);
  });

  it("filters by what's typed after the slash; nothing matching says so", async () => {
    render(<Earn data={lpData} />);
    await type("/with");
    expect(names()).toEqual(["withdraw"]);
    await type("/zzz");
    expect(names()).toEqual([]);
    expect(document.querySelector("[data-slash-empty]")!.textContent).toBe('No commands match "/zzz"');
    // A space ends the command: the menu closes.
    await type("/commit now");
    expect(menu()).toBeNull();
  });

  it("Up/Down move the selection and Tab chooses", async () => {
    render(<Earn data={lpData} />);
    await type("/");
    const sel = () => document.querySelector('[data-slash-menu] [data-slash-command][aria-selected="true"]')?.getAttribute("data-slash-command");
    expect(sel()).toBe("commit");
    await press("ArrowDown");
    expect(sel()).toBe("withdraw");
    await press("ArrowUp");
    await press("ArrowUp");
    // Up from the first row wraps to the last.
    expect(sel()).toBe("history");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("Tab");
    await settle();
    expect(input().value).toBe("Withdraw $ from ");
  });

  it("a template command fills the input for the user to finish, cursor at the end; a click chooses too", async () => {
    const sent: string[] = [];
    render(<Earn data={lpData} sent={sent} />);
    await type("/commit");
    await press("Enter");
    await settle();
    expect(input().value).toBe("Commit $ to ");
    expect(input().selectionStart).toBe("Commit $ to ".length);
    expect(menu()).toBeNull();
    expect(sent).toEqual([]);
    await type("/");
    await act(async () => void fireEvent.click(document.querySelector('[data-slash-command="withdraw"]')!));
    await settle();
    expect(input().value).toBe("Withdraw $ from ");
  });

  it("Esc closes the menu and keeps what was typed; typing again opens it", async () => {
    render(<Earn data={lpData} />);
    await type("/co");
    expect(menu()).toBeTruthy();
    await press("Escape");
    expect(menu()).toBeNull();
    expect(input().value).toBe("/co");
    await type("/with");
    expect(names()).toEqual(["withdraw"]);
  });

  it("a builder sees Propose, not the liquidity provider's commands; /propose fills a proposal prompt", async () => {
    render(<Earn data={builderData} />);
    await type("/");
    expect(names()).toEqual(["propose", "new", "history"]);
    await type("/prop");
    await press("Enter");
    await settle();
    expect(input().value).toBe("Draft a pool proposal for ");
  });

  it("/history opens Past conversations; /new starts a new conversation", async () => {
    window.localStorage.clear();
    const sent: string[] = [];
    render(<Earn data={lpData} sent={sent} owner="u1" />);
    await type("/hist");
    await press("Enter");
    expect(document.querySelector('[data-dialog="history"]')).toBeTruthy();
    await act(async () => void fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    cleanup();
    render(<Earn data={lpData} sent={sent} owner="u1" />);
    await type("hello");
    await press("Enter");
    await settle();
    expect(document.body.textContent).toContain("Done.");
    await type("/new");
    await press("Enter");
    await settle();
    expect(document.body.textContent).not.toContain("Done.");
    expect(screen.getByRole("heading", { name: "What do you want to earn?" })).toBeTruthy();
  });

  it("the labelled / button (tooltip Commands) opens the same menu", async () => {
    render(<Earn data={lpData} />);
    const button = screen.getByRole("button", { name: "Commands" });
    expect(button.textContent).toBe("/");
    expect(button.closest("[data-composer-toolbar]")).toBeTruthy();
    await act(async () => void fireEvent.click(button));
    // The menu lists every command at once; the "/" reaches the input through the composer's store.
    expect(names()).toContain("withdraw");
    await waitFor(() => expect(input().value).toBe("/"));
    // With a message already typed, the button lists every command without replacing it.
    await type("half a thought");
    expect(menu()).toBeNull();
    await act(async () => void fireEvent.click(button));
    expect(names()).toHaveLength(4);
    expect(input().value).toBe("half a thought");
  });

  it("stays open while the user types, clicks or focuses inside the composer; a click elsewhere closes it", async () => {
    render(<Earn data={lpData} />);
    await type("/");
    expect(menu()).not.toBeNull();
    // What a browser does after "/" is typed: focus and pointer events land in the composer, which is outside
    // the popover itself. These closed the menu the moment it opened.
    await act(async () => {
      fireEvent.focusIn(input());
      fireEvent.pointerDown(input());
    });
    expect(menu()).not.toBeNull();
    // The "/" button sits in the composer too: pressing it keeps the suggestions up.
    await act(async () => void fireEvent.pointerDown(screen.getByRole("button", { name: "Commands" })));
    expect(menu()).not.toBeNull();
    await type("/wit");
    expect(names()).toContain("withdraw");
    // Outside the composer, it closes.
    await act(async () => void fireEvent.pointerDown(document.body));
    expect(menu()).toBeNull();
  });

  it("plain Enter still sends when the menu is closed", async () => {
    const sent: string[] = [];
    render(<Earn data={lpData} sent={sent} />);
    await type("Lowest risk pools");
    expect(menu()).toBeNull();
    await press("Enter");
    await settle();
    expect(sent).toEqual(["Lowest risk pools"]);
  });
});

describe("slash commands in the builder chat", () => {
  const go = () => ({ workflow: vi.fn(), ship: vi.fn(), stop: vi.fn(), clear: vi.fn(), resume: vi.fn(), help: vi.fn() });
  function BuilderChat({ sent, roles = [MANAGER], actions = go(), kind = "app" as "app" | "service" }: { sent: string[]; roles?: string[]; actions?: ReturnType<typeof go>; kind?: "app" | "service" }) {
    const [transport] = useState(() => fakeTransport(sent));
    const [id] = useState(() => `b-${Math.random()}`);
    const chat = useChat<UIMessage>({ id, transport });
    const runtime = useAISDKRuntime(chat);
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <Thread commands={builderCommands(actions, kind)} roles={roles} />
      </AssistantRuntimeProvider>
    );
  }

  it("lists the workflows, the conversation commands and help; no tab shortcuts, no /fix or /add", async () => {
    render(<BuilderChat sent={[]} />);
    await type("/");
    expect(names()).toEqual([...WORKFLOW_KINDS, "plan", "ship", "stop", "clear", "resume", "help"]);
    for (const gone of ["preview", "products", "agreements", "customers", "security", "risk", "pnl", "sdk", "activity", "fix", "add"]) expect(names()).not.toContain(gone);
    await type("/pnl");
    expect(names()).toEqual([]);
    expect(document.querySelector("[data-slash-empty]")!.textContent).toBe('No commands match "/pnl"');
  });

  it("a member doesn't see the workflows only owners and admins start", async () => {
    render(<BuilderChat sent={[]} roles={[]} />);
    await type("/");
    expect(names()).toEqual(["audit-fix", "test-loop", "disclosure-check", "risk-assess", "production-ready", "incident", "plan", "ship", "stop", "clear", "resume", "help"]);
  });

  it("a service's chat lists the workflows that apply to services", async () => {
    render(<BuilderChat sent={[]} kind="service" />);
    await type("/");
    expect(names()).not.toContain("compliance-signoff");
    expect(names()).not.toContain("disclosure-check");
    expect(names()).toContain("infosec-loop");
  });

  it("/plan fills a message asking for a plan and a go-ahead; a workflow command opens its sheet, sending nothing", async () => {
    const sent: string[] = [];
    const actions = go();
    render(<BuilderChat sent={sent} actions={actions} />);
    await type("/pla");
    await press("Enter");
    await settle();
    expect(input().value).toBe(PLAN_TEMPLATE);
    await type("/infosec");
    await press("Enter");
    expect(actions.workflow).toHaveBeenCalledWith("infosec-loop", undefined);
    // Typed in full with its argument and sent: the command runs with it; nothing goes to the agent.
    await type("/test-loop sign-up flow");
    await press("Enter");
    await settle();
    expect(actions.workflow).toHaveBeenLastCalledWith("test-loop", "sign-up flow");
    expect(input().value).toBe("");
    expect(sent).toEqual([]);
  });
});
