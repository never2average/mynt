// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { clickAction, rowMenuItems } from "./row-menu";
import type { Session } from "@/lib/session-store";

// The licence provider's side of app agreements: the Licences page's Agreements tab (what apps' workspaces proposed
// to or made with their firm), its row actions (Review agreement, Accept, Decline, Sign, End agreement), the routes
// behind them (same origin, a signed-in licence provider, only agreements Mynt lists to their firm, strict bodies),
// and who sees the tab.

const PROPOSED = "11111111-1111-4111-8111-111111111111";
const ACCEPTED = "22222222-2222-4222-8222-222222222222";
const SIGNED = "33333333-3333-4333-8333-333333333333";
const ENDED = "44444444-4444-4444-8444-444444444444";
const NOT_OURS = "55555555-5555-4555-8555-555555555555";

const REPLY = {
  entity_id: "e1",
  agreements: [
    { id: PROPOSED, kind: "program", status: "proposed", app: { id: "a1", name: "Cards" }, workspace: { id: "w1", name: "Acme Labs" }, products: [{ id: "p1", name: "Card" }], scopes: ["technology", "financial_regulatory_operations"], terms_summary: "Lead Bank's card program, standard terms", document_url: "https://docs.example.com/p.pdf", effective_from: "2026-12-01", effective_to: null, signatures: { app_side: false, counterparty_side: false } },
    { id: ACCEPTED, kind: "program", status: "accepted", app: { id: "a2", name: "Savings" }, workspace: { id: "w2", name: "Beta Co" }, products: [{ id: "p2", name: "Savings" }], terms_summary: "Savings program", document_url: "http://docs.example.com/plain.pdf", effective_from: null, effective_to: null, signatures: { app_side: true, counterparty_side: false } },
    { id: SIGNED, kind: "data_sharing", status: "signed", app: { id: "a1", name: "Cards" }, workspace: { id: "w1", name: "Acme Labs" }, products: [], scopes: ["manpower"], terms_summary: "Data sharing", signatures: { app_side: true, counterparty_side: true } },
    { id: ENDED, kind: "program", status: "terminated", app: { id: "a3", name: "Old" }, workspace: null, products: [], terms_summary: "Old program", termination_reason: "Program wound down", signatures: { app_side: true, counterparty_side: true } },
  ],
};

const fake = { session: undefined as Session | undefined, sameOrigin: true, tools: [] as { name: string }[], calls: [] as { name: string; args: Record<string, unknown> }[], refuse: null as string | null };
vi.mock("@/lib/session", () => ({ currentSession: async () => fake.session, fromOwnOrigin: () => fake.sameOrigin, setSessionCookie: () => undefined }));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: fake.tools }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      fake.calls.push({ name, args });
      const ok = (d: unknown) => ({ content: [{ type: "text", text: JSON.stringify(d) }] });
      if (name === "list_app_agreements") return ok(REPLY);
      if (fake.refuse) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: fake.refuse }) }] };
      return ok({ id: args.agreement_id, status: "accepted" });
    },
    close: async () => undefined,
  }),
}));

const { lpAgreementsFrom, isLicenceProvider } = await import("@/lib/lp-agreements");
const view = await import("@/components/lp-agreements-view");
const listRoute = await import("@/app/api/agreements/route");
const actionRoute = await import("@/app/api/agreements/[agreementId]/route");
const { licencesTabOf, seesLicences } = await import("@/lib/licences-tabs");
const { pageGateFor } = await import("@/components/studio-gates");

const LP_SESSION = { id: "s", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" }, roles: ["license_provider"], rolesAt: Date.now() } as Session;
beforeEach(() => {
  fake.session = { ...LP_SESSION };
  fake.sameOrigin = true;
  fake.tools = [{ name: "list_app_agreements" }, { name: "respond_to_app_agreement" }, { name: "sign_app_agreement" }, { name: "terminate_app_agreement" }];
  fake.calls = [];
  fake.refuse = null;
});
afterEach(() => cleanup());

const ROWS = lpAgreementsFrom(REPLY)!;

describe("the provider's agreements", () => {
  it("reads each with its app, developer workspace, products, kind, status in words and what the firm may do now", () => {
    expect(ROWS.map((r) => [r.appName, r.workspace, r.products, r.kind, r.status, r.actions])).toEqual([
      ["Cards", "Acme Labs", ["Card"], "Program agreement", "Proposed: waiting for your answer", ["accept", "decline"]],
      ["Savings", "Beta Co", ["Savings"], "Program agreement", "Accepted: waiting for signatures", ["sign", "end"]],
      ["Cards", "Acme Labs", [], "Data sharing", "Signed", ["end"]],
      ["Old", "Unnamed workspace", [], "Program agreement", "Ended", []],
    ]);
    expect(ROWS[1].signatures).toBe("You haven't signed; the app's side signed");
    // Only https documents are linked.
    expect(ROWS[0].documentUrl).toBe("https://docs.example.com/p.pdf");
    expect(ROWS[1].documentUrl).toBeNull();
    expect(lpAgreementsFrom({ nope: true })).toBeNull();
    expect(isLicenceProvider(["license_provider"])).toBe(true);
    expect(isLicenceProvider(["developer"])).toBe(false);
  });

  it("the tab: one table, each row's labelled actions (Review agreement, Accept, Decline, Sign, End agreement) in its ⋯ menu", async () => {
    const html = renderToStaticMarkup(<view.LpAgreementsView rows={ROWS} />);
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect([...doc.querySelectorAll("th")].map((h) => h.textContent)).toEqual(["App", "Other party", "Products", "Kind", "Scope", "Status", "Effective", "Document", "Actions"]);
    // The Business agreements tab lists program and data-sharing agreements: all four here, each with one menu.
    expect(doc.querySelectorAll("[data-row-actions]").length).toBe(4);
    expect(doc.querySelector(`[data-lp-document="${PROPOSED}"]`)?.getAttribute("href")).toBe("https://docs.example.com/p.pdf");
    expect(doc.querySelector("[data-lp-waiting]")?.textContent).toContain("2 agreements wait for you");
    expect(html).toContain('aria-label="Search agreements"');
    expect(html).toContain("Export CSV");
    expect(renderToStaticMarkup(<view.LpAgreementsView rows={[]} />)).toContain("No agreements yet");
    render(<view.LpAgreementsView rows={ROWS} />);
    const menu = (id: string) => rowMenuItems(`[data-lp-agreement="${id}"]`);
    // A licence provider's own program agreement, still open, also takes an oversight audit requirement; the destructive actions come last.
    expect(await menu(PROPOSED)).toEqual(["Review agreement", "Accept", "Add audit requirement", "Decline"]);
    expect(await menu(ACCEPTED)).toEqual(["Review agreement", "Sign", "Add audit requirement", "End agreement"]);
    expect(await menu(SIGNED)).toEqual(["Review agreement", "End agreement"]);
    expect(await menu(ENDED)).toEqual(["Review agreement"]);
  });

  it("an empty list with someone to propose to: a title, one sentence and the same Propose button", () => {
    const targets = [{ side: "counterparty" as const, id: "w1", name: "Acme Labs", apps: [{ id: "a1", name: "Cards", productIds: [] }] }];
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(<view.LpAgreementsView rows={[]} targets={targets} ctaLabel="Propose MSA" />), "text/html");
    expect(doc.querySelector("[data-empty-title]")?.textContent).toBe("Propose your first MSA");
    expect(doc.querySelector("[data-empty-action] button")?.textContent).toBe(doc.querySelector("[data-propose-agreement]")?.textContent);
    expect(renderToStaticMarkup(<view.LpAgreementsView rows={ROWS} targets={targets} />)).not.toContain("data-empty-state");
  });

  it("search and the status filter narrow the rows; Export CSV writes what's shown", () => {
    expect(view.filterLpAgreements(ROWS, { query: "beta" }).map((r) => r.id)).toEqual([ACCEPTED]);
    expect(view.filterLpAgreements(ROWS, { status: ["signed"] }).map((r) => r.id)).toEqual([SIGNED]);
    expect(view.filterLpAgreements(ROWS, { query: "card", status: ["proposed"] }).map((r) => r.id)).toEqual([PROPOSED]);
    expect(view.filterLpAgreements(ROWS, { kind: ["data_sharing"] }).map((r) => r.id)).toEqual([SIGNED]);
    expect(view.lpAgreementsCsv([ROWS[0]]).split("\n")[1]).toContain("Cards,Acme Labs,Your firm's side,Them,Card,Program agreement,\"Technology, Financial regulatory operations\",Proposed,2026-12-01");
  });

  it("Review agreement shows the terms in full, with the same actions; Accept opens a sheet that posts to the firm's route", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, message: "Accepted." }), { status: 200 });
    }) as unknown as typeof fetch;
    let changed = 0;
    render(<view.LpAgreementsView rows={ROWS} onChanged={() => changed++} fetcher={fetcher} />);
    await clickAction(`[data-review="${PROPOSED}"]`);
    expect(screen.getByRole("heading", { name: "Review agreement" })).toBeTruthy();
    expect(document.querySelector("[data-agreement-terms]")?.textContent).toBe("Lead Bank's card program, standard terms");
    const inReview = document.querySelector(`[data-review-agreement="${PROPOSED}"] [data-agreement-action="accept"]`) as HTMLButtonElement;
    await act(async () => void fireEvent.click(inReview));
    expect(screen.getByRole("heading", { name: "Accept agreement" })).toBeTruthy();
    fireEvent.change(document.querySelector("[data-agreement-reason]")!, { target: { value: "Happy to" } });
    await act(async () => void fireEvent.click(document.querySelector('[data-agreement-action-submit="accept"]')!));
    expect(requests).toEqual([{ url: `/api/agreements/${PROPOSED}`, body: { action: "accept", note: "Happy to" } }]);
    expect(document.querySelector("[data-agreement-action-result]")?.textContent).toBe("Accepted.");
    expect(changed).toBe(1);
  });

  it("End agreement needs a reason", async () => {
    const requests: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, message: "Ended." }), { status: 200 });
    }) as unknown as typeof fetch;
    render(<view.LpAgreementsView rows={ROWS} fetcher={fetcher} />);
    await clickAction('[data-agreement-action="end"]', `[data-lp-agreement="${SIGNED}"]`);
    const submit = document.querySelector('[data-agreement-action-submit="end"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(document.querySelector("[data-agreement-reason]")!, { target: { value: "Program wound down" } });
    await act(async () => void fireEvent.click(submit));
    expect(requests).toEqual([{ action: "terminate", reason: "Program wound down" }]);
  });
});

describe("each agreement's scope", () => {
  it("reads the scopes in the list's order, in words, and an agreement from before scopes as Not set (never invented)", () => {
    expect(ROWS.map((r) => [r.scopes, r.scopeLabel])).toEqual([
      [["technology", "financial_regulatory_operations"], "Technology, Financial regulatory operations"],
      [[], "Not set"],
      [["manpower"], "Manpower"],
      [[], "Not set"],
    ]);
    // Unknown keys are dropped, and the order is the fixed list's.
    expect(lpAgreementsFrom({ agreements: [{ id: PROPOSED, scopes: ["financial_regulatory_operations", "bogus", "technology"] }] })![0].scopes).toEqual(["technology", "financial_regulatory_operations"]);
  });

  it("the table's Scope column, the Filters popover's Scope facet (with Not set), search, and the Review agreement card", async () => {
    const doc = new DOMParser().parseFromString(renderToStaticMarkup(<view.LpAgreementsView rows={ROWS} />), "text/html");
    expect(doc.querySelector(`[data-lp-scope="${PROPOSED}"]`)?.textContent).toBe("Technology, Financial regulatory operations");
    expect(doc.querySelector(`[data-lp-scope="${ACCEPTED}"]`)?.textContent).toBe("Not set");
    expect(view.SCOPE_FILTERS.map((o) => o.label)).toEqual(["Technology", "Manpower", "Financial regulatory operations", "Not set"]);
    expect(view.filterLpAgreements(ROWS, { scope: ["manpower"] }).map((r) => r.id)).toEqual([SIGNED]);
    expect(view.filterLpAgreements(ROWS, { scope: ["technology", "manpower"] }).map((r) => r.id)).toEqual([PROPOSED, SIGNED]);
    expect(view.filterLpAgreements(ROWS, { scope: [view.SCOPE_NONE] }).map((r) => r.id)).toEqual([ACCEPTED, ENDED]);
    expect(view.filterLpAgreements(ROWS, { query: "regulatory" }).map((r) => r.id)).toEqual([PROPOSED]);
    render(<view.LpAgreementsView rows={ROWS} />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Filters/ })));
    const facet = document.querySelector('[data-filters-menu] [data-facet="scope"]')!;
    expect(facet.querySelector("[data-facet-heading]")?.textContent).toBe("Scope");
    expect(facet.textContent).toContain("Financial regulatory operations");
    expect(facet.textContent).toContain("Not set");
    cleanup();
    render(<view.LpAgreementsView rows={ROWS} />);
    await clickAction(`[data-review="${SIGNED}"]`);
    expect(document.querySelector(`[data-review-agreement="${SIGNED}"] [data-agreement-scope]`)?.textContent).toBe("Manpower");
  });

  it("Change scope: only on one's own proposal, a labelled button opening a sheet that needs at least one scope and posts to the route", async () => {
    const mine = { ...ROWS[0], side: "app" as const, proposedBy: "app" as const, actions: ["withdraw" as const] };
    expect(view.canChangeScope(mine)).toBe(true);
    expect(view.canChangeScope(ROWS[0])).toBe(false); // the other side proposed it: they answer it
    expect(view.canChangeScope({ ...mine, statusKey: "accepted" })).toBe(false);
    const requests: unknown[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: true, message: "Scope changed." }), { status: 200 });
    }) as unknown as typeof fetch;
    render(<view.LpAgreementsView rows={[mine]} fetcher={fetcher} />);
    await clickAction(`[data-review="${PROPOSED}"]`);
    const change = document.querySelector(`[data-change-scope="${PROPOSED}"]`) as HTMLButtonElement;
    expect(change.textContent).toBe("Change scope");
    await act(async () => void fireEvent.click(change));
    expect(screen.getByRole("heading", { name: "Change scope" })).toBeTruthy();
    const submit = document.querySelector("[data-change-scope-submit]") as HTMLButtonElement;
    fireEvent.click(document.querySelector('[data-propose-scope="technology"]')!);
    fireEvent.click(document.querySelector('[data-propose-scope="financial_regulatory_operations"]')!);
    expect(submit.disabled).toBe(true); // none ticked
    fireEvent.click(document.querySelector('[data-propose-scope="manpower"]')!);
    await act(async () => void fireEvent.click(submit));
    expect(requests).toEqual([{ url: `/api/agreements/${PROPOSED}`, body: { action: "scopes", scopes: ["manpower"] } }]);
  });
});

describe("the routes", () => {
  const get = () => listRoute.GET(new Request("http://localhost:3000/api/agreements"));
  const post = (body: unknown, id = PROPOSED) =>
    actionRoute.POST(new Request(`http://localhost:3000/api/agreements/${id}`, { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ agreementId: id }) });

  it("GET: a licence provider's own firm's agreements (list_app_agreements without app_id); nobody else's", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(fake.calls.find((c) => c.name === "list_app_agreements")?.args).toEqual({});
    expect(((await res.json()) as { agreements: { id: string }[] }).agreements.map((a) => a.id)).toEqual([PROPOSED, ACCEPTED, SIGNED, ENDED]);
    fake.session = { ...LP_SESSION, roles: ["consumer"] };
    expect((await get()).status).toBe(403);
    fake.session = undefined;
    expect((await get()).status).toBe(401);
  });

  it("POST: own origin, a strict body, an agreement Mynt lists to the firm, then the matching tool", async () => {
    fake.sameOrigin = false;
    expect((await post({ action: "accept" })).status).toBe(403);
    fake.sameOrigin = true;
    expect((await post({ action: "approve" })).status).toBe(400);
    expect((await post({ action: "terminate" })).status).toBe(400); // a reason
    expect((await post({ action: "sign", note: "x" })).status).toBe(400);
    expect((await post({ action: "accept" }, "not-a-uuid")).status).toBe(400);
    expect((await post({ action: "accept" }, NOT_OURS)).status).toBe(404);

    expect((await post({ action: "accept", note: "Happy to" })).status).toBe(200);
    expect((await post({ action: "decline" })).status).toBe(200);
    expect((await post({ action: "sign" }, ACCEPTED)).status).toBe(200);
    expect((await post({ action: "terminate", reason: "Program wound down" }, SIGNED)).status).toBe(200);
    expect((await post({ action: "scopes", scopes: [] })).status).toBe(400);
    expect((await post({ action: "scopes", scopes: ["catering"] })).status).toBe(400);
    expect((await post({ action: "scopes", scopes: ["manpower", "manpower"] })).status).toBe(400);
    fake.tools.push({ name: "update_agreement_scopes" });
    expect((await post({ action: "scopes", scopes: ["manpower", "technology"] })).status).toBe(200);
    expect(fake.calls.filter((c) => c.name !== "list_app_agreements")).toEqual([
      { name: "respond_to_app_agreement", args: { agreement_id: PROPOSED, decision: "accept", note: "Happy to" } },
      { name: "respond_to_app_agreement", args: { agreement_id: PROPOSED, decision: "decline" } },
      { name: "sign_app_agreement", args: { agreement_id: ACCEPTED } },
      { name: "terminate_app_agreement", args: { agreement_id: SIGNED, reason: "Program wound down" } },
      { name: "update_agreement_scopes", args: { agreement_id: PROPOSED, scopes: ["manpower", "technology"] } },
    ]);

    fake.refuse = "That agreement is accepted, not waiting for an answer";
    const refused = await post({ action: "decline" });
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { message: string }).message).toContain("not waiting for an answer");
    fake.refuse = null;
    fake.session = { ...LP_SESSION, roles: ["consumer"] };
    expect((await post({ action: "accept" })).status).toBe(403);
    fake.session = { ...LP_SESSION };
    fake.tools = [{ name: "list_app_agreements" }];
    expect((await post({ action: "accept" })).status).toBe(501);
  });
});

describe("who sees the Licences page", () => {
  it("licence providers, even without the developer role, and developers; the old Agreements tab is Business agreements", () => {
    expect(seesLicences({ developer: true })).toBe(true);
    expect(seesLicences({ developer: false, licenceProvider: true })).toBe(true);
    expect(seesLicences({ developer: false, licenceProvider: false })).toBe(false);
    expect(licencesTabOf("agreements")).toBe("business-agreements");
    expect(licencesTabOf("coverage")).toBe("business-agreements");
    const lpOnly = { developer: false, licenceProvider: true, liquidity: { builder: false, liquidityProvider: false }, owner: null };
    expect(pageGateFor("/licences", lpOnly, false)).toBe("none");
    expect(pageGateFor("/audits", lpOnly, false)).toBe("developer");
    expect(pageGateFor("/licences", { ...lpOnly, licenceProvider: false }, false)).toBe("developer");
  });
});
