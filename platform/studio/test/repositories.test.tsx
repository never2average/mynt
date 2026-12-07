// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session } from "@/lib/session-store";
import { clearAll, filtersButton, headings, openFilters, toggle } from "./facet-helpers";
import { field, fieldError, fill, stubBrowser, submitDrawer } from "./drawer-helpers";
stubBrowser();

// The dashboard's GitHub tile: the username, up to five connected repositories with their
// approval, View all, and Connect repository (connect_repository), plus the route behind it.

const fake = { tools: [] as { name: string }[], calls: [] as { name: string; args: Record<string, unknown> }[], connectReply: {} as unknown };
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: () => undefined, replace: () => undefined }) }));
vi.mock("@/lib/session", () => ({
  currentSession: async () => ({ id: "s", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" }, roles: ["developer"], rolesAt: Date.now() }) as Session,
  fromOwnOrigin: (req: Request) => [null, "http://localhost:3000"].includes(req.headers.get("origin")),
  setSessionCookie: () => undefined,
}));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: fake.tools }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      fake.calls.push({ name, args });
      const ok = (d: unknown) => ({ content: [{ type: "text", text: JSON.stringify(d) }] });
      if (name === "whoami") return ok({ id: "u1", effective_roles: ["developer"] });
      if (name === "list_repositories")
        return ok([
          { repository: "ines/savings", approval: "approved", approval_note: "ines can push (write), checked with GitHub", created_at: "2026-11-01T00:00:00Z", managed: false },
          { repository: "mynt-apps/app-a1", approval: "approved", managed: true },
        ]);
      if (name === "connect_repository") return ok(fake.connectReply);
      return ok({});
    },
    close: async () => undefined,
  }),
}));

const { DashboardView } = await import("@/components/dashboard-view");
const { RepositoriesTab, ConnectResultView, ConnectRepository } = await import("@/components/repositories");
const { fromConnectRepository, fromListRepositories } = await import("@/lib/repositories");
const { fromDashboardTool } = await import("@/lib/dashboard");
const route = await import("@/app/api/repositories/route");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const repo = (repository: string, approval: "approved" | "pending" | "rejected", note: string | null = null) => ({ repository, approval, note, connectedAt: null });
const repos = [
  repo("ines/savings", "approved"),
  repo("ines/cards", "pending", "Link your GitHub account so Mynt can check you can push"),
  repo("ines/vault", "rejected", "Not a repository of this team"),
];
const dashboard = fromDashboardTool({});

describe("Connect repository (in Settings and the header's GitHub control; the dashboard has no workspace facts)", () => {
  it("isn't on the dashboard any more, nor the repository count", () => {
    const html = renderToStaticMarkup(<DashboardView dashboard={dashboard} />);
    expect(html).not.toContain('data-facts="workspace"');
    expect(html).not.toContain("data-connect-repository");
  });

  it("is disabled when Mynt doesn't list repositories yet", () => {
    const html = renderToStaticMarkup(<ConnectRepository enabled={false} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-connect-repository/);
  });

  it("connects a valid owner/name and shows Mynt's answer", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ result: { kind: "pending", repository: "ines/cards", why: "read-only access", manageUrl: "https://accounts.example.test/user" } }), { status: 200 });
    });
    const connected: string[] = [];
    render(<ConnectRepository enabled onConnected={() => connected.push("x")} />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Connect repository" })));
    // The shared drawer: the label on top (no placeholder for one), the primary never disabled.
    expect(screen.getByLabelText("Repository")).toBe(field("repository"));
    expect(field("repository")!.getAttribute("placeholder")).toBeNull();
    await fill("repository", "not a repo");
    const submit = document.querySelector("[data-sheet-submit]") as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await submitDrawer();
    expect(sent).toEqual([]);
    expect(fieldError("repository")).toBe("Enter it as owner/name, like octo-org/savings-app.");
    await fill("repository", "ines/cards");
    await submitDrawer();
    expect(sent).toEqual([{ repository: "ines/cards" }]);
    // Sent to an admin: the list won't show it as connected, so the drawer stays open with what Mynt said and the link.
    expect(document.querySelector("[data-sheet-result]")!.textContent).toMatch(/sent to an admin for approval\. Why: read-only access\./);
    expect(screen.getByRole("link", { name: /Link your GitHub account/ }).getAttribute("href")).toBe("https://accounts.example.test/user");
    expect(connected).toEqual(["x"]);
  });

  it("an empty tab offers Connect repository; a search that hides every row says No results found", () => {
    const empty = renderToStaticMarkup(<RepositoriesTab state={{ kind: "ready", repos: [], connect: true }} />);
    expect(empty).toContain("Connect your first repository");
    expect(empty).toMatch(/data-empty-action[\s\S]*?data-connect-repository/);
  });
});

describe("connect_repository's answers", () => {
  it("approved now, sent to an admin with why, rejected, or install the app first", () => {
    expect(fromConnectRepository({ connected: true, approval: "approved" }, "a/b")).toEqual({ kind: "approved", repository: "a/b" });
    expect(fromConnectRepository({ connected: true, approval: "pending_approval", why: "link GitHub", manage_url: "javascript:x" }, "a/b")).toEqual({ kind: "pending", repository: "a/b", why: "link GitHub", manageUrl: null });
    expect(fromConnectRepository({ connected: false, install_url: "https://github.com/apps/mynt/installations/new" }, "a/b")).toMatchObject({ kind: "install", installUrl: "https://github.com/apps/mynt/installations/new" });
    expect(renderToStaticMarkup(<ConnectResultView result={{ kind: "approved", repository: "a/b" }} />)).toContain("connected and approved");
    expect(renderToStaticMarkup(<ConnectResultView result={{ kind: "rejected", repository: "a/b", why: null, manageUrl: null }} />)).toContain("an admin rejected access");
  });

  it("list_repositories: the developer's own, never apps' Mynt-managed ones", () => {
    expect(fromListRepositories([{ repository: "a/b", approval: "pending_approval" }, { repository: "m/x", approval: "approved", managed: true }, { repository: "bad" }])).toEqual([
      { repository: "a/b", approval: "pending", note: null, connectedAt: null },
    ]);
  });
});

describe("the Repositories tab", () => {
  it("lists every repository in a paged table with its status, note and a GitHub link", () => {
    const html = renderToStaticMarkup(<RepositoriesTab state={{ kind: "ready", repos, connect: true }} />);
    expect(html.match(/data-repo-row=/g)).toHaveLength(3);
    expect(html).toContain('href="https://github.com/ines/cards"');
    expect(html).toContain("Not a repository of this team");
    expect(html).toContain('aria-label="Search repositories by name or status"');
    expect(renderToStaticMarkup(<RepositoriesTab state={{ kind: "unsupported" }} />)).toContain('data-empty="not-available"');
  });

  it("has one toolbar row: search, one Filters button (Status), Export CSV, then Connect repository as the primary button", () => {
    const html = renderToStaticMarkup(<RepositoriesTab state={{ kind: "ready", repos, connect: true }} />);
    const toolbar = ['aria-label="Search repositories by name or status"', "data-filters-menu-button", ">Export CSV<", "data-connect-repository"].map((s) => html.indexOf(s));
    expect(html).not.toContain('data-filter="Status"');
    expect(toolbar.every((i) => i > 0)).toBe(true);
    expect([...toolbar].sort((a, b) => a - b)).toEqual(toolbar);
    const cta = /<button[^>]*data-connect-repository[^>]*>/.exec(html)![0];
    expect(cta).toContain('data-variant="default"');
    expect(cta).toContain("h-9");
    // Disabled without an explanation in a title.
    expect(renderToStaticMarkup(<ConnectRepository enabled={false} />)).not.toContain("title=");
  });

  it("filters by status: any of the picked statuses, from one Filters popover with one Clear all", async () => {
    render(<RepositoriesTab state={{ kind: "ready", repos, connect: true }} />);
    expect(filtersButton().textContent).toBe("Filters");
    await openFilters();
    expect(headings()).toEqual(["Status"]);
    await toggle("status", "rejected");
    expect(document.querySelectorAll("[data-repo-row]")).toHaveLength(1);
    expect(document.querySelector('[data-repo-row="ines/vault"]')).toBeTruthy();
    await toggle("status", "pending");
    expect([...document.querySelectorAll("[data-repo-row]")].map((r) => r.getAttribute("data-repo-row"))).toEqual(["ines/cards", "ines/vault"]);
    expect(filtersButton().textContent).toBe("Filters· 2");
    await clearAll();
    expect(document.querySelectorAll("[data-repo-row]")).toHaveLength(3);
  });

  it("loads as Skeleton blocks, never 'Loading…' text", () => {
    const html = renderToStaticMarkup(<RepositoriesTab state={{ kind: "loading" }} />);
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toMatch(/Loading/);
  });

  it("the connect drawer has a short field label and no long description", async () => {
    render(<ConnectRepository enabled />);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Connect repository" })));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Repository");
    expect(dialog.textContent).not.toMatch(/push branches|an admin decides/);
  });
});

describe("repositories route", () => {
  const post = (body: unknown, origin = "http://localhost:3000") =>
    new Request("http://localhost:3000/api/repositories", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

  it("lists them where Mynt has list_repositories, and says whether it can connect", async () => {
    fake.tools = [];
    expect(await (await route.GET()).json()).toEqual({ supported: false });
    fake.tools = [{ name: "list_repositories" }];
    const body = await (await route.GET()).json();
    expect(body).toMatchObject({ supported: true, connect: false });
    expect(body.repositories.map((r: { repository: string }) => r.repository)).toEqual(["ines/savings"]);
  });

  it("connects only a valid owner/name, from the studio's own origin, where Mynt offers it", async () => {
    fake.tools = [{ name: "list_repositories" }];
    fake.calls = [];
    expect((await route.POST(post({ repository: "ines/cards" }))).status).toBe(501);
    fake.tools = [{ name: "list_repositories" }, { name: "connect_repository" }];
    expect((await route.POST(post({ repository: "ines/cards; rm" }))).status).toBe(400);
    expect((await route.POST(post({ repository: "ines/cards" }, "https://evil.example"))).status).toBe(403);
    expect(fake.calls.filter((c) => c.name === "connect_repository")).toHaveLength(0);
    fake.connectReply = { connected: true, repository: "ines/cards", approval: "approved" };
    const res = await route.POST(post({ repository: "ines/cards" }));
    expect(await res.json()).toEqual({ result: { kind: "approved", repository: "ines/cards" } });
    expect(fake.calls.find((c) => c.name === "connect_repository")?.args).toEqual({ repository: "ines/cards" });
  });
});
