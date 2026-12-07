// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useChat } from "@ai-sdk/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { EarnWorkspace, PoolsTab, StrategiesTab, type DraftOutcome, type EarnStatus } from "@/components/earn-assistant";
import { EarnTable, type LiquidityActions } from "@/components/earn-view";
import { eventsFor, LEGACY_KEYS, NOT_SYNCED, replay, saveTiming, sessionIdFor, syncedFrom, threadTitle } from "@/lib/chat-sessions";
import { fakeThreads, uuid } from "./threads-fake";
import { panelFrom, PROMPT_EXAMPLES, type Draft } from "@/lib/earn";
import { fromPools, fromPositions, fromWithdrawals, type LiquidityData } from "@/lib/liquidity";

// Earn in the shared chat workspace: the centred prompt, the right-hand tabs by role and ?tab=,
// the My strategies badge, drafts that need the user's click, and past conversations.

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
const UNCLEARED = "11111111-1111-4111-8111-111111111112";
const base = {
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
};
const pools = fromPools([
  { ...base, id: POOL, name: "Card float" },
  { ...base, id: UNCLEARED, name: "Uncleared float", offering_cleared: false },
]).map((p) => ({ ...p, productLine: "credit", queueLength: null, health: null }));
const positions = fromPositions([{ pool_id: POOL, name: "Card float", product_id: "card-credit", state: "us-ny", balance_cents: 500_000, available_to_withdraw_cents: 200_000 }]);
const lpData: LiquidityData = { supported: true, access: { builder: false, liquidityProvider: true }, provider: { pools, positions, withdrawals: [], canCommit: true, canWithdraw: true } };
const builderData: LiquidityData = { supported: true, access: { builder: true, liquidityProvider: false }, builder: { pools: [], proposable: [], withdrawalsShown: true } };

const actions = () => {
  const calls: { kind: string; input: Record<string, unknown> }[] = [];
  const a: LiquidityActions = {
    propose: async () => ({ ok: true, reply: null }),
    commit: async (input) => (calls.push({ kind: "commit", input }), { ok: true, reply: { movement_id: "m1", movement_status: "requested" } }),
    withdraw: async (input) => (calls.push({ kind: "withdraw", input }), { ok: true, reply: { seq: 4, eligible_at: "2027-02-12T00:00:00Z" } }),
  };
  return { a, calls };
};
const draft = (over: Partial<Draft> = {}): Draft => ({ kind: "commit", id: "d1", poolId: POOL, poolName: "Card float", amountCents: 5_000_000, state: "us-ny", sandbox: false, ...over }) as Draft;

// A chat whose transport records what's sent to /api/earn and answers with one line.
function fakeTransport(sent: string[]): ChatTransport<UIMessage> {
  return {
    sendMessages: async ({ messages }) => {
      const last = messages[messages.length - 1];
      sent.push(last.parts.map((p) => (p.type === "text" ? p.text : "")).join(""));
      const chunks: UIMessageChunk[] = [{ type: "start" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Here are the pools." }, { type: "text-end", id: "t" }, { type: "finish" }];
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
function Earn({ data, initialTab, messages, sent = [], status = "enabled", acts = actions().a, owner = null }: { data: LiquidityData; initialTab?: string; messages?: UIMessage[]; sent?: string[]; status?: EarnStatus; acts?: LiquidityActions; owner?: string | null }) {
  const [id] = useState(() => `t-${Math.random()}`);
  const [transport] = useState(() => fakeTransport(sent));
  const chat = useChat<UIMessage>({ id, transport, messages });
  return <EarnWorkspace chat={chat} status={status} data={data} actions={acts} initialTab={initialTab} isMobile={false} historyOwner={owner} />;
}
const tabIds = () => [...document.querySelectorAll("[data-panel-tab]")].map((b) => b.getAttribute("data-panel-tab"));
const selected = () => document.querySelector('[data-panel-tab][aria-selected="true"]')?.getAttribute("data-panel-tab");
const withDraft = (d: Draft): UIMessage[] => [
  { id: "u", role: "user", parts: [{ type: "text", text: "draft it" }] },
  { id: "a", role: "assistant", parts: [{ type: "text", text: "It's in My strategies." }, { type: "data-earn-draft", data: d } as never] },
];

describe("Earn in the chat workspace", () => {
  it("starts as the centred prompt with example chips, no panel, and the disclosure under the composer", () => {
    render(<Earn data={lpData} />);
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("false");
    expect(screen.getByRole("heading", { name: "What do you want to earn?" })).toBeTruthy();
    for (const ex of PROMPT_EXAMPLES) expect(document.querySelector(`[data-chip="${ex}"]`)).toBeTruthy();
    // One line under the composer; the full text is in its tooltip (test/earn-wallet.test.tsx).
    const note = document.querySelector("[data-composer-note] [data-earn-disclosure]")!.textContent!;
    expect(note).toBe("Not investment advice · Mynt never holds your funds");
    // No page-level tab bar or metadata card any more.
    expect(document.querySelector("[data-metadata]")).toBeNull();
    expect(document.querySelector('[role="tablist"][aria-label="Earn"]')).toBeNull();
  });

  it("the first prompt goes to the assistant, then the panel opens on Pools", async () => {
    const sent: string[] = [];
    render(<Earn data={lpData} sent={sent} />);
    await act(async () => void fireEvent.click(document.querySelector('[data-chip="$50k, 90-day lock-in, US credit"]')!));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(sent).toEqual(["$50k, 90-day lock-in, US credit"]);
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("true");
    expect(selected()).toBe("pools");
    // The panel header no longer shows role badges or counts (removed at the user's request).
    expect(document.querySelector("[data-earn-stats]")).toBeNull();
    expect(document.querySelector('[data-role="Liquidity provider"]')).toBeNull();
  });

  it("has the right-hand tabs for the user's roles: Pools, My pools (builders), My strategies; no My positions", () => {
    render(<Earn data={lpData} initialTab="my-strategies" />);
    expect(tabIds()).toEqual(["pools", "my-strategies"]);
    cleanup();
    render(<Earn data={builderData} initialTab="my-pools" />);
    expect(tabIds()).toEqual(["pools", "my-pools", "my-strategies"]);
    cleanup();
    render(<Earn data={{ ...lpData, access: { builder: true, liquidityProvider: true }, builder: builderData.builder }} initialTab="my-pools" />);
    expect(tabIds()).toEqual(["pools", "my-pools", "my-strategies"]);
    expect([...document.querySelectorAll("[data-panel-tab]")].map((b) => b.textContent)).toEqual(["Pools", "My pools", "My strategies"]);
  });

  it("?tab= picks the right-hand tab: a table opens the panel at once; old and unknown tabs are Pools", () => {
    // The old My positions (and its aliases) is Pools, opened, on Invested: only the pools the user holds.
    for (const old of ["my-positions", "positions"]) {
      render(<Earn data={lpData} initialTab={old} />);
      expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("true");
      expect(selected()).toBe("pools");
      expect(document.querySelector('[data-panel-tab="my-positions"]')).toBeNull();
      expect(document.querySelector('[data-view-switch] [aria-checked="true"]')!.textContent).toBe("Invested");
      expect([...document.querySelectorAll("[data-pool-row]")].map((c) => c.getAttribute("data-pool-row"))).toEqual([POOL]);
      cleanup();
    }
    // The old Opportunities (and /liquidity's Open pools) is Pools, opened, showing all pools.
    for (const old of ["opportunities", "open-pools"]) {
      render(<Earn data={lpData} initialTab={old} messages={[{ id: "a", role: "assistant", parts: [{ type: "data-earn-pools", data: { pool_ids: [UNCLEARED] } } as never] }]} />);
      expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("true");
      expect(selected()).toBe("pools");
      expect(document.querySelector('[data-panel-tab="opportunities"]')).toBeNull();
      expect(document.querySelector('[data-view-switch] [aria-checked="true"]')!.textContent).toBe("All");
      expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
      cleanup();
    }
    // Drafts is My strategies.
    render(<Earn data={lpData} initialTab="drafts" />);
    expect(selected()).toBe("my-strategies");
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("true");
    cleanup();
    render(<Earn data={lpData} initialTab="assistant" />);
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("false");
    cleanup();
    // A tab the user doesn't have: Pools, panel closed.
    render(<Earn data={lpData} initialTab="my-pools" />);
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("false");
    cleanup();
    // A builder following an old My positions link: Pools, on All (Invested is only for liquidity providers).
    render(<Earn data={{ ...builderData, builder: { ...builderData.builder!, pools } }} initialTab="my-positions" />);
    expect(selected()).toBe("pools");
    expect(document.querySelector("[data-view-switch]")).toBeNull();
    expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
  });

  it("counts drafts on the My strategies tab, and a draft is sent only by the user's click, once, even after looking at another tab", async () => {
    const { a, calls } = actions();
    render(<Earn data={lpData} messages={withDraft(draft())} acts={a} initialTab="my-strategies" />);
    expect(document.querySelector('[data-panel-tab="my-strategies"] [data-badge]')?.textContent).toBe("1");
    expect(calls).toHaveLength(0);
    // One table, a row per strategy (Strategy, Pool, Amount, Terms as text, Status, Actions); no
    // cards. The draft is approved (or declined) in the approval sheet its row's Review opens.
    expect(document.querySelectorAll("[data-earn-strategies-tab] table")).toHaveLength(1);
    expect(document.querySelector("[data-earn-strategies-tab] [data-card], [data-earn-strategies-tab] [data-card-grid]")).toBeNull();
    expect([...document.querySelectorAll("[data-earn-strategies-tab] thead th")].map((th) => th.textContent)).toEqual(["Strategy", "Pool", "Amount", "Terms", "Status", "Actions"]);
    const card = document.querySelector('[data-draft-row="d1"]')!;
    expect(card.tagName).toBe("TR");
    expect(card.querySelector("[data-draft-title]")!.textContent).toBe("Commitment");
    expect(card.querySelector("[data-draft-pool]")!.textContent).toBe("Card float");
    expect(card.querySelector("[data-draft-amount]")!.textContent).toBe("$50,000.00");
    expect(card.querySelector("[data-draft-terms]")!.textContent).toBe("Lock-in Not set · Notice 90 days");
    expect(card.querySelector("[data-draft-status]")!.textContent).toBe("Needs your approval");
    expect(card.querySelector("[data-draft-status]")!.getAttribute("data-tone")).toBe("blue");
    expect(card.querySelector("[data-review]")!.textContent).toBe("Review");
    expect(document.querySelector('[data-draft="commit"]')).toBeNull();
    fireEvent.click(document.querySelector('[data-review="d1"]')!);
    expect(document.querySelector('[data-sheet="draft"] [data-draft="commit"] [data-approval-steps]')).toBeTruthy();
    expect(document.querySelector('[data-draft="commit"] [data-slot="card"]')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "commit", input: { pool_id: POOL, amount_cents: 5_000_000, state: "us-ny" } });
    expect(String(calls[0].input.idempotency_key)).toMatch(/^[A-Za-z0-9_-]{8,200}$/);
    // Closing the sheet and looking at another tab keeps what was sent.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector('[data-panel-tab="pools"]')!);
    fireEvent.click(document.querySelector('[data-panel-tab="my-strategies"]')!);
    expect(document.querySelector('[data-draft-row="d1"] [data-draft-status]')!.textContent).toBe("Sent");
    fireEvent.click(document.querySelector('[data-review="d1"]')!);
    expect(document.querySelector("[data-draft-done]")?.textContent).toContain("Deposit requested (movement m1, requested).");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(1);
  });

  it("says AI isn't configured, with the same centred prompt, and the tables still open", () => {
    render(<Earn data={lpData} status="disabled" />);
    expect(screen.getByRole("heading", { name: "What do you want to earn?" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("AI is not configured");
  });
});

describe("the Pools and My strategies tabs", () => {
  it("Pools (Opportunities merged in): the pools the conversation matched as a table, lock-in and notice apart, what the user holds in each, and Commit capital", async () => {
    const { poolIds } = panelFrom([{ role: "assistant", parts: [{ type: "data-earn-pools", data: { pool_ids: [UNCLEARED] } }] }]);
    render(<PoolsTab data={lpData} poolIds={poolIds} actions={actions().a} />);
    // One table (no cards), a row per pool, the matched pools shown by the Show filter.
    expect(document.querySelectorAll("table")).toHaveLength(1);
    expect(document.querySelector("[data-card], [data-card-grid], [data-slot='card']")).toBeNull();
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["Pool", "State", "Money", "Lock-in", "Notice", "Limits", "Reserve", "Health", "Your position", "Queued", "Paid", "Waiting requests", "Actions"]);
    expect(document.querySelector('[data-view-switch] [aria-checked="true"]')!.textContent).toBe("Matched");
    expect(document.querySelectorAll("tr[data-pool-row]")).toHaveLength(1);
    const card = document.querySelector(`[data-pool-row="${UNCLEARED}"]`)!;
    for (const s of ["Uncleared float", "Sandbox only — not yet cleared for real commitments", "$1,000.00 – $100,000.00 per firm"]) expect(card.textContent).toContain(s);
    expect(card.querySelector("[data-product]")!.textContent).toBe("card-credit · credit");
    expect(card.querySelector("[data-lock-in]")!.textContent).toBe("Not set");
    expect(card.querySelector("[data-notice]")!.textContent).toBe("90 days");
    expect(card.querySelector("[data-health]")!.textContent).toBe("Not available yet");
    expect(card.querySelector("[data-your-position]")!.textContent).toBe("—");
    // Opportunities' Commit capital: on the toolbar and on each row, off (with why) where it can't.
    expect(document.querySelector('[data-toolbar] [data-cta="commit"]')).toBeTruthy();
    expect((card.querySelector(`[data-commit="${UNCLEARED}"]`) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector("[data-earn-positions], [data-view-all]")).toBeNull();
    // All lists every pool open to the user.
    await act(async () => void fireEvent.click(document.querySelector('[data-view-switch] [data-view-option="all"]')!));
    expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
    expect(document.querySelector(`[data-pool-row="${POOL}"] [data-your-position]`)!.textContent).toBe("$5,000.00");
    expect((document.querySelector(`[data-commit="${POOL}"]`) as HTMLButtonElement).disabled).toBe(false);
    expect(document.querySelector("[data-pager]")!.textContent).toContain("2 pools · Page 1 of 1");
    cleanup();
    // Without matched pools there's no Matched view.
    render(<PoolsTab data={lpData} poolIds={null} actions={actions().a} />);
    expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
    expect([...document.querySelectorAll("[data-view-switch] [data-view-option]")].map((o) => o.getAttribute("data-view-option"))).toEqual(["all", "invested"]);
    cleanup();
    // A builder sees the pools, without Commit capital (and without the position and Actions columns).
    render(<PoolsTab data={{ ...builderData, builder: { ...builderData.builder!, pools } }} poolIds={null} actions={actions().a} />);
    expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
    expect(document.querySelector('[data-cta="commit"], [data-commit]')).toBeNull();
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual(["Pool", "State", "Money", "Lock-in", "Notice", "Limits", "Reserve", "Health"]);
  });

  it("a draft the page's terms refuse can't be confirmed (an uncleared pool, over the limit)", async () => {
    const { a, calls } = actions();
    render(<StrategiesTab data={lpData} drafts={[draft({ id: "d2", poolId: UNCLEARED, poolName: "Uncleared float" }), draft({ id: "d3", amountCents: 9_600_000 })]} actions={a} />);
    // Each row says why, and the sheet's button is off.
    expect(document.querySelector('[data-draft-row="d2"] [data-draft-status]')!.textContent).toContain("A Mynt admin must clear this pool");
    expect(document.querySelector('[data-draft-row="d3"] [data-draft-status]')!.textContent).toContain("over this pool's limit");
    for (const id of ["d2", "d3"]) {
      fireEvent.click(document.querySelector(`[data-review="${id}"]`)!);
      const button = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      await act(async () => void fireEvent.click(button));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }
    expect(calls).toHaveLength(0);
  });

  it("a draft shows the lock-in when Mynt sets one, the pool name in its own field, never as the amount", () => {
    const locked = fromPools([{ ...base, id: POOL, name: "$1,000.00", lock_in_days: 30 }]).map((p) => ({ ...p, queueLength: null, health: null }));
    render(<StrategiesTab data={{ ...lpData, provider: { ...lpData.provider!, pools: locked } }} drafts={[draft({ poolName: "$1,000.00" })]} actions={actions().a} />);
    fireEvent.click(document.querySelector("[data-review]")!);
    const card = document.querySelector('[data-draft="commit"]')!;
    expect(card.querySelector("[data-lock-in]")!.textContent).toBe("30 days");
    expect(card.querySelector("[data-notice]")!.textContent).toBe("90 days");
    expect(card.querySelector("[data-draft-pool]")!.textContent).toBe("$1,000.00");
    expect(card.querySelector("[data-draft-amount]")!.textContent).toBe("$50,000.00");
  });

  it("a draft withdrawal needs the click too, and says payment depends on verified health", async () => {
    const { a, calls } = actions();
    render(<StrategiesTab data={lpData} drafts={[draft({ kind: "withdraw", id: "w", amountCents: 200_000 } as Partial<Draft>)]} actions={a} />);
    fireEvent.click(document.querySelector('[data-review="w"]')!);
    expect(document.body.textContent).toContain("only as far as the latest verified health snapshot keeps the pool above its minimum reserve");
    expect(calls).toHaveLength(0);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toEqual([{ kind: "withdraw", input: { pool_id: POOL, amount_cents: 200_000, idempotency_key: expect.any(String) } }]);
  });
});

describe("a liquidity provider's position, on its pool's card (My positions folded into Pools)", () => {
  const withRequests: LiquidityData = {
    ...lpData,
    provider: {
      ...lpData.provider!,
      withdrawals: fromWithdrawals([
        { id: "w-1", seq: 3, pool_id: POOL, pool_name: "Card float", amount_cents: 100_000, status: "queued", eligible_at: "2027-02-12T00:00:00Z", settled_cents: 0, waiting_reason: "Waiting out the notice period", sandbox: false },
        { id: "w-2", seq: 4, pool_id: POOL, pool_name: "Card float", amount_cents: 50_000, status: "parked", eligible_at: null, settled_cents: 0, waiting_reason: "Below the minimum reserve", sandbox: false },
      ]),
    },
  };

  it("a card with a position shows it, its waiting requests, and labelled Details and Withdraw; one without has neither", () => {
    render(<PoolsTab data={withRequests} poolIds={null} actions={actions().a} />);
    const card = document.querySelector(`[data-pool-row="${POOL}"]`)!;
    expect(card.getAttribute("data-invested")).toBe("true");
    expect(card.querySelector("[data-your-position]")!.textContent).toBe("$5,000.00");
    expect(card.querySelector("[data-waiting-requests]")!.textContent).toBe("2 withdrawal requests: 1 queued, 1 parked");
    expect(card.querySelector(`[data-row-details="${POOL}"]`)!.textContent).toBe("Details");
    expect(card.querySelector(`[data-row-withdraw="${POOL}"]`)!.textContent).toBe("Withdraw");
    const other = document.querySelector(`[data-pool-row="${UNCLEARED}"]`)!;
    expect(other.querySelector("[data-your-position]")!.textContent).toBe("—");
    expect(other.querySelector("[data-row-details], [data-row-withdraw], [data-waiting-requests]")).toBeNull();
  });

  it("Withdraw opens the withdrawal form for that pool; Details opens a sheet with the position's amounts and its withdrawal requests", async () => {
    const { a, calls } = actions();
    render(<PoolsTab data={withRequests} poolIds={null} actions={a} />);
    await act(async () => void fireEvent.click(document.querySelector(`[data-row-withdraw="${POOL}"]`)!));
    const form = document.querySelector('[data-sheet="withdraw"] [data-form="withdraw"]')!;
    expect((form.querySelector('select[aria-label="Pool"]') as HTMLSelectElement).value).toBe(POOL);
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(async () => void fireEvent.click(document.querySelector(`[data-row-details="${POOL}"]`)!));
    const sheet = document.querySelector('[data-sheet="position-details"]')!;
    expect(sheet.querySelector('[data-slot="sheet-title"]')?.textContent ?? sheet.textContent).toContain("Card float");
    const rails = sheet.querySelector(`[data-rails-position="${POOL}"]`)!;
    expect([...rails.querySelectorAll("[data-rails-figures] [data-figure]")].map((f) => f.getAttribute("data-figure"))).toEqual(["committed", "settled", "queued", "paid", "available", "state"]);
    expect(rails.querySelector("[data-settled]")!.textContent).toBe("$5,000.00");
    expect(rails.querySelector("[data-available]")!.textContent).toBe("$2,000.00");
    expect([...rails.querySelectorAll("[data-rails-requests] [data-withdrawal]")].map((r) => r.getAttribute("data-withdrawal"))).toEqual(["w-1", "w-2"]);
    expect(rails.querySelector('[data-withdrawal="w-2"] [data-status]')!.textContent).toBe("parked");
  });

  it("Invested lists only the pools the user holds a position in, and Export CSV has their position and queue", async () => {
    let csv = "";
    const blob = globalThis.Blob;
    globalThis.Blob = class extends blob {
      constructor(parts: BlobPart[], opts?: BlobPropertyBag) {
        super(parts, opts);
        csv = parts.map(String).join("");
      }
    } as typeof Blob;
    URL.createObjectURL ??= () => "blob:x";
    URL.revokeObjectURL ??= () => undefined;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = () => undefined; // jsdom can't download
    try {
      render(<PoolsTab data={withRequests} poolIds={null} actions={actions().a} />);
      expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(2);
      await act(async () => void fireEvent.click(document.querySelector('[data-view-switch] [data-view-option="invested"]')!));
      expect([...document.querySelectorAll("[data-pool-row]")].map((c) => c.getAttribute("data-pool-row"))).toEqual([POOL]);
      expect(document.querySelector("[data-pager]")!.textContent).toContain("1 pool · Page 1 of 1");
      await act(async () => void fireEvent.click(document.querySelector("[data-filters-menu-button]")!));
      await act(async () => void fireEvent.click(document.querySelector("[data-filters-menu] [data-export]")!));
      const [head, row] = csv.trim().split(/\r?\n/);
      expect(head).toContain("Your position (settled),Queued,Paid,Available,Withdrawal requests waiting");
      expect(row).toContain("Card float");
      expect(row).toContain("2 withdrawal requests: 1 queued, 1 parked");
    } finally {
      globalThis.Blob = blob;
      HTMLAnchorElement.prototype.click = click;
    }
    cleanup();
    // Not invested anywhere: Invested says so.
    render(<PoolsTab data={{ ...lpData, provider: { ...lpData.provider!, positions: [] } }} poolIds={null} actions={actions().a} initialView="invested" />);
    expect(document.querySelectorAll("[data-pool-row]")).toHaveLength(0);
    expect(document.querySelector("[data-empty-row]")!.textContent).toContain("No positions yet");
  });
});

describe("the table tabs' forms", () => {
  it("open in a sheet from their labelled CTA or row button, not inline in the tab", async () => {
    render(<PoolsTab data={lpData} poolIds={null} actions={actions().a} />);
    expect(document.querySelector('[data-form="commit"]')).toBeNull();
    await act(async () => void fireEvent.click(document.querySelector(`[data-commit="${POOL}"]`)!));
    const sheet = document.querySelector('[data-sheet="commit"]')!;
    expect(sheet.querySelector('[data-form="commit"]')).toBeTruthy();
    expect(sheet.textContent).toContain("Mynt never holds your funds");
    expect((sheet.querySelector('select[aria-label="Pool"]') as HTMLSelectElement).value).toBe(POOL);
    cleanup();
    render(<PoolsTab data={lpData} poolIds={null} actions={actions().a} />);
    await act(async () => void fireEvent.click(document.querySelector(`[data-row-withdraw="${POOL}"]`)!));
    expect(document.querySelector('[data-sheet="withdraw"] [data-form="withdraw"] [data-withdraw-terms]')).toBeTruthy();
    cleanup();
    const proposable = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "s1", sponsorName: "Harbor Bank" }];
    render(<EarnTable tab="my-pools" data={{ ...builderData, builder: { ...builderData.builder!, proposable } }} actions={actions().a} />);
    await act(async () => void fireEvent.click(document.querySelector('[data-cta="propose"]')!));
    expect(document.querySelector('[data-form-drawer="propose"] [data-consequence]')!.textContent).toContain("Harbor Bank must approve it");
  });
});

describe("no outlined badges around long content", () => {
  it("states, money, health, terms, limits and statuses are plain text or a dot and its words; a badge holds one short word at most", () => {
    const treasury = fromPools([{ ...base, id: "11111111-1111-4111-8111-111111111119", name: "On-chain float", treasury: { program_id: "Prog111111111111111111111111111111111111111", treasury: "Tre4s111111111111111111111111111111111111111", cluster: "devnet", verified_build: false, attesters_flag: "approvers changed" } }]).map((p) => ({ ...p, productLine: "credit", queueLength: null, health: null }));
    const d: LiquidityData = { ...lpData, access: { builder: true, liquidityProvider: true }, provider: { ...lpData.provider!, pools: [...pools, ...treasury] }, builder: { pools, proposable: [], withdrawalsShown: true } };
    for (const view of [
      <PoolsTab key="p" data={d} poolIds={null} actions={actions().a} />,
      <StrategiesTab key="s" data={d} drafts={[draft(), draft({ id: "d4", kind: "withdraw", amountCents: 100 } as Partial<Draft>)]} actions={actions().a} />,
      <PoolsTab key="i" data={d} poolIds={null} actions={actions().a} initialView="invested" />,
      <EarnTable key="b" tab="my-pools" data={d} actions={actions().a} />,
    ]) {
      render(view);
      for (const b of document.querySelectorAll('[data-slot="badge"]')) expect(b.textContent!.trim(), b.outerHTML).toMatch(/^\S+$/);
      for (const el of document.querySelectorAll("[data-stage], [data-money], [data-treasury], [data-unverified-build], [data-attesters-flag], [data-draft-status], [data-terms], [data-health], [data-limits]")) expect(el.closest('[data-slot="badge"]'), el.outerHTML).toBeNull();
      cleanup();
    }
    render(<PoolsTab data={d} poolIds={null} actions={actions().a} />);
    expect(document.querySelector(`[data-pool-row="${POOL}"] [data-stage="cleared"]`)!.getAttribute("data-tone")).toBe("green");
    expect(document.querySelector("[data-attesters-flag]")!.getAttribute("data-tone")).toBe("amber");
  });
});

describe("past conversations", () => {
  // Mynt's chat sessions behind /api/threads (test/threads-fake.ts), as the page's fetch.
  let server = fakeThreads();
  beforeEach(() => {
    window.localStorage.clear();
    saveTiming.delayMs = 5;
    server = fakeThreads();
    vi.stubGlobal("fetch", server.fetcher);
  });
  afterEach(() => vi.unstubAllGlobals());
  const msgs = (q: string): UIMessage[] => [
    { id: `u-${q}`, role: "user", parts: [{ type: "text", text: q }] },
    { id: `a-${q}`, role: "assistant", parts: [{ type: "text", text: `About ${q}.` }] },
  ];
  const thread = (id: string, q: string, at: string) => ({ id, title: threadTitle(msgs(q)), updatedAt: at, messages: msgs(q), outcomes: {} });
  const historyButton = () => screen.getByRole("button", { name: "Past conversations" });
  const settle = (ms = 30) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const OLD = uuid("01");
  const TB = uuid("02");

  it("a thread is a log of events: each message and outcome appended once, the latest copy winning on replay", () => {
    const m = msgs("First question");
    const first = eventsFor({ messages: m.slice(0, 1), outcomes: {} }, NOT_SYNCED);
    expect(first.title).toBe("First question");
    expect(first.events.map((e) => [e.type, e.role])).toEqual([["message", "user"]]);
    // What's already there isn't sent again; a reply and a draft's key are.
    const next = eventsFor({ messages: m, outcomes: { d1: { key: "k-1", sent: null } } }, first.next);
    expect(next.events.map((e) => e.type)).toEqual(["message", "outcome"]);
    expect(eventsFor({ messages: m, outcomes: { d1: { key: "k-1", sent: null } } }, next.next).events).toEqual([]);
    // Sent: a new outcome event; the replay has the latest.
    const sent = eventsFor({ messages: m, outcomes: { d1: { key: "k-1", sent: "Done." } } }, next.next);
    expect(sent.events.map((e) => e.type)).toEqual(["outcome"]);
    const log = [...first.events, ...next.events, ...sent.events].map((e, i) => ({ seq: i + 1, type: e.type, role: e.role, payload: e.payload }));
    expect(replay(log)).toEqual({ messages: m, outcomes: { d1: { key: "k-1", sent: "Done." } } });
    // A message changed later (a reply that finished streaming) is appended again under its id and replaces the first copy.
    const longer = { ...m[1], parts: [{ type: "text" as const, text: "About First question, in full." }] };
    const changed = eventsFor({ messages: [m[0], longer], outcomes: {} }, syncedFrom({ messages: m, outcomes: {}, title: "First question", metadata: {} }));
    expect(changed.events.map((e) => e.type)).toEqual(["message"]);
    expect(replay([...log, { seq: 9, type: "message", role: "assistant", payload: changed.events[0].payload }]).messages).toEqual([m[0], longer]);
    // Each event's client id comes from what it holds, so a retried save is skipped by Mynt.
    expect(eventsFor({ messages: m, outcomes: {} }, NOT_SYNCED).events.map((e) => e.client_id)).toEqual(eventsFor({ messages: m, outcomes: {} }, NOT_SYNCED).events.map((e) => e.client_id));
    expect(threadTitle([])).toBe("Untitled conversation");
    expect(sessionIdFor("t-old")).toBe(sessionIdFor("t-old"));
    expect(sessionIdFor("t-old")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sessionIdFor(OLD)).toBe(OLD);
  });

  it("a floating Past conversations button at the chat's top right lists this user's threads; the chat is saved once it settles; New conversation starts afresh; a thread picked is restored to continue", async () => {
    server.seed("earn", thread(OLD, "Older question", "2026-11-20T10:00:00Z"));
    const sent: string[] = [];
    render(<Earn data={lpData} sent={sent} owner="u1" />);
    await settle();
    const button = historyButton();
    // In the chat's top-right corner, with a button per tab beside it while the panel isn't open
    // (a liquidity provider's: Pools and My strategies), each opening the panel on that tab.
    const corner = button.closest("[data-chat-corner]")!;
    expect(corner.className.split(" ")).toEqual(expect.arrayContaining(["absolute", "top-3", "right-3"]));
    expect(button.closest("[data-chat-side]")).toBeTruthy();
    expect([...corner.querySelectorAll("[data-expand-panel]")].map((b) => b.getAttribute("aria-label"))).toEqual(["Open Pools", "Open My strategies"]);
    expect(corner.querySelector('[aria-label="Show tabs"]')).toBeNull();
    // Ask a question: it's saved on Mynt at once, and the answer once it settles.
    await act(async () => void fireEvent.click(document.querySelector('[data-chip="$50k, 90-day lock-in, US credit"]')!));
    await settle(100);
    const saved = server.list("earn");
    expect(saved.map((t) => t.title)).toEqual(["$50k, 90-day lock-in, US credit", "Older question"]);
    expect(saved[0].messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    // The list: newest first, the open one marked, each with its date.
    await act(async () => void fireEvent.click(historyButton()));
    // A centred pop-up about two thirds of the screen, not a sheet sliding in from the side.
    const sheet = document.querySelector('[data-dialog="history"]')!;
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.className).toContain("sm:w-[65vw]");
    expect(sheet.className).toContain("h-[65vh]");
    expect(document.querySelector('[data-sheet="history"]')).toBeNull();
    expect([...sheet.querySelectorAll("[data-thread-title]")].map((t) => t.textContent)).toEqual(["$50k, 90-day lock-in, US credit", "Older question"]);
    expect(sheet.querySelector(`[data-thread="${saved[0].id}"]`)!.getAttribute("aria-current")).toBe("true");
    expect(sheet.querySelector("[data-thread-date]")!.textContent).not.toBe("");
    // New conversation: the centred prompt again, the panel closed, nothing lost.
    await act(async () => void fireEvent.click(sheet.querySelector("[data-new-conversation]")!));
    expect(screen.getByRole("heading", { name: "What do you want to earn?" })).toBeTruthy();
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("false");
    expect(server.list("earn")).toHaveLength(2);
    // Picking the older thread reads it back from Mynt, to carry on from.
    const posts = server.posts.length;
    await act(async () => void fireEvent.click(historyButton()));
    await act(async () => void fireEvent.click(document.querySelector(`[data-dialog="history"] [data-thread="${OLD}"]`)!));
    await settle();
    expect(document.body.textContent).toContain("About Older question.");
    expect(document.querySelector("[data-chat-workspace]")?.getAttribute("data-panel-open")).toBe("true");
    // Restoring alone saves nothing and doesn't move it up the list.
    await settle();
    expect(server.posts).toHaveLength(posts);
    expect(server.list("earn").map((t) => t.id)[1]).toBe(OLD);
  });

  it("Past conversations is a chat search: a search box over the recent chats, narrowed as the user types, with the matching words", async () => {
    server.seed("earn", thread(OLD, "Older question", "2026-11-20T10:00:00Z"));
    server.seed("earn", thread(TB, "Treasury bills ladder", "2026-11-21T10:00:00Z"));
    render(<Earn data={lpData} owner="u1" />);
    await settle();
    await act(async () => void fireEvent.click(historyButton()));
    const dialog = document.querySelector('[data-dialog="history"]')!;
    const box = dialog.querySelector("[data-chat-search]") as HTMLInputElement;
    expect(box.getAttribute("placeholder")).toBe("Search chats");
    expect(dialog.querySelector("[data-list-heading]")!.textContent).toBe("Recent");
    expect([...dialog.querySelectorAll("[data-thread-title]")].map((t) => t.textContent)).toEqual(["Treasury bills ladder", "Older question"]);
    // Typing narrows the list to matches: titles at once, then Mynt's answer for the words in the
    // chats too (any case), each with the words around the match.
    await act(async () => void fireEvent.change(box, { target: { value: "OLDER" } }));
    expect([...dialog.querySelectorAll("[data-thread-title]")].map((t) => t.textContent)).toEqual(["Older question"]);
    await act(async () => void fireEvent.change(box, { target: { value: "about OLDER" } }));
    expect(dialog.querySelector("[data-thread-title]")).toBeNull();
    await settle(300);
    expect([...dialog.querySelectorAll("[data-thread-title]")].map((t) => t.textContent)).toEqual(["Older question"]);
    expect(dialog.querySelector("[data-list-heading]")!.textContent).toBe("1 chat");
    expect(dialog.querySelector("[data-thread-snippet]")!.textContent).toContain("About Older question.");
    await act(async () => void fireEvent.change(box, { target: { value: "nothing like this" } }));
    expect(dialog.querySelector("[data-no-matches]")).not.toBeNull();
    // Down then Enter opens the first match.
    await act(async () => void fireEvent.change(box, { target: { value: "treasury" } }));
    await act(async () => void fireEvent.keyDown(box, { key: "ArrowDown" }));
    await act(async () => void fireEvent.keyDown(box, { key: "Enter" }));
    await settle();
    expect(document.body.textContent).toContain("About Treasury bills ladder.");
  });

  it("a restored draft keeps its idempotency key, and one already sent stays sent, also when an older studio kept the thread in this browser", async () => {
    const withDrafts = [...withDraft(draft()), { id: "a2", role: "assistant", parts: [{ type: "data-earn-draft", data: draft({ id: "d9", amountCents: 200_000 }) } as never] }] as UIMessage[];
    window.localStorage.setItem(LEGACY_KEYS.earn, JSON.stringify({ u1: [{ id: "th", title: "draft it", updatedAt: "2026-11-20T10:00:00Z", messages: withDrafts, outcomes: { d1: { key: "key-sent-1", sent: "Deposit requested (movement m1, requested)." }, d9: { key: "key-kept-9", sent: null } } }] }));
    const { a, calls } = actions();
    render(<Earn data={lpData} acts={a} owner="u1" />);
    await settle(60);
    // Moved to Mynt, and gone from the browser.
    expect(window.localStorage.getItem(LEGACY_KEYS.earn)).toBeNull();
    expect(server.list("earn")[0].outcomes).toEqual({ d1: { key: "key-sent-1", sent: "Deposit requested (movement m1, requested)." }, d9: { key: "key-kept-9", sent: null } });
    await act(async () => void fireEvent.click(historyButton()));
    await act(async () => void fireEvent.click(document.querySelector(`[data-thread="${sessionIdFor("th")}"]`)!));
    await settle();
    fireEvent.click(document.querySelector('[data-panel-tab="my-strategies"]')!);
    expect(document.querySelector('[data-draft-row="d1"] [data-draft-status]')!.textContent).toBe("Sent");
    fireEvent.click(document.querySelector('[data-review="d1"]')!);
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(document.querySelector('[data-review="d9"]')!);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toMatchObject({ amount_cents: 200_000, idempotency_key: "key-kept-9" });
  });

  it("a builder's pool proposal: a card, Review opens Propose pool prefilled, confirm proposes once, and a restored thread keeps it sent", async () => {
    const options = [
      { productId: "other", productName: "Other product", componentKey: "deposits", sponsorId: "66666666-6666-4666-8666-666666666666", sponsorName: "Other Bank" },
      { productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "22222222-2222-4222-8222-222222222222", sponsorName: "Sponsor Bank" },
    ];
    const data: LiquidityData = { ...builderData, builder: { ...builderData.builder!, proposable: options } };
    const terms = { product_id: "card-credit", component_key: "lending", name: "Card float", sandbox: false, min_reserve_bps: 1250, min_reserve_floor_cents: 50_000, notice_period_days: 30, min_commitment_cents: 100_000, max_commitment_cents: 10_000_050 };
    const proposal = { kind: "proposal", id: "p1", poolName: "Card float", productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: options[1].sponsorId, sponsorName: "Sponsor Bank", sandbox: false, terms } as Draft;
    const proposed: unknown[] = [];
    let answer!: (r: { ok: true; reply: unknown }) => void;
    const acts: LiquidityActions = { ...actions().a, propose: (input) => (proposed.push(input), new Promise((r) => (answer = r))) };
    render(<Earn data={data} messages={withDraft(proposal)} acts={acts} initialTab="my-strategies" owner="u1" />);
    const card = document.querySelector('[data-draft-row="p1"]')!;
    expect(card.getAttribute("data-draft-kind")).toBe("proposal");
    expect(card.querySelector("[data-draft-title]")!.textContent).toBe("Pool proposal");
    expect(card.querySelector("[data-draft-product]")!.textContent).toBe("Card credit");
    expect(card.querySelector("[data-draft-pool]")!.textContent).toBe("Card float");
    expect(card.querySelector("[data-draft-amount]")!.textContent).toBe("—");
    expect(card.querySelector("[data-draft-terms]")!.textContent).toBe("Reserve 12.5%, at least $500.00 · Notice 30 days · $1,000.00 – $100,000.50 per firm");
    expect(card.querySelector("[data-draft-status]")!.textContent).toBe("Needs your approval");
    expect(proposed).toHaveLength(0);
    fireEvent.click(document.querySelector('[data-review="p1"]')!);
    expect(screen.getByRole("heading", { name: "Approve pool proposal" })).toBeTruthy();
    const form = document.querySelector('[data-sheet="draft"] [data-draft="proposal"] [data-form="propose"]')!;
    expect((form.querySelector('[aria-label="Sponsored component"]') as HTMLSelectElement).value).toBe("1");
    const field = (label: string) => (form.querySelector(`[aria-label="${label}"]`) as HTMLInputElement).value;
    expect([field("Pool name"), field("Minimum reserve percent"), field("Reserve floor"), field("Notice period days"), field("Smallest position"), field("Largest position")]).toEqual(["Card float", "12.5", "500", "30", "1000", "100000.50"]);
    expect((form.querySelector('[aria-label="Sandbox pool"]') as HTMLInputElement).checked).toBe(false);
    // Two clicks before Mynt answers send it once, with the draft's terms.
    const submit = screen.getByRole("button", { name: "Approve" });
    await act(async () => void fireEvent.click(submit));
    await act(async () => void fireEvent.click(submit));
    expect(proposed).toEqual([{ ...terms, idempotency_key: expect.stringMatching(/^[A-Za-z0-9_-]{8,200}$/) }]);
    const sentKey = (proposed[0] as { idempotency_key: string }).idempotency_key;
    await act(async () => answer({ ok: true, reply: null }));
    expect(document.querySelector("[data-form-done]")!.textContent).toContain('Pool "Card float" proposed.');
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.querySelector('[data-draft-row="p1"] [data-draft-status]')!.textContent).toBe("Proposed");
    fireEvent.click(document.querySelector('[data-review="p1"]')!);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    // The thread keeps it sent: restored, it can't be proposed again.
    await vi.waitFor(() => expect(server.list("earn")[0]?.outcomes.p1).toEqual({ key: sentKey, sent: expect.stringContaining('Pool "Card float" proposed.') }));
    const kept = server.list("earn")[0];
    cleanup();
    render(<Earn data={data} acts={acts} owner="u1" />);
    await settle();
    await act(async () => void fireEvent.click(historyButton()));
    await vi.waitFor(() => expect(document.querySelector(`[data-thread="${kept.id}"]`)).not.toBeNull());
    await act(async () => void fireEvent.click(document.querySelector(`[data-thread="${kept.id}"]`)!));
    await vi.waitFor(() => expect(document.querySelector('[data-draft-row="p1"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[data-panel-tab="my-strategies"]')!);
    expect(document.querySelector('[data-draft-row="p1"] [data-draft-status]')!.textContent).toBe("Proposed");
    fireEvent.click(document.querySelector('[data-review="p1"]')!);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(proposed).toHaveLength(1);
  });

  it("a proposal retried after a network error goes with the same idempotency key; only Mynt's refusal lets go of it", async () => {
    const options = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "22222222-2222-4222-8222-222222222222", sponsorName: "Sponsor Bank" }];
    const data: LiquidityData = { ...builderData, builder: { ...builderData.builder!, proposable: options } };
    const terms = { product_id: "card-credit", component_key: "lending", name: "Card float", sandbox: true, min_reserve_bps: 2000, min_reserve_floor_cents: 0, notice_period_days: 30, min_commitment_cents: 100_000, max_commitment_cents: 10_000_000 };
    const proposal = { kind: "proposal", id: "p3", poolName: "Card float", productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: options[0].sponsorId, sponsorName: "Sponsor Bank", sandbox: true, terms } as Draft;
    const proposed: { idempotency_key?: string }[] = [];
    const answers: ({ error: string; refused?: boolean } | { ok: true; reply: unknown })[] = [{ error: "Couldn't reach Mynt. Please try again." }, { error: "Mynt refused it.", refused: true }, { ok: true, reply: null }];
    const acts: LiquidityActions = { ...actions().a, propose: async (input) => (proposed.push(input), answers.shift()!) };
    render(<Earn data={data} messages={withDraft(proposal)} acts={acts} initialTab="my-strategies" owner="u1" />);
    fireEvent.click(document.querySelector('[data-review="p3"]')!);
    const submit = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    await submit();
    expect(document.body.textContent).toContain("Couldn't reach Mynt.");
    await submit();
    expect(proposed).toHaveLength(2);
    expect(proposed[0].idempotency_key).toMatch(/^[A-Za-z0-9_-]{8,200}$/);
    expect(proposed[1].idempotency_key).toBe(proposed[0].idempotency_key);
    // Mynt refused that one, so the key is free: the next try is a new proposal.
    await submit();
    expect(proposed).toHaveLength(3);
    expect(proposed[2].idempotency_key).not.toBe(proposed[0].idempotency_key);
  });

  it("a restored proposal that wasn't confirmed as sent keeps its idempotency key", async () => {
    const options = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "22222222-2222-4222-8222-222222222222", sponsorName: "Sponsor Bank" }];
    const data: LiquidityData = { ...builderData, builder: { ...builderData.builder!, proposable: options } };
    const terms = { product_id: "card-credit", component_key: "lending", name: "Card float", sandbox: true, min_reserve_bps: 2000, min_reserve_floor_cents: 0, notice_period_days: 30, min_commitment_cents: 100_000, max_commitment_cents: 10_000_000 };
    const proposal = { kind: "proposal", id: "p4", poolName: "Card float", productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: options[0].sponsorId, sponsorName: "Sponsor Bank", sandbox: true, terms } as Draft;
    server.seed("earn", { id: uuid("0a"), title: "draft it", updatedAt: "2026-11-20T10:00:00Z", messages: withDraft(proposal), outcomes: { p4: { key: "key-kept-proposal", sent: null } } });
    const proposed: { idempotency_key?: string }[] = [];
    const acts: LiquidityActions = { ...actions().a, propose: async (input) => (proposed.push(input), { ok: true, reply: null }) };
    render(<Earn data={data} acts={acts} owner="u1" />);
    await settle();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Past conversations" })));
    await vi.waitFor(() => expect(document.querySelector(`[data-thread="${uuid("0a")}"]`)).not.toBeNull());
    await act(async () => void fireEvent.click(document.querySelector(`[data-thread="${uuid("0a")}"]`)!));
    await vi.waitFor(() => expect(document.querySelector('[data-draft-row="p4"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[data-panel-tab="my-strategies"]')!);
    fireEvent.click(document.querySelector('[data-review="p4"]')!);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(proposed).toHaveLength(1);
    expect(proposed[0].idempotency_key).toBe("key-kept-proposal");
  });

  it("My pools' Propose pool: one key per open form, the same on a retry, a new one when the terms change or the form opens again", async () => {
    const proposable = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "s1", sponsorName: "Harbor Bank" }];
    const proposed: { idempotency_key?: string; name?: string }[] = [];
    const acts: LiquidityActions = { ...actions().a, propose: async (input) => (proposed.push(input), { error: "Couldn't reach Mynt. Please try again." }) };
    render(<EarnTable tab="my-pools" data={{ ...builderData, builder: { ...builderData.builder!, proposable } }} actions={acts} />);
    const open = () => act(async () => void fireEvent.click(document.querySelector('[data-cta="propose"]')!));
    const submit = () => act(async () => void fireEvent.click(document.querySelector('[data-form-drawer="propose"] [data-sheet-submit]')!));
    const rename = (name: string) => act(async () => void fireEvent.change(document.querySelector('[data-form-drawer="propose"] [data-field="name"]')!, { target: { value: name } }));
    await open();
    await rename("Card float");
    await submit();
    await submit();
    expect(proposed.map((p) => p.name)).toEqual(["Card float", "Card float"]);
    expect(proposed[0].idempotency_key).toMatch(/^[A-Za-z0-9_-]{8,200}$/);
    expect(proposed[1].idempotency_key).toBe(proposed[0].idempotency_key);
    await rename("Card float two");
    await submit();
    expect(proposed[2].idempotency_key).not.toBe(proposed[0].idempotency_key);
    // Cancel with changes in it asks first (Pajamas' discard prompt); discarding closes it.
    await act(async () => void fireEvent.click(document.querySelector('[data-form-drawer="propose"] [data-sheet-cancel]')!));
    await act(async () => void fireEvent.click(document.querySelector("[data-discard-confirm]")!));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    await open();
    await rename("Card float");
    await submit();
    expect(new Set(proposed.map((p) => p.idempotency_key)).size).toBe(3);
  });

  it("a proposal whose component lost its sponsorship can't be sent", () => {
    const proposal = { kind: "proposal", id: "p2", poolName: "Gone", productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "22222222-2222-4222-8222-222222222222", sponsorName: null, sandbox: true, terms: { product_id: "card-credit", component_key: "lending", name: "Gone", sandbox: true, min_reserve_bps: 2000, min_reserve_floor_cents: 0, notice_period_days: 0, min_commitment_cents: 100, max_commitment_cents: 200 } } as Draft;
    render(<StrategiesTab data={builderData} drafts={[proposal]} actions={actions().a} />);
    expect(document.querySelector('[data-draft-row="p2"] [data-draft-status]')!.textContent).toBe("This component has no approved sponsorship any more, so it can't have a pool.");
    fireEvent.click(document.querySelector('[data-review="p2"]')!);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  // The hashed key only ever keyed this browser's old copies; Mynt knows the user from the session, so a
  // user with no wallets list (no key) still keeps their chats and has Past conversations.
  it("without the browser's hashed key (no wallets list), the chat is still saved and Past conversations is there", async () => {
    server.seed("earn", thread(OLD, "Older question", "2026-11-20T10:00:00Z"));
    render(<Earn data={lpData} />);
    await settle();
    expect(historyButton()).toBeTruthy();
    await act(async () => void fireEvent.click(document.querySelector('[data-chip="$50k, 90-day lock-in, US credit"]')!));
    await settle(100);
    expect(server.posts.length).toBeGreaterThan(0);
    expect(server.list("earn").map((t) => t.title)).toEqual(["$50k, 90-day lock-in, US credit", "Older question"]);
    await act(async () => void fireEvent.click(historyButton()));
    expect([...document.querySelectorAll('[data-dialog="history"] [data-thread-title]')].map((t) => t.textContent)).toEqual(["$50k, 90-day lock-in, US credit", "Older question"]);
  });

  it("picking the conversation already open reads it back again (not a no-op)", async () => {
    server.seed("earn", thread(OLD, "Older question", "2026-11-20T10:00:00Z"));
    render(<Earn data={lpData} />);
    await settle();
    await act(async () => void fireEvent.click(historyButton()));
    await act(async () => void fireEvent.click(document.querySelector(`[data-dialog="history"] [data-thread="${OLD}"]`)!));
    await settle();
    expect(document.body.textContent).toContain("About Older question.");
    // Mynt's copy changed meanwhile (another tab): picking the open one again shows it.
    server.seed("earn", { ...thread(OLD, "Older question", "2026-11-20T10:00:00Z"), messages: [...msgs("Older question"), ...msgs("A later question")] });
    await act(async () => void fireEvent.click(historyButton()));
    await act(async () => void fireEvent.click(document.querySelector(`[data-dialog="history"] [data-thread="${OLD}"]`)!));
    await settle();
    expect(document.body.textContent).toContain("About A later question.");
  });

  it("a conversation that can't be read says so in the chat, and the open chat stays", async () => {
    server.seed("earn", thread(OLD, "Older question", "2026-11-20T10:00:00Z"));
    render(<Earn data={lpData} />);
    await settle();
    await act(async () => void fireEvent.click(historyButton()));
    server.state.down = true;
    await act(async () => void fireEvent.click(document.querySelector(`[data-dialog="history"] [data-thread="${OLD}"]`)!));
    await settle();
    const alert = document.querySelector("[data-thread-error]")!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("Couldn't open that conversation. Try again.");
    expect(document.body.textContent).not.toContain("About Older question.");
    // Trying again once Mynt answers opens it, and the message goes.
    server.state.down = false;
    await act(async () => void fireEvent.click(historyButton()));
    await act(async () => void fireEvent.click(document.querySelector(`[data-dialog="history"] [data-thread="${OLD}"]`)!));
    await settle();
    expect(document.body.textContent).toContain("About Older question.");
    expect(document.querySelector("[data-thread-error]")).toBeNull();
  });
});

describe("approval: My strategies' statuses, Decline and the approval sheet; My pools' Approval column", () => {
  const steps = (root: ParentNode) => [...root.querySelectorAll("[data-approval-steps] [data-step]")].map((s) => `${s.getAttribute("data-step")}:${s.getAttribute("data-step-state")}`);

  it("the approval sheet shows what will happen and where it stands; Approve sends once, with the key kept", async () => {
    let answer!: (r: { ok: true; reply: unknown } | { error: string }) => void;
    const calls: Record<string, unknown>[] = [];
    const a: LiquidityActions = { ...actions().a, commit: (input) => (calls.push(input), new Promise((r) => (answer = r))) };
    const outcomes: Record<string, DraftOutcome> = {};
    function Tab() {
      const [o, setO] = useState<Record<string, DraftOutcome>>({});
      Object.assign(outcomes, o);
      return <StrategiesTab data={lpData} drafts={[draft()]} actions={a} outcomes={o} onOutcome={(id, x) => setO((all) => ({ ...all, [id]: x }))} />;
    }
    render(<Tab />);
    // The row needs the user: a primary Review, and Decline.
    const row = document.querySelector('[data-draft-row="d1"]')!;
    expect(row.querySelector("[data-draft-status]")!.getAttribute("data-approval-status")).toBe("needs-approval");
    expect(row.querySelector("[data-review]")!.getAttribute("data-variant")).toBe("default");
    expect(row.querySelector("[data-row-decline]")!.textContent).toBe("Decline");
    fireEvent.click(row.querySelector("[data-review]")!);
    const sheet = document.querySelector('[data-sheet="draft"]')!;
    expect(screen.getByRole("heading", { name: "Approve commitment" })).toBeTruthy();
    // Steps (rails: no wallet step), Review current.
    expect(steps(sheet)).toEqual(["Review:current", "Approve:todo", "Done:todo"]);
    // The summary: amount, pool, terms, where the money comes from, and the reserve and notice effects.
    const summary = sheet.querySelector("[data-approval-summary]")!;
    expect([...summary.querySelectorAll("[data-summary-row]")].map((r) => r.getAttribute("data-summary-row"))).toEqual(["pool", "amount", "lock-in", "notice", "limits", "reserve", "from", "effect"]);
    expect(summary.querySelector("[data-draft-amount]")!.textContent).toBe("$50,000.00");
    expect(summary.textContent).toContain("20% of obligations, at least $0.00");
    expect(summary.textContent).toContain("NY");
    expect(summary.querySelector("[data-approval-effect]")!.textContent).toContain("minimum reserve");
    // Footer: Approve (primary) and Decline.
    const footer = sheet.querySelector("[data-approval-footer]")!;
    expect([...footer.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Approve", "Decline"]);
    // Two clicks before Mynt answers send it once; while it's sending, the row says so and can't be declined.
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(1);
    expect(steps(sheet)).toEqual(["Review:done", "Approve:current", "Done:todo"]);
    expect(document.querySelector('[data-draft-row="d1"] [data-draft-status]')!.textContent).toBe("Sending…");
    expect((document.querySelector('[data-draft-row="d1"] [data-row-decline]') as HTMLButtonElement).disabled).toBe(true);
    // A network error: red Failed, the reason in its tooltip; the retry goes with the same key.
    await act(async () => answer({ error: "Couldn't reach Mynt." }));
    const failed = document.querySelector('[data-draft-row="d1"] [data-draft-status]')!;
    expect(failed.textContent).toBe("Failed");
    expect(failed.getAttribute("data-tone")).toBe("red");
    expect(failed.getAttribute("title")).toBe("Couldn't reach Mynt.");
    expect(steps(sheet)).toEqual(["Review:done", "Approve:failed", "Done:todo"]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(2);
    expect(calls[1].idempotency_key).toBe(calls[0].idempotency_key);
    await act(async () => answer({ ok: true, reply: { movement_id: "m1" } }));
    expect(steps(sheet)).toEqual(["Review:done", "Approve:done", "Done:done"]);
    expect(document.querySelector('[data-draft-row="d1"] [data-draft-status]')!.textContent).toBe("Sent");
    expect(outcomes.d1.key).toBe(calls[0].idempotency_key);
  });

  it("Decline marks a draft declined: never sent, kept in the table as Declined, and still so in a restored thread", async () => {
    window.localStorage.clear();
    saveTiming.delayMs = 5;
    const server = fakeThreads();
    vi.stubGlobal("fetch", server.fetcher);
    const { a, calls } = actions();
    const two = [...withDraft(draft()), { id: "a2", role: "assistant", parts: [{ type: "data-earn-draft", data: draft({ id: "d2", amountCents: 200_000 }) } as never] }] as UIMessage[];
    render(<Earn data={lpData} messages={two} acts={a} initialTab="my-strategies" owner="u1" />);
    // From the row.
    await act(async () => void fireEvent.click(document.querySelector('[data-row-decline="d1"]')!));
    const row = document.querySelector('[data-draft-row="d1"]')!;
    expect(row.querySelector("[data-draft-status]")!.textContent).toBe("Declined");
    expect(row.querySelector("[data-draft-status]")!.getAttribute("data-tone")).toBe("gray");
    expect((row.querySelector("[data-row-decline]") as HTMLButtonElement).disabled).toBe(true);
    expect(row.querySelector("[data-review]")!.getAttribute("data-variant")).toBe("outline");
    // Its sheet: declined, and Approve is off.
    fireEvent.click(row.querySelector("[data-review]")!);
    expect(document.querySelector("[data-draft-declined]")).toBeTruthy();
    expect(steps(document.querySelector('[data-sheet="draft"]')!)).toEqual(["Review:done", "Approve:declined", "Done:todo"]);
    const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await act(async () => void fireEvent.click(approve));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    // From the sheet's footer: it closes, declined.
    fireEvent.click(document.querySelector('[data-review="d2"]')!);
    await act(async () => void fireEvent.click(document.querySelector('[data-sheet="draft"] [data-decline="d2"]')!));
    expect(document.querySelector('[data-sheet="draft"]')).toBeNull();
    expect(document.querySelector('[data-draft-row="d2"] [data-draft-status]')!.textContent).toBe("Declined");
    expect(calls).toHaveLength(0);
    // The thread keeps it declined.
    await act(async () => new Promise((r) => setTimeout(r, 60)));
    const kept = server.list("earn")[0];
    expect(kept.outcomes.d1).toEqual({ key: null, sent: null, declined: true });
    cleanup();
    render(<Earn data={lpData} acts={a} owner="u1" />);
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Past conversations" })));
    await act(async () => void fireEvent.click(document.querySelector(`[data-thread="${kept.id}"]`)!));
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    fireEvent.click(document.querySelector('[data-panel-tab="my-strategies"]')!);
    expect(document.querySelector('[data-draft-row="d1"] [data-draft-status]')!.textContent).toBe("Declined");
    fireEvent.click(document.querySelector('[data-review="d1"]')!);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Approve" })));
    expect(calls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it("a pool proposal's approval sheet: steps and summary, then the prefilled form with Approve and Decline", () => {
    const options = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "22222222-2222-4222-8222-222222222222", sponsorName: "Sponsor Bank" }];
    const terms = { product_id: "card-credit", component_key: "lending", name: "Card float", sandbox: true, min_reserve_bps: 2000, min_reserve_floor_cents: 0, notice_period_days: 30, min_commitment_cents: 100_000, max_commitment_cents: 10_000_000 };
    const proposal = { kind: "proposal", id: "p5", poolName: "Card float", productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: options[0].sponsorId, sponsorName: "Sponsor Bank", sandbox: true, terms } as Draft;
    render(<StrategiesTab data={{ ...builderData, builder: { ...builderData.builder!, proposable: options } }} drafts={[proposal]} actions={actions().a} />);
    fireEvent.click(document.querySelector('[data-review="p5"]')!);
    const sheet = document.querySelector('[data-sheet="draft"]')!;
    expect(steps(sheet)).toEqual(["Review:current", "Approve:todo", "Done:todo"]);
    const summary = sheet.querySelector("[data-approval-summary]")!;
    expect(summary.textContent).toContain("Card credit · lending");
    expect(summary.textContent).toContain("Sponsor Bank must approve it");
    // The consequence is said once, in the summary.
    expect(sheet.querySelectorAll("[data-consequence]")).toHaveLength(0);
    const form = sheet.querySelector('[data-form="propose"]')!;
    expect([...form.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Approve", "Decline"]);
  });

  it("My pools has an Approval column: each pool's steps, compact, its current step named", () => {
    const at = (over: Record<string, unknown>) => fromPools([{ ...base, ...over }]).map((p) => ({ ...p, productLine: null, queueLength: null, health: null }))[0];
    const mine = [
      at({ id: "a0000000-0000-4000-8000-000000000001", name: "Proposed", approved_at: null, status: "paused", pause_kind: "awaiting_approval", offering_cleared: false }),
      at({ id: "a0000000-0000-4000-8000-000000000002", name: "Uncleared", offering_cleared: false }),
      at({ id: "a0000000-0000-4000-8000-000000000003", name: "Sandbox", sandbox: true, offering_cleared: false }),
      at({ id: "a0000000-0000-4000-8000-000000000004", name: "Health check", status: "paused", pause_kind: "health" }),
    ];
    render(<EarnTable tab="my-pools" data={{ ...builderData, builder: { ...builderData.builder!, pools: mine } }} actions={actions().a} />);
    expect([...document.querySelectorAll("thead th")].map((th) => th.textContent).slice(0, 4)).toEqual(["Pool", "State", "Approval", "Status"]);
    const cell = (id: string) => document.querySelector(`[data-pool="${id}"] [data-approval]`)!;
    const of = (id: string) => [steps(cell(id)), cell(id).querySelector("[data-step-at]")!.textContent];
    expect(of(mine[0].id)).toEqual([["Proposed:done", "Sponsor approved:current", "Admin approved:todo", "Open:todo"], "Sponsor approved"]);
    expect(of(mine[1].id)).toEqual([["Proposed:done", "Sponsor approved:done", "Admin approved:current", "Open:done"], "Admin approved"]);
    expect(of(mine[2].id)).toEqual([["Proposed:done", "Sponsor approved:done", "Admin approved:skipped", "Open:done"], "Open"]);
    expect(of(mine[3].id)).toEqual([["Proposed:done", "Sponsor approved:done", "Admin approved:done", "Open:current"], "Open"]);
    // The compact steps say every step's name and state to a screen reader.
    expect(cell(mine[0].id).querySelector("[data-approval-steps]")!.getAttribute("aria-label")).toContain("Sponsor approved: waiting for the sponsoring licence provider");
    // No server action exists for a builder on a pool that isn't open yet, so the row offers none.
    expect(document.querySelector("[data-pool] button")).toBeNull();
  });

  it("Pools shows a liquidity provider's waiting withdrawal requests with the status component", () => {
    const withRequests: LiquidityData = { ...lpData, provider: { ...lpData.provider!, withdrawals: fromWithdrawals([{ id: "w1", pool_id: POOL, seq: 1, amount_cents: 100_000, settled_cents: 0, status: "parked", eligible_at: null }]) } };
    render(<PoolsTab data={withRequests} poolIds={null} actions={actions().a} />);
    const status = document.querySelector(`[data-pool-row="${POOL}"] [data-waiting-requests]`)!;
    expect(status.getAttribute("data-approval-status")).toBe("waiting");
    expect(status.getAttribute("data-tone")).toBe("amber");
    expect(status.textContent).toBe("1 withdrawal request: 1 parked");
  });
});

describe("cancelling a withdrawal request and answering a state correction, from Pools", () => {
  const steps = (root: ParentNode) => [...root.querySelectorAll("[data-approval-steps] [data-step]")].map((s) => `${s.getAttribute("data-step")}:${s.getAttribute("data-step-state")}`);
  const W1 = "55555555-5555-4555-8555-555555555551";
  const W2 = "55555555-5555-4555-8555-555555555552";
  const W3 = "55555555-5555-4555-8555-555555555553";
  const C = "66666666-6666-4666-8666-666666666666";
  const withRequests: LiquidityData = {
    ...lpData,
    provider: {
      ...lpData.provider!,
      canCancel: true,
      canRespond: true,
      withdrawals: fromWithdrawals([
        { id: W1, seq: 3, pool_id: POOL, pool_name: "Card float", amount_cents: 100_000, status: "queued", eligible_at: "2027-02-12T00:00:00Z", settled_cents: 0, sandbox: false },
        { id: W2, seq: 4, pool_id: POOL, pool_name: "Card float", amount_cents: 50_000, status: "parked", eligible_at: null, settled_cents: 0, waiting_reason: "The rail doesn't serve this state", sandbox: false },
        { id: W3, seq: 5, pool_id: POOL, pool_name: "Card float", amount_cents: 20_000, status: "paying", eligible_at: null, settled_cents: 0, sandbox: false },
      ]),
    },
  };
  const withCorrection: LiquidityData = {
    ...withRequests,
    provider: {
      ...withRequests.provider!,
      positions: fromPositions([
        {
          pool_id: POOL,
          name: "Card float",
          product_id: "card-credit",
          state: "us-ny",
          balance_cents: 500_000,
          available_to_withdraw_cents: 200_000,
          state_corrections_to_answer: [{ id: C, from_state: "us-ny", to_state: "us-nj", source: "sponsor_corrected", status: "pending", reason: "Your firm's address is in New Jersey", dispute_until: null, answer_with: "respond_to_state_correction" }],
        },
      ]),
    },
  };
  const openDetails = async () => {
    await act(async () => void fireEvent.click(document.querySelector(`[data-row-details="${POOL}"]`)!));
    return document.querySelector('[data-sheet="position-details"]')!;
  };

  it("a queued or parked request has Cancel request, a paying one doesn't; it opens the approval sheet and sends once", async () => {
    let answer!: (r: { ok: true; reply: unknown } | { error: string }) => void;
    const sent: string[] = [];
    const a: LiquidityActions = { ...actions().a, cancel: (id) => (sent.push(id), new Promise((r) => (answer = r))) };
    render(<PoolsTab data={withRequests} poolIds={null} actions={a} />);
    const details = await openDetails();
    expect(details.querySelector(`[data-cancel-request="${W1}"]`)!.textContent).toBe("Cancel request");
    expect(details.querySelector(`[data-cancel-request="${W2}"]`)!.textContent).toBe("Cancel request");
    expect(details.querySelector(`[data-cancel-request="${W3}"]`)).toBeNull();
    await act(async () => void fireEvent.click(details.querySelector(`[data-cancel-request="${W1}"]`)!));
    const sheet = document.querySelector('[data-sheet="cancel-request"]')!;
    expect(screen.getByRole("heading", { name: "Cancel withdrawal request" })).toBeTruthy();
    expect(steps(sheet)).toEqual(["Review:current", "Cancel:todo", "Done:todo"]);
    const summary = sheet.querySelector("[data-approval-summary]")!;
    expect([...summary.querySelectorAll("[data-summary-row]")].map((r) => r.getAttribute("data-summary-row"))).toEqual(["pool", "amount", "place", "status", "effect"]);
    expect(summary.querySelector("[data-cancel-pool]")!.textContent).toBe("Card float");
    expect(summary.querySelector("[data-cancel-amount]")!.textContent).toBe("$1,000.00");
    expect(summary.querySelector("[data-cancel-place]")!.textContent).toBe("#3");
    expect(summary.querySelector("[data-approval-effect]")!.textContent).toContain("leaves the queue");
    const footer = sheet.querySelector("[data-approval-footer]")!;
    expect([...footer.querySelectorAll("button")].map((b) => [b.textContent, b.getAttribute("data-variant")])).toEqual([
      ["Cancel request", "destructive"],
      ["Keep it", "outline"],
    ]);
    // Two clicks before Mynt answers send it once.
    await act(async () => void fireEvent.click(footer.querySelector("[data-confirm-cancel]")!));
    await act(async () => void fireEvent.click(footer.querySelector("[data-confirm-cancel]")!));
    expect(sent).toEqual([W1]);
    expect(steps(sheet)).toEqual(["Review:done", "Cancel:current", "Done:todo"]);
    await act(async () => answer({ ok: true, reply: { withdrawal_id: W1, status: "cancelled" } }));
    expect(steps(document.querySelector('[data-sheet="cancel-request"]')!)).toEqual(["Review:done", "Cancel:done", "Done:done"]);
    expect(document.querySelector("[data-answer-done]")!.textContent).toContain("Cancelled");
    expect(sent).toEqual([W1]);
    // Back to the position.
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Back to position" })));
    expect(document.querySelector('[data-sheet="position-details"]')).toBeTruthy();
  });

  it("Keep it closes the cancellation without calling Mynt; a refusal is shown and may be tried again", async () => {
    const sent: string[] = [];
    let reply: { ok: true; reply: unknown } | { error: string } = { error: "That request is paying; only a queued request can be cancelled" };
    const a: LiquidityActions = { ...actions().a, cancel: async (id) => (sent.push(id), reply) };
    render(<PoolsTab data={withRequests} poolIds={null} actions={a} />);
    const details = await openDetails();
    await act(async () => void fireEvent.click(details.querySelector(`[data-cancel-request="${W2}"]`)!));
    expect(document.querySelector('[data-sheet="cancel-request"] [data-cancel-place]')!.textContent).toBe("#4");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Keep it" })));
    expect(document.querySelector('[data-sheet="cancel-request"]')).toBeNull();
    expect(document.querySelector('[data-sheet="position-details"]')).toBeTruthy();
    expect(sent).toEqual([]);
    // A refusal: Failed, Mynt's words, and the button again.
    await act(async () => void fireEvent.click(document.querySelector(`[data-cancel-request="${W2}"]`)!));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Cancel request" })));
    expect(screen.getByRole("alert").textContent).toBe("That request is paying; only a queued request can be cancelled");
    expect(steps(document.querySelector('[data-sheet="cancel-request"]')!)).toEqual(["Review:done", "Cancel:failed", "Done:todo"]);
    reply = { ok: true, reply: null };
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Cancel request" })));
    expect(sent).toEqual([W2, W2]);
  });

  it("without Mynt's cancel_withdrawal the button is off, saying why", async () => {
    const a: LiquidityActions = { ...actions().a, cancel: async () => ({ ok: true, reply: null }) };
    render(<PoolsTab data={{ ...withRequests, provider: { ...withRequests.provider!, canCancel: false } }} poolIds={null} actions={a} />);
    const details = await openDetails();
    const b = details.querySelector(`[data-cancel-request="${W1}"]`) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Cancelling a withdrawal request comes with Mynt's next update");
  });

  it("a pending state correction shows Needs your answer on its row; Respond shows what Mynt proposes and sends the chosen answer once", async () => {
    let answer!: (r: { ok: true; reply: unknown } | { error: string }) => void;
    const sent: { id: string; answer: { accept: boolean; reason?: string } }[] = [];
    const a: LiquidityActions = { ...actions().a, cancel: async () => ({ ok: true, reply: null }), respond: (id, x) => (sent.push({ id, answer: x }), new Promise((r) => (answer = r))) };
    render(<PoolsTab data={withCorrection} poolIds={null} actions={a} />);
    const row = document.querySelector(`[data-pool-row="${POOL}"]`)!;
    const status = row.querySelector("[data-correction-status]")!;
    expect(status.textContent).toBe("Needs your answer");
    expect(status.getAttribute("data-approval-status")).toBe("needs-answer");
    expect(status.getAttribute("title")).toBe("US state NY → NJ");
    // The other pool, without a position, has none.
    expect(document.querySelector(`[data-pool-row="${UNCLEARED}"] [data-correction-status], [data-row-respond="${UNCLEARED}"]`)).toBeNull();
    expect(row.querySelector(`[data-row-respond="${POOL}"]`)!.textContent).toBe("Respond");
    await act(async () => void fireEvent.click(row.querySelector(`[data-row-respond="${POOL}"]`)!));
    const sheet = document.querySelector('[data-sheet="state-correction"]')!;
    expect(screen.getByRole("heading", { name: "Respond to state correction" })).toBeTruthy();
    expect(steps(sheet)).toEqual(["Review:current", "Answer:todo", "Done:todo"]);
    const summary = sheet.querySelector("[data-approval-summary]")!;
    // Only what Mynt gave: no dispute deadline on a pending correction.
    expect([...summary.querySelectorAll("[data-summary-row]")].map((r) => r.getAttribute("data-summary-row"))).toEqual(["pool", "change", "source", "status", "why", "effect"]);
    expect(summary.querySelector("[data-correction-change]")!.textContent).toBe("NY → NJ");
    expect(summary.querySelector("[data-correction-reason]")!.textContent).toBe("Your firm's address is in New Jersey");
    expect(summary.textContent).toContain("The pool's sponsor");
    const footer = sheet.querySelector("[data-approval-footer]")!;
    expect([...footer.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Accept correction", "Dispute correction"]);
    fireEvent.change(sheet.querySelector("[data-correction-reason-input]")!, { target: { value: "  Our office is still in New York " } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Dispute correction" })));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Dispute correction" })));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Accept correction" })));
    expect(sent).toEqual([{ id: C, answer: { accept: false, reason: "Our office is still in New York" } }]);
    expect(steps(sheet)).toEqual(["Review:done", "Answer:current", "Done:todo"]);
    await act(async () => answer({ ok: true, reply: { correction_id: C, status: "disputed" } }));
    expect(steps(document.querySelector('[data-sheet="state-correction"]')!)).toEqual(["Review:done", "Answer:done", "Done:done"]);
    expect(document.querySelector("[data-answer-done]")!.textContent).toBe("Disputed. Nothing changed.");
    expect(sent).toHaveLength(1);
  });

  it("an admin's applied correction says until when it can be disputed; Accept sends accept without a reason; Details lists it with Respond", async () => {
    const sent: { id: string; answer: { accept: boolean; reason?: string } }[] = [];
    const a: LiquidityActions = { ...actions().a, respond: async (id, x) => (sent.push({ id, answer: x }), { ok: true, reply: null }) };
    const applied: LiquidityData = {
      ...withCorrection,
      provider: {
        ...withCorrection.provider!,
        positions: fromPositions([{ pool_id: POOL, name: "Card float", product_id: "card-credit", state: "us-nj", balance_cents: 500_000, state_corrections_to_answer: [{ id: C, from_state: "us-ny", to_state: "us-nj", source: "admin_corrected", status: "applied", reason: null, dispute_until: "2026-12-05T00:00:00.000Z" }] }]),
      },
    };
    render(<PoolsTab data={applied} poolIds={null} actions={a} />);
    const details = await openDetails();
    const item = details.querySelector(`[data-correction="${C}"]`)!;
    expect(item.querySelector("[data-correction-status]")!.textContent).toBe("Needs your answer");
    await act(async () => void fireEvent.click(item.querySelector(`[data-respond="${C}"]`)!));
    const summary = document.querySelector('[data-sheet="state-correction"] [data-approval-summary]')!;
    expect([...summary.querySelectorAll("[data-summary-row]")].map((r) => r.getAttribute("data-summary-row"))).toEqual(["pool", "change", "source", "status", "until", "effect"]);
    expect(summary.textContent).toContain("A Mynt admin");
    expect(summary.textContent).toContain("2026-12-05");
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Accept correction" })));
    expect(sent).toEqual([{ id: C, answer: { accept: true } }]);
  });
});
