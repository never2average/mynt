import { expect } from "vitest";

// What the tests can see of the platform admin's table box (components/admin-kit.tsx TABLE_AREA) without a browser:
// its classes. A list's or a detail's table sits in ONE box of a fixed height (what's left of the page), which is the
// only scroller: the rows scroll inside it under a header row that stays put, and the page doesn't scroll. The
// measured half of this (heights, what really scrolls, the header after scrolling) is test/visual/shoot.mjs's.

const classes = (el: Element) => String(el.getAttribute("class") ?? "").split(/\s+/);
const SCROLLS = /^(overflow(-y)?-(auto|scroll))$/;

/** The table box under `root` ([data-table-view] in a list, [data-detail-table] in a detail). */
export const tableBox = (root: ParentNode = document) => root.querySelector("[data-table-scroll]");

/**
 * `box` is a table's one scroller, of the page's remaining height, with a sticky header row; and each of `wrappers`
 * (what sits between the page and the box) passes the page's height down without scrolling or pinning its own.
 */
export function expectTableBox(box: Element | null, wrappers: (Element | null)[] = [], where = "") {
  expect(box, `${where}: a table box`).not.toBeNull();
  const c = classes(box!);
  // It scrolls, down and (only on a page too narrow for its columns) sideways; shadcn's own wrapper doesn't.
  expect(c, where).toEqual(expect.arrayContaining(["overflow-auto", "[&_[data-slot=table-container]]:overflow-visible"]));
  // A fixed height: all the room left (grow, from a basis of 0px), able to shrink, never under a header and six rows.
  expect(c, where).toEqual(expect.arrayContaining(["grow", "shrink", "basis-0", "min-h-72"]));
  for (const no of ["shrink-0", "flex-1", "overflow-hidden", "h-full"]) expect(c, `${where}: not ${no}`).not.toContain(no);
  // In a side sheet it is as tall as its rows: the sheet's body is the scroller there.
  expect(c, where).toEqual(expect.arrayContaining(["[[role=dialog]_&]:shrink-0", "[[role=dialog]_&]:basis-auto", "[[role=dialog]_&]:min-h-0"]));
  // The header row stays at the top of the box, over the rows.
  const head = box!.querySelector("thead");
  if (head) expect(classes(head), `${where}: a sticky header row`).toEqual(expect.arrayContaining(["sticky", "top-0", "z-10", "bg-card"]));
  // Nothing inside the box scrolls down, and nothing between the page and the box does: one scroller.
  for (const el of box!.querySelectorAll("*")) expect(classes(el).filter((x) => SCROLLS.test(x)), `${where}: nothing in the box scrolls`).toEqual([]);
  for (const w of wrappers) {
    expect(w, `${where}: a wrapper`).not.toBeNull();
    const wc = classes(w!);
    expect(wc, `${where}: ${w!.tagName} passes the height down`).toEqual(expect.arrayContaining(["flex", "flex-1", "flex-col"]));
    // min-h-0 would let it be squeezed under what's in it; shrink-0 would make it as tall as its rows.
    expect(wc.filter((x) => SCROLLS.test(x) || x === "min-h-0" || x === "shrink-0" || x === "overflow-hidden"), `${where}: ${wc.join(" ")}`).toEqual([]);
  }
}

/**
 * The whole height chain of a platform admin page on screen: the page ([data-admin-page]) is the window's remaining
 * height and the scroller of last resort, and everything between it and the table's box passes that height down.
 */
export function expectHeightChain(where = "") {
  const page = document.querySelector("[data-admin-page]");
  const box = tableBox(page ?? document);
  expect(page, `${where}: the page`).not.toBeNull();
  expect(classes(page!), where).toEqual(expect.arrayContaining(["flex", "min-h-0", "flex-1", "flex-col", "overflow-y-auto"]));
  const between: Element[] = [];
  for (let el = box?.parentElement; el && el !== page; el = el.parentElement) between.push(el);
  expect(between.length, `${where}: wrappers between the page and the box`).toBeGreaterThan(0);
  expectTableBox(box, between, where);
}
