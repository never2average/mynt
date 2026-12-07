// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { check, field, fieldError, fill, stubBrowser, submitDrawer } from "./drawer-helpers";

// The agreements', Earn's and the reviews' add drawers on the shared drawer (components/form-drawer.tsx): Add commitment,
// Propose pool, and one Propose agreement drawer whatever the tab (Propose agreement, MSA, SLA).

vi.mock("sonner", () => ({ toast: { success: () => undefined }, Toaster: () => null }));
const { AddCommitmentDrawer } = await import("@/components/agreement-slas-view");
const { ProposePoolDrawer } = await import("@/components/earn-view");
const { ProposeSheet } = await import("@/components/propose-agreement-sheet");

beforeAll(stubBrowser);
afterEach(cleanup);

const AG = "11111111-1111-4111-8111-111111111111";
const okFetch = (sent: unknown[]) => (async (url: string, init: RequestInit) => (sent.push({ url, body: JSON.parse(String(init.body)) }), new Response(JSON.stringify({ ok: true, message: "Added." }), { status: 200 }))) as unknown as typeof fetch;

describe("Add commitment", () => {
  it("is titled as its button, checks its fields on submit, offers Add another and posts the commitment", async () => {
    const sent: unknown[] = [];
    render(<AddCommitmentDrawer agreementId={AG} title="A commitment of the SLA with Lead Bank." onClose={() => undefined} onDone={() => undefined} fetcher={okFetch(sent)} />);
    expect(document.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Add commitment");
    expect(document.querySelector("[data-add-another]")).not.toBeNull();
    expect(document.querySelector("[data-form-field=unit] label")!.textContent).toBe("Unit(optional)");
    expect(field("remedy")!.tagName).toBe("TEXTAREA");
    await submitDrawer();
    expect(sent).toEqual([]);
    expect(fieldError("metric")).toBe("Name the metric, in 3 characters or more.");
    expect(fieldError("target")).toBe("Give the target, for example 99.9.");
    expect(fieldError("source")).toBe("Say where it's measured from, in 3 characters or more.");
    expect(document.activeElement).toBe(field("metric"));
    await fill("metric", "Ledger API availability");
    await fill("target", "99.9");
    await fill("unit", "%");
    await fill("source", "The provider's status page");
    await submitDrawer();
    expect(sent).toEqual([{ url: "/api/agreement-slas", body: { agreement_id: AG, metric: "Ledger API availability", target: 99.9, unit: "%", measurement_window: "monthly", measurement_source: "The provider's status page", remedy: "" } }]);
  });
});

describe("Propose pool", () => {
  const options = [{ productId: "card-credit", productName: "Card credit", componentKey: "lending", sponsorId: "s1", sponsorName: "Harbor Bank" }];
  it("says what proposing does, puts Mynt's rules on the field they're about, and keeps one key for a retry", async () => {
    const proposed: { idempotency_key?: string; min_reserve_bps?: number }[] = [];
    const actions = { propose: async (input: never) => (proposed.push(input), { error: "Couldn't reach Mynt. Please try again." }) } as never;
    render(<ProposePoolDrawer options={options} actions={actions} onClose={() => undefined} newKey={(() => { let n = 0; return () => `key-${++n}`; })()} />);
    expect(document.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Propose pool");
    expect(document.querySelector("[data-consequence]")!.textContent).toContain("Harbor Bank must approve it");
    await fill("name", "Card float");
    await fill("reservePercent", "lots");
    await submitDrawer();
    expect(proposed).toEqual([]);
    expect(fieldError("reservePercent")).toBe("Minimum reserve is a percentage of obligations, like 20 or 12.5.");
    await fill("reservePercent", "12.5");
    await submitDrawer();
    await submitDrawer();
    expect(proposed.map((p) => [p.idempotency_key, p.min_reserve_bps])).toEqual([["key-1", 1250], ["key-1", 1250]]);
    expect(document.querySelector("[data-sheet-error]")!.textContent).toBe("Couldn't reach Mynt. Please try again.");
  });
});

describe("Propose agreement, MSA and SLA: one drawer", () => {
  const targets = [{ side: "app" as const, id: "f1", name: "Lead Bank", apps: [{ id: "a1", name: "Cards", productIds: ["p1"] }] }];
  it("takes the tab's button as its title, needs a product for a program agreement and posts to /api/agreements", async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    render(<ProposeSheet open title="Propose SLA" targets={targets} kinds={["sla"]} onClose={() => undefined} onDone={() => undefined} fetcher={okFetch(sent)} />);
    expect(document.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Propose SLA");
    expect(document.querySelector("[data-form-field=products]")).toBeNull(); // an SLA covers no products
    await fill("terms", "Ledger availability commitments");
    await check("scopes", "technology");
    await submitDrawer();
    expect(sent[0]).toEqual({ url: "/api/agreements", body: { side: "app", target_id: "f1", app_id: "a1", kind: "sla", scopes: ["technology"], products: [], terms_summary: "Ledger availability commitments" } });
    cleanup();
    sent.length = 0;
    render(<ProposeSheet open targets={targets} kinds={["program", "data_sharing"]} onClose={() => undefined} onDone={() => undefined} fetcher={okFetch(sent)} />);
    expect(document.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Propose agreement");
    await fill("terms", "Lead Bank's card program terms");
    await check("scopes", "manpower");
    await fill("document", "http://not-https");
    await submitDrawer();
    expect(sent).toEqual([]);
    expect(fieldError("products")).toBe("A program agreement covers at least one product.");
    expect(fieldError("document")).toBe("A link that starts with https://");
  });
});
