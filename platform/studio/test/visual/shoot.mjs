// Screenshots of the visual harness's screens (vite.config.ts builds them), at desktop and phone
// sizes, light and dark, with a note of anything wider than the page. Playwright is the machine's
// own (not a dependency): PLAYWRIGHT=<path to the playwright package>. Run under the browser lock:
//   with-browser-lock node test/visual/shoot.mjs <built dir> <out dir> [screen-prefix ...]
// A prefix that ends in $ names one screen exactly ('platform-keys$').
// WIDTH and HEIGHT (px) change the desktop window; THEMES=light keeps one theme; SHOTS=0 checks without
// writing screenshots; MID=1 also writes each table screen scrolled to the middle of its rows (….mid.png).
//
// On a screen built from the platform admin's lists and details (components/admin-kit.tsx: the platform admin, My
// firm, My services) it also checks the table's box, and exits 1 when a check fails:
//   (a) the document doesn't scroll down;
//   (b) the table's box ([data-table-scroll]) is the only thing that scrolls down, and its bottom edge and the pager
//       are inside the window. Two exceptions, both noted: the Overview has no such box (cards: its page is the one
//       scroller), and a page with so much above its table that the box is down to its minimum height (a header row
//       and six rows) scrolls too, rather than crushing the table;
//   (c) where the rows don't fit, the header row of the table being read is still at the top of the box after the
//       rows are scrolled to the middle and to the end, and the last row can be reached;
//   (d) nothing scrolls sideways: not the document, not the table.
// In a side sheet the table has no box of its own height: there the check is that the sheet's body is what scrolls
// and nothing inside it does.
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

const [dist, out, ...only] = process.argv.slice(2);
const { chromium } = await import(process.env.PLAYWRIGHT ?? "/usr/lib/node_modules/playwright/index.mjs");

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
const server = createServer(async (req, res) => {
  const path = join(dist, decodeURIComponent(new URL(req.url, "http://h").pathname).replace(/^\/$/, "/index.html"));
  try {
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(await readFile(path));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const click = (sel) => async (p) => p.locator(sel).first().click({ timeout: 5000 });
const SHOTS = [
  ["dashboard"],
  ["dashboard-empty"],
  ["investor", "dashboard", [click("[data-mode-trigger]"), async (p) => p.getByRole("menuitem", { name: /Investor/ }).click({ timeout: 5000 })]],
  ["sidebar-collapsed", "dashboard", [async (p) => p.locator("[data-site-header] [data-sidebar=trigger]").first().click()], "desktop"],
  ["sidebar-open-mobile", "dashboard", [async (p) => p.locator("[data-site-header] [data-sidebar=trigger]").first().click()], "mobile"],
  ["earn-start"],
  ["earn-slash", "earn-start", [async (p) => p.getByRole("textbox", { name: "Message input" }).fill("/")]],
  ["earn-wallet", "earn-start", [click('[data-wallet-picker="wallets"]')]],
  ["earn-pools"],
  ["earn-my-pools"],
  ["earn-strategies"],
  ["earn-approval", "earn-strategies", [click("[data-review]")], "desktop"],
  ["builds"],
  ["builds-empty"],
  ["licences"],
  ["audits-security"],
  ["audits-obligations"],
  ["audits-agreements"],
  ["audits-financial"],
  ["audits-workspace"],
  ["settings-members"],
  ["settings-invitations"],
  ["settings-apps"],
  ["settings-repositories"],
  ["connect"],
  ["new"],
  ["app"],
  // The builder chat's slash menu (empty, filtered, nothing matching), a workflow's confirmation sheet, and a run's
  // timeline card, running and waiting for a person.
  ["app-slash", "app", [async (p) => p.getByRole("textbox", { name: "Message input" }).fill("/")], "desktop"],
  ["app-slash-filtered", "app", [async (p) => p.getByRole("textbox", { name: "Message input" }).fill("/infosec")], "desktop"],
  ["app-slash-none", "app", [async (p) => p.getByRole("textbox", { name: "Message input" }).fill("/xyz")], "desktop"],
  ["app-workflow-sheet", "app", [async (p) => p.getByRole("textbox", { name: "Message input" }).fill("/test-loop"), async (p) => p.getByRole("textbox", { name: "Message input" }).press("Enter")], "desktop"],
  ["app-run", "app-run", [], "desktop"],
  ["app-run-waiting", "app-run-waiting", [], "desktop"],
  ...["pnl", "licences", "security", "sdk", "activity"].map((t) => [`app-${t}`, "app", [click(`[data-panel-tab="${t}"]`)], "desktop"]),
  // The platform admin (test/visual/platform.tsx), desktop only, each with its sidebar open and collapsed.
  ...[
    ["platform-keys"],
    ["platform-operational"],
    ["platform-esign"],
    ["platform-grading"],
    ["platform-runs", "platform-benchmarks"],
    ["platform-risk-register"],
    ["platform-task-sets", "platform-benchmarks", [click('[data-benchmarks-tab="task-sets"]')]],
    ["platform-firms"],
    ["platform-keys-many"],
    ["platform-operational-many"],
    ["platform-firms-many"],
    ["platform-overview"],
    ["platform-workspaces"],
    ["platform-workspace"],
    ["platform-workspace-activity", "platform-workspace", [click('[data-detail-tab="activity"]')]],
    ["platform-firm"],
    ["platform-licences"],
    ["platform-vendors"],
    ["platform-offerings", "platform-vendors", [click('[data-vendors-view="offerings"]')]],
    ["platform-audit"],
    ["platform-reviews"],
    ["platform-risk-models"],
    ["platform-risk-model"],
    ["platform-risk-model-versions", "platform-risk-model", [click('[data-detail-tab="versions"]')]],
    ["platform-risk"],
    ["platform-risk-treatment", "platform-risk", [click('[data-detail-tab="treatment"]')]],
    ["platform-risk-history", "platform-risk", [click('[data-detail-tab="history"]')]],
    ["platform-records", "platform-benchmarks", [click('[data-benchmarks-tab="records"]')]],
    ["platform-run"],
  ].flatMap(([name, screen = name, steps = []]) => [
    [name, screen, steps, "desktop"],
    [`${name}-collapsed`, screen, [...steps, click("[data-platform-header] [data-sidebar=trigger]")], "desktop"],
  ]),
  // The studio's own pages on the same list (their sidebar is the studio's).
  ["my-firm", "my-firm", [], "desktop"],
  ["my-services", "my-services", [], "desktop"],
  // A detail in a side sheet (a risk, from an app's Security & risk tab): its tab's table is as tall as its rows and
  // the sheet's body is the one scroller.
  ["app-risk-sheet", "app", [click('[data-panel-tab="security"]'), click("[data-open-risk]"), click('[data-detail-tab="history"]')], "desktop"],
  // A row's actions menu, and its details (a click on the row).
  ["platform-keys-menu", "platform-keys", [click('[data-row="CLERK_WEBHOOK_SECRET"] [data-row-actions]')], "desktop"],
  ["platform-keys-details", "platform-keys", [click('[data-row="CLERK_WEBHOOK_SECRET"] td')], "desktop"],
  // A table in a sheet (Risk grading's version history), with a row's menu open inside it.
  ["platform-grading-history", "platform-grading", [click("[data-grading-history-open]"), click('[data-grading-history] [data-row="1"] [data-row-actions]')], "desktop"],
];
// WIDTH=<px> and HEIGHT=<px> shoot the desktop size at another width (1280, 1920) or height (700).
const SIZES = { desktop: { width: Number(process.env.WIDTH ?? 1440), height: Number(process.env.HEIGHT ?? 900) }, mobile: { width: 390, height: 844 } };
const THEMES = (process.env.THEMES ?? "light,dark").split(",");
const WRITE = process.env.SHOTS !== "0";
// A screenshot's name says its height when it isn't the usual one.
const sized = (size) => (size === "desktop" && SIZES.desktop.height !== 900 ? `${size}-h${SIZES.desktop.height}` : size);

// The table box checks, in the page. Returns null on a screen without the admin kit's lists.
const checkTables = async (page, pageMayScroll) =>
  page.evaluate(async (pageMayScroll) => {
    const shown = [...document.querySelectorAll("[data-table-scroll]")].filter((el) => el.getBoundingClientRect().height > 0);
    const boxes = shown.filter((el) => !el.closest("[role=dialog]"));
    const inSheet = shown.filter((el) => el.closest("[role=dialog]"));
    if (!shown.length && !document.querySelector("[data-admin-page]")) return null;
    const H = window.innerHeight;
    const W = window.innerWidth;
    const tag = (el) => `${el.tagName.toLowerCase()}[${[...el.attributes].filter((a) => a.name.startsWith("data-")).map((a) => a.name).slice(0, 2).join(",")}]`;
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const fails = [];
    // (a) the document
    const doc = document.scrollingElement;
    if (doc.scrollHeight > H + 1 || document.body.scrollHeight > H + 1) fails.push(`(a) the document scrolls down: ${Math.max(doc.scrollHeight, document.body.scrollHeight)}>${H}`);
    // (b) what scrolls down: only a table's box (and an open sheet's own body, never something inside it).
    // A box at its minimum height (min-h-72: 288px): the window is too short for what's above the table.
    const atMinimum = boxes.length > 0 && boxes.every((box) => Math.round(box.getBoundingClientRect().height) <= 288);
    const scrollers = [];
    // On a page that isn't the admin kit's own (an app's panel with a risk open in a sheet), only the sheet is looked at.
    const scope = boxes.length || document.querySelector("[data-admin-page]") ? "body *" : "[role=dialog], [role=dialog] *";
    for (const el of document.querySelectorAll(scope)) {
      const cs = getComputedStyle(el);
      if (!/auto|scroll/.test(cs.overflowY) || el.scrollHeight <= el.clientHeight + 1 || !el.getBoundingClientRect().height) continue;
      scrollers.push(`${tag(el)} ${el.scrollHeight}>${el.clientHeight}`);
      const isBox = boxes.includes(el);
      const isSheet = el.matches("[role=dialog]");
      const isPage = boxes.length ? boxes.every((box) => el.contains(box)) : el.contains(document.querySelector("[data-admin-overview]"));
      if (!(isBox || isSheet || (isPage && (pageMayScroll || atMinimum)))) fails.push(`(b) ${tag(el)} scrolls down too: ${el.scrollHeight}>${el.clientHeight}`);
    }
    const sheetOpen = document.querySelector("[role=dialog]") !== null;
    const measured = [];
    for (const box of inSheet) {
      const sheet = box.closest("[role=dialog]");
      const rows = box.querySelectorAll("tbody tr").length;
      const own = box.scrollHeight > box.clientHeight + 1;
      if (own) fails.push(`(b) a table in a sheet scrolls on its own: ${box.scrollHeight}>${box.clientHeight}`);
      if (box.scrollWidth > box.clientWidth + 1) fails.push(`(d) a table in a sheet scrolls sideways: ${box.scrollWidth}>${box.clientWidth}`);
      measured.push({ box: `${tag(box)} in a sheet`, height: Math.round(box.getBoundingClientRect().height), rows, rowsHeight: box.scrollHeight, scrolls: own, sheetScrolls: sheet.scrollHeight > sheet.clientHeight + 1, header: "not needed: the sheet scrolls, not the table" });
    }
    for (const box of boxes) {
      const r = box.getBoundingClientRect();
      if (!atMinimum && r.bottom > H + 0.5) fails.push(`(b) the table's box ends below the window: ${Math.round(r.bottom)}>${H}`);
      const pager = box.parentElement?.querySelector(":scope > [data-pager]");
      if (!atMinimum && pager && pager.getBoundingClientRect().bottom > H + 0.5) fails.push(`(b) the pager is below the window: ${Math.round(pager.getBoundingClientRect().bottom)}>${H}`);
      const rows = box.querySelectorAll("tbody tr").length;
      const overflows = box.scrollHeight > box.clientHeight + 1;
      const m = { box: tag(box), height: Math.round(r.height), bottom: Math.round(r.bottom), rows, rowsHeight: box.scrollHeight, scrolls: overflows, atMinimum, header: "not needed: the rows fit" };
      // (c) the header row stays while the rows scroll. In a box of several tables (a detail tab of sections), it is
      // the header of the table whose rows are passing under the top of the box.
      const tables = [...box.querySelectorAll("table")].filter((t) => t.querySelector("thead"));
      if (overflows && tables.length) {
        const top = r.top + box.clientTop;
        const stuck = [];
        for (const to of [Math.round((box.scrollHeight - box.clientHeight) / 2), box.scrollHeight]) {
          box.scrollTop = to;
          await frame();
          if (box.scrollTop <= 0) stuck.push(false);
          for (const table of tables) {
            const head = table.querySelector("thead");
            const tr = table.getBoundingClientRect();
            const h = head.getBoundingClientRect();
            if (!(tr.top < top - 1 && tr.bottom > top + h.height + 1)) continue; // not the table at the top of the box
            const t = head.querySelector("th").getBoundingClientRect();
            const onTop = document.elementFromPoint(t.left + Math.min(8, t.width / 2), t.top + t.height / 2);
            // Under an open sheet the page is covered, so only where the header row is can be checked.
            stuck.push(Math.abs(h.top - top) <= 1 && (sheetOpen || head.contains(onTop)));
          }
        }
        const lastRows = box.querySelectorAll("tbody tr:last-child");
        const reached = lastRows[lastRows.length - 1].getBoundingClientRect().bottom <= r.bottom + 1;
        m.header = !stuck.length ? "not checked: no table was under the top of the box" : stuck.every(Boolean) ? "stays at the top, mid-list and at the end" : "MOVED";
        if (stuck.length && !stuck.every(Boolean)) fails.push(`(c) the header row didn't stay at the top of ${tag(box)}`);
        if (!reached) fails.push(`(c) the last row can't be scrolled into ${tag(box)}`);
        box.scrollTop = 0;
        await frame();
      }
      // (d) sideways
      if (box.scrollWidth > box.clientWidth + 1) fails.push(`(d) the table scrolls sideways: ${box.scrollWidth}>${box.clientWidth}`);
      measured.push(m);
    }
    if (doc.scrollWidth > W) fails.push(`(d) the document scrolls sideways: ${doc.scrollWidth}>${W}`);
    for (const el of document.querySelectorAll("[data-admin-page] *, [data-admin-list] *")) {
      if (boxes.includes(el)) continue;
      if (/auto|scroll/.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1 && el.querySelector("table")) fails.push(`(d) ${tag(el)} scrolls sideways: ${el.scrollWidth}>${el.clientWidth}`);
    }
    return { fails, scrollers, boxes: measured };
  }, pageMayScroll);

await mkdir(out, { recursive: true });
const browser = await chromium.launch();
const notes = [];
for (const [name, screen = name, steps = [], onlySize] of SHOTS) {
  if (only.length && !only.some((o) => (o.endsWith("$") ? name === o.slice(0, -1) : name.startsWith(o)))) continue;
  for (const [size, viewport] of Object.entries(SIZES)) {
    if (onlySize && onlySize !== size) continue;
    for (const theme of THEMES) {
      const page = await browser.newPage({ viewport, colorScheme: theme, isMobile: size === "mobile", hasTouch: size === "mobile" });
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e.stack ?? e.message).split("\n").slice(0, 4).join(" | ").slice(0, 400)));
      await page.goto(`${origin}/?screen=${screen}&theme=${theme}`);
      await page.waitForTimeout(Number(process.env.SETTLE_MS ?? 2000)); // charts finish animating
      try {
        for (const s of steps) {
          await s(page);
          await page.waitForTimeout(1500);
        }
      } catch (e) {
        errors.push(`step: ${String(e.message).split("\n")[0]}`);
      }
      // What sticks out past the right edge of the page, outside anything that scrolls sideways.
      const wide = await page.evaluate(() => {
        const W = window.innerWidth;
        const scrolls = (el) => {
          for (let a = el.parentElement; a; a = a.parentElement) {
            const o = getComputedStyle(a).overflowX;
            if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return a !== document.body && a !== document.documentElement;
          }
          return false;
        };
        const hits = [];
        for (const el of document.querySelectorAll("body *")) {
          const r = el.getBoundingClientRect();
          if (r.width && r.right > W + 1 && !scrolls(el)) hits.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${String(el.className).split(" ").slice(0, 3).join(".")} right=${Math.round(r.right)}`);
        }
        return { page: document.documentElement.scrollWidth > W, hits: hits.slice(0, 5) };
      });
      // The admin kit's tables (see the top of this file). The Overview is cards, not a list: its page scrolls.
      const tables = size === "desktop" ? await checkTables(page, screen === "platform-overview") : null;
      if (tables?.fails.length) process.exitCode = 1;
      const file = `${name}.${sized(size)}.${theme}.png`;
      if (WRITE) await page.screenshot({ path: join(out, file) });
      if (WRITE && process.env.MID === "1" && tables?.boxes.some((b) => b.scrolls)) {
        await page.evaluate(() => {
          for (const box of document.querySelectorAll("[data-table-scroll]")) box.scrollTop = Math.round((box.scrollHeight - box.clientHeight) / 2);
        });
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(out, file.replace(/\.png$/, ".mid.png")) });
      }
      notes.push({ file, errors, wide, tables });
      await page.close();
    }
  }
}
await browser.close();
server.close();
await writeFile(join(out, "notes.json"), JSON.stringify(notes, null, 1));
for (const n of notes) if (n.errors.length || n.wide.page || n.wide.hits.length || n.tables?.fails.length) console.log(n.file, JSON.stringify({ errors: n.errors, wide: n.wide, tables: n.tables?.fails }));
const checked = notes.filter((n) => n.tables);
if (checked.length) console.log(`table boxes: ${checked.filter((n) => !n.tables.fails.length).length} of ${checked.length} screens pass (a) to (d)`);
console.log(`${notes.length} screens ${WRITE ? "shot" : "checked"}, notes in ${out}`);
