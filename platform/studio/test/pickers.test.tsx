// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { fieldError, pick, stubBrowser, submitDrawer } from "./drawer-helpers";

// Pickers, not ids: choosing a firm, a risk or a service is a searchable list (components/search-picker.tsx), never an
// id pasted into a field. Enter in its search chooses, and never submits the drawer.

vi.mock("next/navigation", () => ({ usePathname: () => "/settings", useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined }) }));
vi.mock("sonner", () => ({ toast: { success: () => undefined }, Toaster: () => null }));

const { LinkEntityDrawer } = await import("@/components/entities-view");
const lib = await import("@/lib/entities");

beforeAll(stubBrowser);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = "11111111-1111-4111-8111-111111111111";
const OWN = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const LINKED = "44444444-4444-4444-8444-444444444444";
const LIMITS = { storage: { configured: true, missing: [] }, max_bytes: 1, file_types: ["pdf"], link_seconds: 300, malware_scan: "not_scanned", malware_scan_words: "Not scanned" };
const data = (anyFirm: boolean) =>
  lib.fromWorkspaceEntities({
    entities: [{ entity_id: LINKED, name: "Linked Co", can_read: true, can_write: true }],
    can_link: { own_firm: { entity_id: OWN, name: "Acme Holdings Inc" }, any_firm: anyFirm },
    limits: LIMITS,
  });

const options = () => [...document.querySelectorAll("[data-picker-option]")].map((o) => [o.getAttribute("data-picker-option"), o.getAttribute("aria-disabled") === "true" ? "disabled" : "enabled"]);

describe("Link entity", () => {
  it("offers the caller's own firm, chosen already, and links it by its id", async () => {
    const posts: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => (posts.push(JSON.parse(String(init.body))), new Response(JSON.stringify({ ok: true, message: "Linked." }), { status: 200 }))) as typeof fetch;
    render(<LinkEntityDrawer workspaceId={WS} data={data(false)} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher} />);
    expect(document.querySelector("input[aria-label='The firm\\'s id']")).toBeNull(); // no id field
    expect(options()).toEqual([[OWN, "enabled"]]);
    expect(document.querySelector("[data-picked]")!.textContent).toBe("Chosen: Acme Holdings Inc (your firm)");
    await submitDrawer();
    expect(posts).toEqual([{ entity_id: OWN }]);
  });

  it("for a Mynt admin, lists every registered firm to search; one already linked can't be chosen", async () => {
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/admin/firms") return new Response(JSON.stringify({ firms: [{ id: OTHER, name: "Harbor Bank", legalForm: "company_public", country: "us" }, { id: LINKED, name: "Linked Co" }] }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, message: "Linked.", body: init?.body }), { status: 200 });
    });
    render(<LinkEntityDrawer workspaceId={WS} data={data(true)} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher as unknown as typeof fetch} />);
    await waitFor(() => expect(options()).toEqual([[OWN, "enabled"], [OTHER, "enabled"], [LINKED, "disabled"]]));
    // Nothing chosen yet: submitting says so on the field.
    await submitDrawer();
    expect(fieldError("entityId")).toBe("Choose a firm.");
    // Search narrows the list by name; Enter in the search never submits the drawer.
    const search = document.querySelector<HTMLInputElement>("[cmdk-input]")!;
    await act(async () => void fireEvent.change(search, { target: { value: "harbor" } }));
    expect(options().map((o) => o[0])).toEqual([OTHER]);
    await act(async () => void fireEvent.keyDown(search, { key: "Enter" }));
    expect(fetcher.mock.calls.filter(([u]) => u !== "/api/admin/firms")).toHaveLength(0);
    await pick(OTHER);
    expect(fieldError("entityId")).toBeNull();
    await submitDrawer();
    const post = fetcher.mock.calls.find(([u]) => u !== "/api/admin/firms")!;
    expect(post[0]).toBe(`/api/workspaces/${WS}/entities`);
    expect(JSON.parse(String(post[1]!.body))).toEqual({ entity_id: OTHER });
  });
});

describe("Add a service in testing", () => {
  it("picks one of the workspace's own services in Staging from a searchable list, never by pasting its id", async () => {
    const { AddTestingSheet } = await import("@/components/marketplace-view");
    const OWN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const services = [
      { id: "s1", name: "Cash-flow score", stage: "staging", offering_id: OWN, service_type: { key: "cash_flow", name: "Cash-flow score", region: "US" } },
      { id: "s2", name: "Listed already", stage: "production", offering_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", service_type: { key: "kyc", name: "KYC", region: "US" } },
      { id: "s3", name: "Not offered yet", stage: "staging", offering_id: null, service_type: { key: "x", name: "X", region: "US" } },
    ];
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ supported: true, services }), { status: 200 }));
    const went: string[] = [];
    render(<AddTestingSheet open onClose={() => undefined} appId="app-1" navigate={(h) => void went.push(h)} fetcher={fetcher as unknown as typeof fetch} />);
    expect(fetcher.mock.calls[0]).toBeDefined();
    await waitFor(() => expect(options().map((o) => o[0])).toEqual([OWN]));
    expect(document.querySelector("[data-field=id]")).toBeNull(); // no id field for your own
    await submitDrawer();
    expect(fieldError("offering")).toBe("Choose one of your services in testing.");
    await pick(OWN);
    await submitDrawer();
    await waitFor(() => expect(went).toEqual([`/marketplace?app=app-1&offering=${OWN}`]));
  });
});
