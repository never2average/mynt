// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

import { ACTIONS, AdminDetail, AdminList, AdminPeek, AdminSheet, AdminTable, FILLS, HIDE, RowActions, TABLE_AREA } from "@/components/admin-kit";

import { clickAction, closeRowMenu, openRowMenu, rowMenuButton, rowMenuItems } from "./row-menu";
import { expectTableBox, tableBox } from "./table-box";

// The platform admin's tables (components/admin-kit.tsx): a row's actions are ONE "more" menu at the end of the row,
// each item a label; a click on the row opens its details; and a table with `cols` is laid out to fit its page
// (fixed layout, one-line cells cut short with their text in a title) in a box of the page's remaining height, the
// one scroller: its rows scroll inside it under a header row that stays put.

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(() => cleanup());

const LONG = "Pays for every agent's model calls through Mynt's agent proxy. Never sent to a sandbox, never shown again, and replaced rather than removed while the server requires sign-in.";

function Rows({ onRow = () => undefined, did = () => undefined }: { onRow?: (i: number) => void; did?: (what: string) => void }) {
  return (
    <AdminTable
      head={["Key", "Type", "Fingerprint", ACTIONS]}
      cols={["w-[40%]", HIDE.wide, HIDE.wider, null]}
      rowKeys={["A", "B", "C"]}
      onRow={onRow}
      empty="None."
      rows={[
        [
          LONG,
          "A_KEY",
          "0a1b2c3d",
          <RowActions
            key="a"
            name="Model provider key"
            actions={[
              { label: "View details", onSelect: () => did("view A") },
              { label: "Remove key", onSelect: () => did("remove A"), destructive: true, attrs: { "data-remove-key": "A" } },
              { label: "Replace key", onSelect: () => did("replace A"), attrs: { "data-set-key": "A" } },
            ]}
          />,
        ],
        ["Second key", "B_KEY", "None", <RowActions key="a" name="Second key" actions={[{ label: "Set key", onSelect: () => did("set B"), disabled: true, why: "This server can't seal keys yet", attrs: { "data-set-key": "B" } }]} />],
        ["Read-only key", "C_KEY", "None", <RowActions key="a" name="Read-only key" actions={[null, false, undefined]} />],
      ]}
    />
  );
}

describe("a row's actions menu", () => {
  it("is one button at the end of the row, named for the row, with no label of its own and no action buttons beside it", () => {
    render(<Rows />);
    const row = document.querySelector('[data-row="A"]')!;
    expect(row.querySelectorAll("button")).toHaveLength(1);
    const button = rowMenuButton(row)!;
    expect(button.getAttribute("aria-label")).toBe("Actions for Model provider key");
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.closest("td")).toBe(row.querySelector("td:last-child"));
    // The column's head is read out, not shown.
    const head = document.querySelector("[data-actions-head]")!;
    expect(head.textContent).toBe("Actions");
    expect(head.querySelector(".sr-only")).not.toBeNull();
    // Closed, the menu's items aren't on the page.
    expect(document.querySelector("[role=menuitem]")).toBeNull();
  });

  it("a row with nothing to do has no button at all", () => {
    render(<Rows />);
    expect(document.querySelector('[data-row="C"]')!.querySelectorAll("button")).toHaveLength(0);
    expect(document.querySelectorAll("[data-row-actions]")).toHaveLength(2);
  });

  it("opens by the keyboard; each item is a label naming what it does, the destructive ones last and apart", async () => {
    render(<Rows />);
    expect(await openRowMenu('[data-row="A"]')).toEqual(["View details", "Replace key", "Remove key"]);
    const menu = document.querySelector("[data-row-menu]")!;
    expect(menu.getAttribute("role")).toBe("menu");
    expect(rowMenuButton('[data-row="A"]')!.getAttribute("aria-expanded")).toBe("true");
    // Replace key, a separator, then Remove key in the destructive style.
    expect([...menu.children].map((c) => c.getAttribute("role"))).toEqual(["menuitem", "menuitem", "separator", "menuitem"]);
    expect([...menu.querySelectorAll("[role=menuitem]")].map((i) => i.getAttribute("data-variant"))).toEqual(["default", "default", "destructive"]);
    expect(menu.querySelector('[data-remove-key="A"]')!.textContent).toBe("Remove key");
    // Escape closes it and nothing was done.
    await closeRowMenu();
    expect(document.querySelector("[data-row-menu]")).toBeNull();
    // Space and the down arrow open it too.
    for (const key of [" ", "ArrowDown"]) {
      await act(async () => void fireEvent.keyDown(rowMenuButton('[data-row="A"]')!, { key }));
      expect(document.querySelector("[data-row-menu]"), key).not.toBeNull();
      await closeRowMenu();
    }
  });

  it("choosing an item does that one thing and closes the menu; Enter on a focused item chooses it", async () => {
    const did = vi.fn();
    render(<Rows did={did} />);
    await clickAction('[data-set-key="A"]');
    expect(did.mock.calls).toEqual([["replace A"]]);
    expect(document.querySelector("[data-row-menu]")).toBeNull();
    await openRowMenu('[data-row="A"]');
    const remove = document.querySelector('[data-row-menu] [data-remove-key="A"]') as HTMLElement;
    await act(async () => {
      remove.focus();
      fireEvent.keyDown(remove, { key: "Enter" });
    });
    expect(did.mock.calls).toEqual([["replace A"], ["remove A"]]);
  });

  it("an item that can't be chosen now is disabled and says why", async () => {
    const did = vi.fn();
    render(<Rows did={did} />);
    expect(await openRowMenu('[data-row="B"]')).toEqual(["Set key"]);
    const item = document.querySelector('[data-row-menu] [data-set-key="B"]')!;
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("aria-description")).toBe("This server can't seal keys yet");
    await act(async () => void fireEvent.click(item));
    expect(did).not.toHaveBeenCalled();
  });

  it("neither the button nor an item opens the row; a click elsewhere in the row does", async () => {
    const onRow = vi.fn();
    render(<Rows onRow={onRow} />);
    await act(async () => void fireEvent.click(rowMenuButton('[data-row="A"]')!));
    await clickAction('[data-set-key="A"]');
    expect(onRow).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(document.querySelector('[data-row="A"] td')!));
    expect(onRow.mock.calls).toEqual([[0]]);
    expect(await rowMenuItems('[data-row="C"]')).toEqual([]);
  });
});

describe("a row's actions menu inside a sheet", () => {
  it("opens inside the sheet (whose focus trap would otherwise take the focus back and close it), and Escape closes the menu, not the sheet", async () => {
    const did = vi.fn();
    const onClose = vi.fn();
    render(
      <AdminSheet open id="history" title="Version history" description="Every version." onClose={onClose}>
        <Rows did={did} />
      </AdminSheet>,
    );
    const sheet = document.querySelector('[data-admin-sheet="history"]')!;
    expect(await openRowMenu('[data-row="A"]')).toEqual(["View details", "Replace key", "Remove key"]);
    const menu = document.querySelector("[data-row-menu]")!;
    expect(sheet.contains(menu)).toBe(true);
    // The focus is in the menu and stays there.
    expect(menu.contains(document.activeElement)).toBe(true);
    await closeRowMenu();
    expect(document.querySelector("[data-row-menu]")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('[data-admin-sheet="history"]')).not.toBeNull();
    // With the menu closed, Escape closes the sheet as before.
    await clickAction('[data-set-key="A"]');
    expect(did.mock.calls).toEqual([["replace A"]]);
    await act(async () => void fireEvent.keyDown(sheet, { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a menu on the page itself is put at the end of the page, as any menu", async () => {
    render(<Rows />);
    await openRowMenu('[data-row="A"]');
    expect(document.querySelector("table")!.contains(document.querySelector("[data-row-menu]"))).toBe(false);
  });
});

describe("a table laid out to fit its page", () => {
  it("is a fixed layout of one-line cells, cut short with the whole text in a title; low-priority columns hide on a narrow page", () => {
    render(<Rows />);
    const table = document.querySelector("table")!;
    expect(table.className).toContain("table-fixed");
    expect(table.className).toContain("w-full");
    const cells = [...document.querySelectorAll('[data-row="A"] td')];
    expect(cells[0].className).toContain("truncate");
    expect(cells[0].getAttribute("title")).toBe(LONG);
    // No cell asks for a minimum width or lets its text wrap: those are what made the tables scroll sideways.
    for (const el of document.querySelectorAll("table *")) expect(String(el.getAttribute("class") ?? "")).not.toMatch(/min-w-(?!0)|whitespace-normal/);
    // Type shows from a 56rem page and Fingerprint from 64rem, by the list's own width (so an open sidebar counts).
    expect(cells[1].className).toContain("@4xl/main:table-cell");
    expect(cells[2].className).toContain("@5xl/main:table-cell");
    expect([...document.querySelectorAll("thead th")].map((th) => /hidden/.test(th.className))).toEqual([false, true, true, false]);
    // The actions column is as wide as its button, and never cut.
    expect(cells[3].className).toContain("w-12");
    expect(cells[3].className).not.toContain("truncate");
  });

  it("without cols a table is as it was: the layout is asked for, table by table", () => {
    render(<AdminTable head={["A", "B"]} rows={[["one", "two"]]} empty="None." />);
    expect(document.querySelector("table")!.className).not.toContain("table-fixed");
    expect(document.querySelector("td")!.getAttribute("title")).toBeNull();
  });

  it("a list's table is one box of the page's remaining height: its rows scroll inside it, its header row stays put, and the toolbar and pager are outside it", () => {
    render(
      <AdminList id="t" search="" onSearch={() => undefined} searchLabel="Search" page={1} pages={1} total={3} onPage={() => undefined}>
        <Rows />
      </AdminList>,
    );
    const list = document.querySelector('[data-admin-list="t"]')!;
    const box = document.querySelector("[data-table-view]")!;
    expect(tableBox()).toBe(box);
    expectTableBox(box, [list], "a list");
    expect(box.className).toBe(TABLE_AREA);
    // The toolbar, the box and the pager, in that order, are the list's own children: only the box scrolls, so the
    // other two stay where they are.
    expect([...list.children].map((el) => (el.hasAttribute("data-toolbar") ? "toolbar" : el === box ? "box" : el.hasAttribute("data-pager") ? "pager" : "?"))).toEqual(["toolbar", "box", "pager"]);
    expect(box.querySelector("[data-toolbar], [data-pager]")).toBeNull();
    // The header row is in the box, sticky, and its cells draw their own bottom line (a collapsed table's border
    // scrolls away from under a sticky row).
    const head = box.querySelector("thead")!;
    expect(head.hasAttribute("data-sticky-head")).toBe(true);
    expect(head.className).toContain("[&_th]:shadow-[inset_0_-1px_0_var(--border)]");
    // The list is the container the hiding columns measure, and passes the page's height down (FILLS).
    expect(list.className).toContain("@container/main");
    for (const c of FILLS.split(" ")) expect(list.className.split(" ")).toContain(c);
  });

  it("a detail's tab is the same box, under its card and tabs", () => {
    render(
      <AdminDetail backLabel="Back" onBack={() => undefined} title="A firm" fields={[["Status", "Active"]]} tabs={[{ id: "members", label: "Members" }]} tab="members" onTab={() => undefined}>
        <Rows />
      </AdminDetail>,
    );
    const detail = document.querySelector("[data-admin-detail]")!;
    const box = document.querySelector("[data-detail-table]")!;
    expect(tableBox()).toBe(box);
    expectTableBox(box, [detail], "a detail");
    expect(box.parentElement).toBe(detail);
    expect(detail.lastElementChild).toBe(box);
    expect(box.querySelector("[data-metadata-card], [role=tablist], [data-back]")).toBeNull();
  });

  it("a table that isn't in a box (a card's, a sheet's) has no scroller of its own", () => {
    render(
      <AdminSheet open id="s" title="History" description="Every version." onClose={() => undefined}>
        <Rows />
      </AdminSheet>,
    );
    const sheet = document.querySelector('[data-admin-sheet="s"]')!;
    expect(sheet.querySelector("[data-table-scroll]")).toBeNull();
    // The drawer's body (between its header and its footer, components/form-drawer.tsx) is what scrolls; nothing in it does.
    const body = sheet.querySelector("[data-drawer-body]")!;
    expect(body.className.split(" ")).toContain("overflow-y-auto");
    for (const el of body.querySelectorAll("*")) expect(String(el.getAttribute("class") ?? "")).not.toMatch(/(^|\s)overflow(-y)?-(auto|scroll)(\s|$)/);
  });
});

describe("a row's details", () => {
  it("a short title, the status in a line, the facts as a two-column list, long text under its own heading, and the actions as labelled buttons", async () => {
    const did = vi.fn();
    const onClose = vi.fn();
    render(
      <AdminPeek
        open
        id="key"
        title="Model provider key"
        status="Key vault"
        facts={[["Type", "A_KEY"], null, ["Fingerprint", "0a1b2c3d"]]}
        notes={[["What it's for", LONG], ["Why it's read-only", null]]}
        actions={[{ label: "Replace key", onSelect: () => did("replace") }, { label: "Remove key", onSelect: () => did("remove"), destructive: true }]}
        onClose={onClose}
      />,
    );
    const peek = document.querySelector('[data-admin-peek="key"]')!;
    expect(peek.querySelector("h2")!.textContent).toBe("Model provider key");
    expect(peek.querySelector("[data-peek-status]")!.textContent).toBe("Key vault");
    expect([...peek.querySelectorAll("[data-peek-facts] dt")].map((d) => d.textContent)).toEqual(["Type", "Fingerprint"]);
    expect([...peek.querySelectorAll("[data-peek-facts] dd")].map((d) => d.textContent)).toEqual(["A_KEY", "0a1b2c3d"]);
    // Long text keeps a readable line length and wraps; a note with nothing to say isn't there.
    expect([...peek.querySelectorAll("[data-peek-note]")].map((n) => n.getAttribute("data-peek-note"))).toEqual(["What it's for"]);
    expect(peek.querySelector("[data-peek-note] p")!.textContent).toBe(LONG);
    expect(peek.querySelector("[data-peek-note] p")!.className).toContain("max-w-prose");
    // The row's actions again, as labelled buttons; choosing one closes the details and does it.
    const buttons = [...peek.querySelectorAll("[data-peek-actions] button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["Replace key", "Remove key"]);
    expect(buttons.map((b) => b.getAttribute("data-variant"))).toEqual(["outline", "destructive"]);
    await act(async () => void fireEvent.click(buttons[0]));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(did.mock.calls).toEqual([["replace"]]);
  });
});
