// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";

// The platform admin's screens (/platform; its own layout and the studio sidebar's badge are in platform-admin.test.tsx):
// the studio sidebar without the old Admin group, each section's view and its not-available state, and each action
// sheet posting to its route with exactly what was typed.

vi.mock("next/navigation", () => ({
  usePathname: () => "/platform",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined }),
}));

const { SidebarView } = await import("@/components/app-sidebar");
const { SidebarProvider } = await import("@/components/ui/sidebar");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { pageTitle, isAppPath } = await import("@/lib/studio-search");
const { PlatformSidebarView, PLATFORM_SECTIONS } = await import("@/components/platform-shell");
const { OverviewView } = await import("@/components/admin-overview");
const { OperationalSettingsView } = await import("@/components/admin-settings");
const { WorkspacesListView, WorkspaceDetailView } = await import("@/components/admin-workspaces");
const { FirmsListView, FirmDetailView, FirmsTabs, RegisterFirmSheet, FirmStatusSheet } = await import("@/components/admin-firms");
const { InviteFirmMemberSheet } = await import("@/components/admin-members");
const { LicencesAdminView, ReviewLicenceSheet, decisionsFor } = await import("@/components/admin-licences");
const { VendorsView, AddServiceTypeSheet, SuspendOfferingSheet, schemaOf } = await import("@/components/admin-vendors");
const { AdminNotReady } = await import("@/components/admin-kit");
const { TabSelector } = await import("@/components/workspace-view");
const admin = await import("@/lib/admin");
const { groupByStage } = await import("@/lib/workspaces");
const { clickAction, openRowMenu, rowMenuItems } = await import("./row-menu");
// A row's actions are one "more" menu (Radix), which measures itself as it opens.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(() => cleanup());

const WS = "11111111-1111-4111-8111-111111111111";
const FIRM = "33333333-3333-4333-8333-333333333333";
const LIC = "44444444-4444-4444-8444-444444444444";
const OFF = "55555555-5555-4555-8555-555555555555";

const sidebar = (pathname: string, isAdmin: boolean) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <SidebarProvider>
        <SidebarView
          workspaces={[{ id: "w1", name: "Acme", role: "owner" }]}
          selected={{ id: "w1", name: "Acme", role: "owner" }}
          supported
          groups={groupByStage([{ id: "app-1", name: "Round-up savings", stage: "production" }])}
          account={{ name: null, email: null }}
          pathname={pathname}
          onSelectWorkspace={() => undefined}
          onCreateWorkspace={async () => null}
          admin={isAdmin}
        />
      </SidebarProvider>
    </TooltipProvider>,
  )

const fetcher = () => {
  const calls: { url: string; body: unknown }[] = []
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
    return new Response(JSON.stringify({ ok: true, message: "Done by Mynt." }), { status: 200, headers: { "content-type": "application/json" } })
  })
  return { f: f as unknown as typeof fetch, calls }
}
import { field, fieldError, fill, stubBrowser, submitDrawer } from "./drawer-helpers"
stubBrowser()
const click = async (sel: string) => act(async () => void fireEvent.click(document.querySelector(sel)!))
const type = (sel: string, value: string) => fireEvent.change(document.querySelector(sel)!, { target: { value } })

const FIRM_ROW: import("@/lib/admin").Firm = {
  id: FIRM,
  name: "Acme Trust",
  status: "active",
  legalForm: "company_private",
  country: "us",
  regions: ["US"],
  members: [{ id: "u1", name: "Lee", email: "lee@example.com", roles: ["license_provider"] }],
  licences: [],
  awaitingReview: 0,
  types: ["license_provider"],
  createdAt: "2026-10-01T00:00:00.000Z",
}
const LICENCE: import("@/lib/admin").AdminLicence = { id: LIC, entityId: FIRM, firm: "Acme Trust", region: "US", regulator: "occ", licenceType: "trust_charter", jurisdiction: null, number: "T-1", validFrom: null, validTo: "2027-01-01", status: "pending", reviewNote: null, createdAt: null }

describe("the sidebar and header", () => {
  it("the studio sidebar has no Admin group and no All workspaces switcher, for anyone, on any page; admins get the Platform admin badge", () => {
    for (const [pathname, isAdmin] of [["/", false], ["/", true], ["/admin", true], ["/platform", true], ["/admin", false]] as const) {
      const html = sidebar(pathname, isAdmin)
      for (const gone of ["data-admin-group", "data-admin-link", "data-all-workspaces", "All workspaces"]) expect(html).not.toContain(gone)
      expect(html).toContain("Round-up savings") // the workspace's folders stay
      expect(html.includes("data-platform-admin-link")).toBe(isAdmin)
    }
  })

  it("/platform is a fixed page, never an app; the studio header has no scope badge any more", () => {
    expect(isAppPath("/platform")).toBe(false)
    expect(isAppPath("/admin")).toBe(false)
    expect(pageTitle("/platform")).toBe("Mynt platform admin")
  })

  it("workspace Settings has no E-signature tab any more", () => {
    const html = renderToStaticMarkup(<TabSelector tab="members" onTab={() => undefined} />)
    expect(html).not.toContain("E-signature")
    expect(html).not.toContain("esign")
  })
})

describe("each tab", () => {
  it("the platform sidebar names every section; an unknown section opens Overview", () => {
    const html = renderToStaticMarkup(<TooltipProvider><SidebarProvider><PlatformSidebarView pathname="/platform/firms" account={{ name: null, email: null }} /></SidebarProvider></TooltipProvider>)
    for (const t of admin.ADMIN_TABS) expect(html).toContain(admin.ADMIN_TAB_LABELS[t].replace("&", "&amp;"))
    expect(PLATFORM_SECTIONS.map((x) => x.tab)).toEqual([...admin.ADMIN_TABS])
    expect(admin.adminTabOf("nope")).toBe("overview")
    // Licences is no longer a section: the sidebar doesn't list it, and its old tab name is the firms section.
    expect(html).not.toContain(">Licences<")
    expect(html).toContain(">Regulated firms<")
    expect(html).not.toContain(">Firms<")
    expect(admin.ADMIN_TABS as readonly string[]).not.toContain("licences")
    expect(admin.adminTabOf("licences")).toBe("firms")
    expect(admin.adminHref("firms", FIRM)).toBe(`/platform/firms/${FIRM}`)
  })

  it("Overview: what needs attention first; an agent this server doesn't run is Not measured, never $0", () => {
    const ops = admin.opsFrom({ attention: ["hosting: 1 app(s) stopped"], window_hours: 24, agents: { builds: { failures: [], stuck: [{}], spend_this_month_usd: 0 } }, hosting: { stopped_apps: [{}] }, backups: { status: "no status file" } })!
    const html = renderToStaticMarkup(<OverviewView ops={ops} />)
    expect(html).toContain("hosting: 1 app(s) stopped")
    expect(html).toContain("$0.00") // measured: builds ran and cost nothing
    expect(html).toContain("Not measured") // the desk, explorers, reviews, connector
    expect(html).toContain("no status file")
    expect(html).toContain("Oversight audits overdue")
    const audits = admin.opsFrom({ attention: ["agreement audits: 2 overdue oversight audits (on 1 apps)"], agents: {}, agreement_audits: { overdue: 2, apps_flagged: 1 } })!
    expect(audits.sections.find((x) => x.id === "agreements")!.rows.slice(1).map((r) => r.value)).toEqual(["2", "1"])
    // Overdue risk reviews on apps' and products' risk registers; a server without the register says Not measured.
    expect(admin.opsFrom({ attention: [], agents: {}, risks: { overdue_reviews: 3, overdue: [] } })!.sections.find((x) => x.id === "risks")!.rows[0]).toEqual({ label: "Risk reviews overdue", value: "3" })
    expect(audits.sections.find((x) => x.id === "risks")!.rows[0].value).toBe("Not measured")
    const quiet = admin.opsFrom({ attention: ["Nothing needs attention"], agents: {} })!
    expect(renderToStaticMarkup(<OverviewView ops={quiet} />)).toContain('data-attention="none"')
  })

  it("Platform settings: the operational settings as one table, with where each comes from; one the server sets is read-only", async () => {
    const row = { description: "Spend cap", usedBy: "Coding-agent builds", validation: "A number from 0.5 to 500", options: null, setAt: null, setBy: null, needsRestart: false }
    const html = renderToStaticMarkup(
      <OperationalSettingsView
        settings={[
          { ...row, key: "BUILD_CAP_USD", value: "12", default: "10", source: "environment" },
          { ...row, key: "BUILD_MONTHLY_CAP_USD", value: "100", default: "100", source: "default" },
        ]}
      />,
    )
    expect(html.match(/<table/g)).toHaveLength(1)
    expect(html).toContain("BUILD_CAP_USD")
    expect(html).toContain("Server environment")
    expect(html).toContain("Set on the server; overrides what&#x27;s set in Mynt")
    // The page itself has no field but the search: a value is changed in the Change setting sheet.
    expect(html.match(/<input/g)).toHaveLength(1)
    // Change setting is in the row's actions menu; the row the server sets has View details alone.
    render(
      <OperationalSettingsView
        settings={[
          { ...row, key: "BUILD_CAP_USD", value: "12", default: "10", source: "environment" },
          { ...row, key: "BUILD_MONTHLY_CAP_USD", value: "100", default: "100", source: "default" },
        ]}
      />,
    )
    expect(await rowMenuItems('[data-row="BUILD_CAP_USD"]')).toEqual(["View details"])
    expect(await rowMenuItems('[data-row="BUILD_MONTHLY_CAP_USD"]')).toEqual(["View details", "Change setting"])
  })

  it("Workspaces: list and detail (metadata card with Invite member, Members, Apps, Activity)", async () => {
    const rows = admin.workspacesFrom({ workspaces: [{ id: WS, name: "Team", status: "frozen", members: 2, apps: 1, owner: { id: "u", email: "ana@example.com" } }], total: 3 })!
    const list = renderToStaticMarkup(<WorkspacesListView workspaces={rows.rows} total={rows.total} onOpen={() => undefined} />)
    for (const s of ["Team", "ana@example.com", "Frozen", "Import", "Export CSV", "The newest 1 of 3", `data-row="${WS}"`, 'aria-label="Actions for Team"']) expect(list).toContain(s)
    const detail = admin.workspaceDetailFrom({ workspace: { id: WS, name: "Team", status: "active" }, members: [{ user_id: "u", email: "ana@example.com", role: "owner" }], apps: [], invitations: [], activity: [] })!
    const html = renderToStaticMarkup(<WorkspaceDetailView detail={detail} onBack={() => undefined} />)
    for (const s of ["data-metadata-card", "Back to workspaces", "Invite member", "Members", "Apps", "Activity", "ana@example.com"]) expect(html).toContain(s)
    // No app pages in the platform admin: a workspace's apps are read-only rows.
    expect(html).not.toContain("data-open-app")
    // A row opens by a click anywhere in it, or by Open in its actions menu (the row's only button).
    const opened: string[] = []
    render(<WorkspacesListView workspaces={rows.rows} total={rows.total} onOpen={(id) => void opened.push(id)} />)
    expect([...document.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["Workspace", "Owner", "Members", "Apps", "Status", "Created", "Actions"])
    expect(document.querySelectorAll(`[data-row="${WS}"] button`)).toHaveLength(1)
    expect(await rowMenuItems(`[data-row="${WS}"]`)).toEqual(["Open"])
    await clickAction(`[data-open-workspace="${WS}"]`)
    await click(`[data-row="${WS}"] td`)
    expect(opened).toEqual([WS, WS])
    cleanup()
    // A member's actions are in the row's menu, the removal last and apart.
    render(<WorkspaceDetailView detail={detail} onBack={() => undefined} />)
    expect(await rowMenuItems("[data-detail-table] tbody tr")).toEqual(["Change role", "Remove from workspace"])
  })

  it("Regulated firms: type from members' roles, Register regulated firm; detail with Invite member and Set firm status, and its tables", async () => {
    expect(admin.firmTypes([{ id: "a", name: null, email: null, roles: ["developer", "vendor"] }])).toEqual(["vendor", "builder"])
    const list = renderToStaticMarkup(<FirmsListView firms={[FIRM_ROW]} onOpen={() => undefined} />)
    for (const s of ["Acme Trust", "Licence provider", "Register regulated firm", "Search regulated firms by name, member email or id"]) expect(list).toContain(s)
    expect(list).not.toContain(">Register firm<")
    // Empty: a title, one sentence and the same Register regulated firm button as the toolbar (Pajamas' empty states).
    const empty = renderToStaticMarkup(<FirmsListView firms={[]} onOpen={() => undefined} />)
    expect(empty).toContain("Register your first regulated firm")
    expect(empty).toMatch(/data-empty-cta[^>]*>[\s\S]*?Register regulated firm<\/button>/)
    // A vendor-only firm stays listed, its type in words.
    expect(renderToStaticMarkup(<FirmsListView firms={[{ ...FIRM_ROW, members: [{ id: "v", name: null, email: "v@example.com", roles: ["vendor"] }], types: ["vendor"] }]} onOpen={() => undefined} />)).toContain(">Vendor<")
    // The section's own tabs, in the page: Regulated firms and Licences, on the shared line tabs.
    const tabs = renderToStaticMarkup(<FirmsTabs tab="licences" onTab={() => undefined} />)
    expect([...tabs.matchAll(/data-firms-tab="([a-z]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]])).toEqual([["firms", "Regulated firms"], ["licences", "Licences"]])
    expect(tabs).toContain('data-slot="tabs-row"')
    expect(tabs.match(/<button[^>]*data-firms-tab="licences"[^>]*>/)![0]).toContain('aria-selected="true"')
    const html = renderToStaticMarkup(<FirmDetailView detail={{ firm: FIRM_ROW, offerings: null, products: [] }} onBack={() => undefined} />)
    for (const s of ["data-metadata-card", "Invite member", "Set firm status", "Members", "Licences", "Offerings", "Products", "lee@example.com", 'aria-label="Actions for Lee"', "Signed in"]) expect(html).toContain(s)
    // Products: the firm's own, read-only (the platform admin has no products section).
    const products = admin.productsFrom({ products: [{ id: "p1", name: "Fixed deposit", product_line: "deposits", region: "US", status: "published", stage: "production", archived: true, firm: { id: FIRM, name: "Acme Trust" }, sponsors: [{ entity_id: "x", name: "Beta Bank", status: "pending" }] }], total: 1 })!
    const tab = renderToStaticMarkup(<FirmDetailView detail={{ firm: FIRM_ROW, offerings: null, products: products.rows }} onBack={() => undefined} initialTab="products" />)
    for (const s of ["Fixed deposit", "Owns it", "Deposits", "US", "Archived", "Beta Bank (pending)", 'data-product="p1"']) expect(tab).toContain(s)
    // The list's row opens the firm by a click or by Open in its actions menu; a member's actions are in theirs.
    const opened: string[] = []
    render(<FirmsListView firms={[FIRM_ROW]} onOpen={(id) => void opened.push(id)} />)
    expect([...document.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["Firm", "Type", "Status", "Onboarding", "Members", "Licences", "Awaiting review", "Country", "Created", "Actions"])
    expect(document.querySelectorAll(`[data-row="${FIRM}"] button`)).toHaveLength(1)
    expect(await rowMenuItems(`[data-row="${FIRM}"]`)).toEqual(["Open"])
    await clickAction(`[data-open-firm="${FIRM}"]`)
    await click(`[data-row="${FIRM}"] td`)
    expect(opened).toEqual([FIRM, FIRM])
    cleanup()
    render(<FirmDetailView detail={{ firm: FIRM_ROW, offerings: null, products: [] }} onBack={() => undefined} />)
    expect(await rowMenuItems('[data-row="u1"]')).toEqual(["Change role", "Remove from firm"])
    await clickAction('[data-remove-member="u1"]')
    expect(document.querySelector('[data-admin-sheet="remove-firm-member"]')!.textContent).toContain("Remove from firm")
  })

  it("Firms: someone added before they signed in is listed as invited, with Remove, and types the firm", async () => {
    const [firm] = admin.firmsFrom([{ id: FIRM, name: "New Vendor Co", status: "active", members: [], pending_members: [{ email: "vera@example.com", roles: ["vendor"], added_at: "2026-01-01T00:00:00.000Z" }], licenses: [] }])!
    expect(firm.members).toEqual([])
    expect(firm.invited).toEqual([{ email: "vera@example.com", roles: ["vendor"], addedAt: "2026-01-01T00:00:00.000Z" }])
    expect(firm.types).toEqual(["vendor"])
    const html = renderToStaticMarkup(<FirmDetailView detail={{ firm, offerings: null, products: [] }} onBack={() => undefined} />)
    for (const s of ["vera@example.com", "Invited, not yet signed in", 'data-member-status="invited"', 'data-row="invited:vera@example.com"']) expect(html).toContain(s)
    // Their one action, in the row's menu: Remove from firm (it cancels their joining).
    render(<FirmDetailView detail={{ firm, offerings: null, products: [] }} onBack={() => undefined} />)
    expect(await openRowMenu('[data-row="invited:vera@example.com"]')).toEqual(["Remove from firm"])
    expect(document.querySelector('[data-row-menu] [data-remove-member="invited:vera@example.com"]')!.getAttribute("data-variant")).toBe("destructive")
    // A Mynt from before pending members has none: the firm reads as before.
    expect(admin.firmsFrom([{ id: FIRM, name: "Old", members: [], licenses: [] }])![0].invited).toEqual([])
  })

  it("Regulated firms: each row counts its licences awaiting review; a count Mynt didn't give is Not available, never 0", () => {
    const from = (licenses: unknown) => admin.firmsFrom([{ id: FIRM, name: "Acme Trust", members: [], ...(licenses === undefined ? {} : { licenses }) }])![0].awaitingReview
    expect(from([{ id: LIC, status: "pending" }, { id: "b", status: "verified" }, { id: "c", status: "pending" }])).toBe(2)
    expect(from([{ id: LIC, status: "verified" }])).toBe(0)
    expect(from([])).toBe(0) // measured: the firm has registered none
    expect(from(undefined)).toBeNull()
    expect(from([{ id: LIC }])).toBeNull() // a licence without a review status: not known
    const cells = (html: string) => [...html.matchAll(/data-awaiting-review="[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1])
    const html = renderToStaticMarkup(<FirmsListView firms={[{ ...FIRM_ROW, awaitingReview: 2 }, { ...FIRM_ROW, id: "z", awaitingReview: 0 }, { ...FIRM_ROW, id: "y", awaitingReview: null }]} onOpen={() => undefined} />)
    expect(html).toContain(">Awaiting review<")
    expect(cells(html)).toEqual(["2", "0", "Not available"])
  })

  it("a firm's Licences tab: each licence's review in words, with Verify licence, Reject licence and Suspend licence opening the sheet that posts to the licences route", async () => {
    const firm = { ...FIRM_ROW, awaitingReview: 1, licences: [LICENCE, { ...LICENCE, id: OFF, status: "verified" }, { ...LICENCE, id: WS, status: "rejected" }] }
    const { f, calls } = fetcher()
    let changed = 0
    render(<FirmDetailView detail={{ firm, offerings: null, products: null }} onBack={() => undefined} onChanged={() => void changed++} initialTab="licences" fetcher={f} />)
    const table = document.querySelector("[data-detail-table]")!
    expect([...table.querySelectorAll("th")].map((h) => h.textContent)).toEqual(["Licence", "Regulator", "Region", "Jurisdiction", "Number", "Valid to", "Review", "Actions"])
    expect([...table.querySelectorAll("[data-licence-status]")].map((x) => x.textContent)).toEqual(["Waiting for review", "Verified", "Rejected"])
    // Each row's actions are its one "more" menu, named for the row; every item in it is a label.
    const actions = (id: string) => rowMenuItems(`[data-row="${id}"]`)
    expect(await actions(LIC)).toEqual(["View details", "Verify licence", "Reject licence"])
    expect(await actions(OFF)).toEqual(["View details", "Suspend licence"])
    expect(await actions(WS)).toEqual(["View details"])
    for (const b of table.querySelectorAll("button")) expect(b.getAttribute("aria-label")).toBe("Actions for Acme Trust's trust_charter")
    expect(table.querySelectorAll("tbody button")).toHaveLength(3)
    // A click on the row opens the licence's details: every field, and its review actions as labelled buttons.
    await click(`[data-row="${LIC}"] td`)
    const peek = document.querySelector('[data-admin-peek="licence"]')!
    expect(peek.querySelector("[data-peek-status]")!.textContent).toBe("Waiting for review")
    expect([...peek.querySelectorAll("[data-peek-facts] dt")].map((d) => d.textContent)).toEqual(["Firm", "Regulator", "Region", "Jurisdiction", "Number", "Valid from", "Valid to", "Registered"])
    expect([...peek.querySelectorAll("[data-peek-actions] button")].map((b) => b.textContent)).toEqual(["Verify licence", "Reject licence"])
    await act(async () => void fireEvent.keyDown(peek, { key: "Escape" }))
    await clickAction('[data-review="suspended"]', `[data-row="${OFF}"]`)
    expect(document.querySelector('[data-admin-sheet="review-licence"]')!.textContent).toContain("Suspend licence")
    expect(document.querySelector('[data-admin-sheet="review-licence"]')!.textContent).toContain("Acme Trust")
    type("[data-review-note]", "Charter withdrawn")
    await act(async () => void fireEvent.submit(document.querySelector("[data-review-licence-form]")!))
    expect(calls).toEqual([{ url: `/api/admin/licences/${OFF}`, body: { decision: "suspended", note: "Charter withdrawn" } }])
    expect(changed).toBe(0) // the firm is read again once the sheet closes
    expect(document.querySelector("[data-metadata-card]")!.textContent).toContain("Awaiting review1")
  })

  it("Licences (the firms section's tab): opens on the ones waiting for review, with its figures, Export CSV, the firm linked, and Verify licence, Reject licence and Suspend licence", async () => {
    const html = renderToStaticMarkup(<LicencesAdminView licences={[LICENCE, { ...LICENCE, id: "x", status: "verified" }]} />)
    expect(html).toContain("Waiting for review")
    expect(html).toContain(`data-row="${LIC}"`)
    expect(html).not.toContain('data-row="x"') // the verified one is filtered out until the filter is cleared
    // The review actions are in the row's menu; the review note and every field are in its details.
    render(<LicencesAdminView licences={[{ ...LICENCE, reviewNote: "Checked against the register on the 1st" }, { ...LICENCE, id: "x", status: "verified" }]} />)
    expect([...document.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["Firm", "Licence", "Regulator", "Region", "Number", "Valid to", "Review", "Actions"])
    expect(await rowMenuItems(`[data-row="${LIC}"]`)).toEqual(["View details", "Verify licence", "Reject licence"])
    await clickAction(`[data-view-licence="${LIC}"]`)
    expect(document.querySelector('[data-admin-peek="licence"] [data-peek-note="Review note"]')!.textContent).toContain("Checked against the register on the 1st")
    await clickAction('[data-peek-action="Reject licence"]')
    expect(document.querySelectorAll('[data-admin-peek="licence"]')).toHaveLength(0)
    expect(document.querySelector('[data-admin-sheet="review-licence"]')!.textContent).toContain("Reject licence")
    cleanup()
    for (const s of ['data-row="admin-licence-figures"', "Check against the register", "Export CSV", "Filters", "Search licences by firm, type, regulator, number or jurisdiction"]) expect(html).toContain(s)
    expect(html.match(/<a[^>]*data-licence-firm="[^"]+"[^>]*>[^<]+<\/a>/)![0]).toContain(`href="/platform/firms/${FIRM}?tab=licences"`)
    render(<LicencesAdminView licences={[{ ...LICENCE, status: "verified" }]} />)
    expect(await rowMenuItems(`[data-row="${LIC}"]`)).toEqual(["View details", "Suspend licence"])
    // A licence whose firm Mynt didn't identify shows the name alone, no link.
    expect(renderToStaticMarkup(<LicencesAdminView licences={[{ ...LICENCE, entityId: "" }]} />)).not.toContain("data-licence-firm")
    expect(decisionsFor("verified")).toEqual(["suspended"])
    expect(decisionsFor("rejected")).toEqual([])
  })

  it("Vendors: service types with Add service type; offerings with conformance and Suspend offering", async () => {
    const data = {
      serviceTypes: admin.serviceTypesFrom([{ region: "US", key: "kyc_basic", name: "KYC", category: "kyc", consent_purpose: "kyc", moves_money: false }])!,
      offerings: admin.adminOfferingsFrom([{ offering_id: OFF, name: "Fast KYC", vendor: "Acme Trust", vendor_entity_id: FIRM, region: "US", service_type: { key: "kyc_basic", name: "KYC", category: "kyc" }, status: "suspended", conformance: { passed: false, at: "2026-11-01" } }])!,
    }
    const types = renderToStaticMarkup(<VendorsView data={data} />)
    expect(types).toContain("Add service type")
    expect(types).toContain("kyc_basic")
    const offerings = renderToStaticMarkup(<VendorsView data={data} initialView="offerings" />)
    expect(offerings).toContain("Failed 2026-11-01")
    // An offering's action is in its row's menu (and at the foot of its details); a service type's row opens its details.
    render(<VendorsView data={data} initialView="offerings" />)
    expect(await rowMenuItems(`[data-row="${OFF}"]`)).toEqual(["View details", "Reinstate offering"])
    await click(`[data-row="${OFF}"] td`)
    expect([...document.querySelectorAll('[data-admin-peek="offering"] [data-peek-facts] dt')].map((d) => d.textContent)).toEqual(["Vendor", "Service", "Service key", "Category", "Region", "Conformance", "Live"])
    await clickAction('[data-peek-action="Reinstate offering"]')
    expect(document.querySelectorAll('[data-admin-sheet="suspend-offering"]')).toHaveLength(1)
    cleanup()
    render(<VendorsView data={data} />)
    expect([...document.querySelectorAll("thead th")].map((h) => h.textContent)).toEqual(["Service type", "Key", "Region", "Category", "Moves money", "Updated", "Actions"])
    await clickAction('[data-view-service-type="US/kyc_basic"]')
    expect(document.querySelector('[data-admin-peek="service-type"] [data-peek-note="Consent purpose"]')!.textContent).toContain("kyc")
    expect(schemaOf("[]")).toEqual({ ok: false, error: "It must be a JSON object." })
    expect(schemaOf("{nope")).toEqual({ ok: false, error: "That isn't valid JSON." })
  })

  it("Vendors: a Vendor firms tab with each firm's onboarding progress and next step, in words", async () => {
    const firms = admin.vendorFirmsFrom({
      firms: [
        { entity_id: FIRM, name: "Acme Trust", status: "active", vendor_members: 2, services: 1, listed: 1, progress: { done: 8, total: 8, next: null, complete: true } },
        { entity_id: LIC, name: "B Bureau", status: "active", vendor_members: 1, services: 1, listed: 0, progress: { done: 4, total: 7, next: { key: "licence", title: "Licence verified by Mynt", status: "blocked" }, complete: false } },
        { entity_id: OFF, name: "C Checks", status: "active", vendor_members: null, services: 0, listed: 0, progress: { done: 2, total: 3, next: { key: "first_service", title: "Create your first service", status: "next" }, complete: false } },
      ],
    })!
    expect(admin.vendorFirmsFrom({})).toBeNull()
    const data = { serviceTypes: [], offerings: [], firms }
    const html = renderToStaticMarkup(<VendorsView data={data} initialView="firms" />)
    expect(html).toContain("Vendor firms")
    for (const h of ["Firm", "Vendor people", "Services", "Listed", "Onboarding"]) expect(html).toContain(`>${h}<`)
    expect(html).not.toContain(">Next step<") // the next step is a sentence: in the cell's title and the firm's details
    expect(html).toContain("All 8 steps done")
    expect(html).toContain("4 of 7 steps done")
    expect(html).toContain("Licence verified by Mynt (waiting for Mynt)")
    expect(html).toContain("Create your first service")
    expect(html).toContain("Not known") // C Checks' vendor people: not given, never 0
    expect(html).toContain('data-onboarding="complete"')
    // A Mynt without the checklist says so, never an empty table.
    expect(renderToStaticMarkup(<VendorsView data={{ ...data, firms: null }} initialView="firms" />)).toContain("data-empty=\"not-available\"")
    render(<VendorsView data={data} initialView="firms" />)
    await click(`[data-row="${LIC}"] td`)
    const peek = document.querySelector('[data-admin-peek="vendor-firm"]')!
    expect(peek.querySelector("h2")!.textContent).toBe("B Bureau")
    expect(peek.querySelector('[data-peek-note="Next step"]')!.textContent).toContain("Licence verified by Mynt (waiting for Mynt)")
  })

  it("a tab this Mynt can't answer yet says so; an error is shown as Mynt said it", () => {
    expect(renderToStaticMarkup(<AdminNotReady state={{ kind: "unsupported" }} what="Workspaces" />)).toContain("Workspaces isn&#x27;t available yet")
    expect(renderToStaticMarkup(<AdminNotReady state={{ kind: "error", message: "Couldn't reach Mynt." }} what="Regulated firms" />)).toContain("Couldn&#x27;t reach Mynt.")
  })
})

describe("each action sheet posts to its route", () => {
  it("Register regulated firm", async () => {
    const { f, calls } = fetcher()
    render(<RegisterFirmSheet open onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    await fill("name", "Acme Trust")
    await fill("lei", "5493001KJTIIGC8Y1R12")
    expect(document.querySelector('[data-admin-sheet="register-firm"] [data-slot=sheet-title]')!.textContent).toBe("Register regulated firm")
    expect(document.querySelector("[data-sheet-submit]")!.textContent).toBe("Register regulated firm")
    expect(document.querySelector("[data-form-field=lei] label")!.textContent).toBe("LEI(optional)")
    await submitDrawer()
    expect(calls).toEqual([{ url: "/api/admin/firms", body: { name: "Acme Trust", incorporation: { country: "us" }, regions: ["US"], identifiers: [{ scheme: "lei", value: "5493001KJTIIGC8Y1R12" }] } }])
  })

  it("Register regulated firm checks its fields on submit, and an LEI's shape", async () => {
    const { f, calls } = fetcher()
    render(<RegisterFirmSheet open onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    await fill("lei", "nope")
    await submitDrawer()
    expect(calls).toEqual([])
    expect(fieldError("name")).toBe("Give the firm's legal name.")
    expect(fieldError("lei")).toBe("An LEI is 20 letters and digits, ending in two digits.")
    expect(document.activeElement).toBe(field("name"))
  })

  it("Invite member, with the firm's role picked (only what the firm is)", async () => {
    const { f, calls } = fetcher()
    render(<InviteFirmMemberSheet firm={FIRM_ROW} open onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    expect(document.querySelector('[data-role="vendor"]')).toBeNull()
    await fill("email", "New@example.com")
    await submitDrawer()
    expect(calls).toEqual([{ url: `/api/admin/firms/${FIRM}/members`, body: { action: "invite", email: "new@example.com", roles: ["license_provider"] } }])
  })

  it("Set firm status", async () => {
    const { f, calls } = fetcher()
    render(<FirmStatusSheet firm={FIRM_ROW} open onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    type("[data-firm-status-select]", "suspended")
    type("[data-firm-status-note]", "Registry shows it suspended")
    await act(async () => void fireEvent.submit(document.querySelector("[data-firm-status-form]")!))
    expect(calls).toEqual([{ url: `/api/admin/firms/${FIRM}/status`, body: { status: "suspended", note: "Registry shows it suspended" } }])
  })

  it("Verify licence and Reject licence (which says why)", async () => {
    const { f, calls } = fetcher()
    const { rerender } = render(<ReviewLicenceSheet licence={LICENCE} decision="verified" onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    await act(async () => void fireEvent.submit(document.querySelector("[data-review-licence-form]")!))
    rerender(<ReviewLicenceSheet licence={{ ...LICENCE }} decision="rejected" onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    expect((document.querySelector('[data-review-submit="rejected"]') as HTMLButtonElement).disabled).toBe(true)
    type("[data-review-note]", "Not on the register")
    await act(async () => void fireEvent.submit(document.querySelector("[data-review-licence-form]")!))
    expect(calls).toEqual([
      { url: `/api/admin/licences/${LIC}`, body: { decision: "verified" } },
      { url: `/api/admin/licences/${LIC}`, body: { decision: "rejected", note: "Not on the register" } },
    ])
  })

  it("Add service type, with its schemas as JSON", async () => {
    const { f, calls } = fetcher()
    render(<AddServiceTypeSheet open onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    await fill("key", "bank_account_check")
    await fill("name", "Bank account check")
    await fill("consent", "account_check")
    await fill("input", "not json")
    await submitDrawer()
    expect(calls).toEqual([])
    // The schema's error is on the schema's own field.
    expect(fieldError("input")).toBe("That isn't valid JSON.")
    expect(document.querySelector("[data-add-another]")).not.toBeNull()
    await fill("input", '{"type":"object","required":["pan"]}')
    await submitDrawer()
    expect(calls[0].url).toBe("/api/admin/vendors/service-types")
    expect(calls[0].body).toMatchObject({ service_type: { region: "US", key: "bank_account_check", category: "identity", consent_purpose: "account_check", moves_money: false, input_schema: { type: "object", required: ["pan"] } } })
  })

  it("Suspend offering", async () => {
    const { f, calls } = fetcher()
    const o = admin.adminOfferingsFrom([{ offering_id: OFF, name: "Fast KYC", vendor: "Acme Trust", region: "US", service_type: { key: "kyc_basic" }, status: "listed" }])![0]
    render(<SuspendOfferingSheet offering={o} onClose={() => undefined} onDone={() => undefined} fetcher={f} />)
    type("[data-suspend-note]", "Conformance keeps failing")
    await act(async () => void fireEvent.submit(document.querySelector("[data-suspend-offering-form]")!))
    expect(calls).toEqual([{ url: `/api/admin/vendors/offerings/${OFF}`, body: { suspended: true, note: "Conformance keeps failing" } }])
  })
})
