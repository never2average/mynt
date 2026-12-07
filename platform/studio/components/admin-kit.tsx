"use client"

// The platform admin's building blocks (/platform, components/platform-view.tsx), in the studio's list and detail layouts:
// a list is one toolbar row (full-width search, one Filters popover, labelled Import and Export CSV, then the tab's
// call to action) over a table paged 25 rows at a time; a detail is a metadata card on top, a tab selector, and each
// tab a table. Tabs only show; every change opens a sheet (AdminSheet), which posts to an /api/admin route and shows
// Mynt's answer in its words. Data loads platform-wide, never with the sidebar's workspace (no withWorkspace here).
//
// How a table stays tidy (AdminTable with `cols`):
// - It fits its page: a fixed layout as wide as the page, every cell one line, cut short with its full text in its
//   title. Low-priority columns hide while the page is narrow (HIDE), and a sideways scroll is only what's left for
//   a page too narrow for the columns that remain.
// - It is a box of a fixed height: what's left of the window under the page's header, tabs and toolbar and over its
//   pager (TABLE_AREA). Rows that don't fit scroll inside the box, under a header row that stays put; the page
//   itself doesn't scroll. Only in a window too short for about six rows does the box stop shrinking and the page
//   scroll instead. In a side sheet there is no box: the sheet's body is the scroller.
// - A row holds what someone scans for: a short name, a status, one or two facts. Its long text (what it's for, notes,
//   reasons) is in the row's details: a click on the row opens them (AdminPeek, or the row's own page).
// - A row's actions are ONE "more" menu at its end (RowActions), each item a label naming what it does, the
//   destructive ones last and apart. The toolbar's buttons stay labelled buttons.
// Server-renderable for the tests.
import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, Download, MoreHorizontal, Search, Upload } from "lucide-react"
import { DropdownMenu as MenuPrimitive } from "radix-ui"

import { FiltersPopover, type Facet } from "@/components/filter-controls"
import { ListPager, TOOLBAR_ROW, TOOLBAR_SEARCH } from "@/components/list-layout"
import { NotReady } from "@/components/not-available"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Drawer } from "@/components/form-drawer"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Tab, TabList } from "@/components/ui/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { registerList, rowSelector, useHighlighted } from "@/lib/highlight"
import type { Loaded } from "@/lib/use-compliance"
import { cn } from "@/lib/utils"

export type { Loaded }

/** Loads an admin route's data (no workspace in the address: the Admin area is platform-wide). */
export function useAdminData<T>(path: string | null, pick: (body: Record<string, unknown>) => T | undefined): { state: Loaded<T>; reload: () => void } {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])
  // A reload (after a drawer added something) keeps what's shown until the new answer is in, so the list and the
  // drawer over it stay on the page; another address starts from loading.
  const shownPath = useRef<string | null>(null)
  useEffect(() => {
    if (!path) return
    let live = true
    if (shownPath.current !== path) setState({ kind: "loading" })
    shownPath.current = path
    ;(async () => {
      const res = await fetch(path, { cache: "no-store" }).catch(() => null)
      if (res?.status === 401) {
        window.location.assign("/api/auth/login")
        return
      }
      const body = (await res?.json().catch(() => null)) as Record<string, unknown> | null
      if (!live) return
      if (res?.status === 404 && body?.error === "not_found" && !body.message) return setState({ kind: "error", message: "This is for Mynt admins." })
      if (!res?.ok || !body) return setState({ kind: "error", message: (body?.message as string) ?? "Couldn't reach Mynt. Please try again." })
      if (body.supported === false) return setState({ kind: "unsupported" })
      const data = pick(body)
      setState(data === undefined ? { kind: "error", message: "Mynt's answer wasn't readable." } : { kind: "ready", data })
    })()
    return () => {
      live = false
    }
  }, [path, pick, tick])
  return { state, reload }
}

/** A tab's body while its data isn't ready: loading, not offered by this Mynt yet, or an error. */
export function AdminNotReady<T>({ state, what }: { state: Exclude<Loaded<T>, { kind: "ready" }>; what: string }) {
  return <NotReady state={state} what={what} />
}

// The height chain, from the window down: <html> and <body> are the window's height and never scroll; the shell
// (components/platform-shell.tsx, or the studio's) is a column of that height, a header over the page
// (`[data-admin-page]`: `min-h-0 flex-1 overflow-y-auto`, the scroller of last resort); the page's content and every
// wrapper down to the list are `flex flex-1 flex-col` WITHOUT `min-h-0`, so each is as tall as the room it is given
// and never shorter than what's in it needs; and the table area (TABLE_AREA) is the one thing in that column that
// needs little (a header row and six rows) however many rows it holds, takes all the room left, and scrolls its rows
// inside itself. When even that little doesn't fit (a short window, or a lot above the table), the page scrolls.
// So a wrapper between the page and a list must stay a `flex flex-1 flex-col` (FILLS), or the box loses its height.
export const FILLS = "flex min-w-0 flex-1 flex-col"
// The box a table sits in. `basis-0` (0px, not flex-1's 0%, which counts as the rows' full height wherever a parent's
// height isn't settled yet) is what makes the box need only its minimum: `min-h-72`, a header row and six rows. It is
// the table's one scroller, down and (on a page too narrow for the columns) sideways: shadcn's own scroll wrapper
// around the <table> is turned off inside it, so the sticky header row sticks to this box.
// In a side sheet (a detail inside a dialog) the box is as tall as its rows instead, and the sheet's body scrolls.
export const TABLE_AREA =
  "min-h-72 shrink grow basis-0 overflow-auto rounded-lg border [&_[data-slot=table-container]]:overflow-visible [[role=dialog]_&]:min-h-0 [[role=dialog]_&]:shrink-0 [[role=dialog]_&]:basis-auto"

/** The frame of one of several tables stacked in a detail tab's box: it clips to its rounded border without becoming
 * a scroller (`overflow-clip`, not `overflow-hidden`), so each table's header row sticks to the box while that table
 * is the one being read. */
export const TABLE_FRAME = "overflow-clip rounded-lg border"

export const IMPORT_NOTE = "Importing a CSV comes with Mynt's next update."

/** A list: one toolbar row over its table and pager. The toolbar and the pager stay put; the table area between them
 * is what's left of the page's height, and its rows scroll inside it when there are more than fit (TABLE_AREA). */
export function AdminList({
  id,
  search,
  onSearch,
  searchLabel,
  facets,
  onClearFilters,
  dates,
  onExport,
  exportDisabled,
  importable = true,
  cta,
  note,
  children,
  page,
  pages,
  total,
  onPage,
}: {
  id: string
  search: string
  onSearch: (q: string) => void
  searchLabel: string
  facets?: Facet[]
  onClearFilters?: () => void
  dates?: React.ReactNode // a date range filter (components/filter-controls.tsx DateRangeFilter), beside Filters
  onExport?: () => void // none: a table with nothing worth exporting (a handful of fixed rows)
  exportDisabled?: boolean
  importable?: boolean // false: a table whose rows can never come from a file (the key vault: a key is typed in once)
  cta?: React.ReactNode
  note?: string | null // e.g. "The newest 500 of 812 are shown"
  children: React.ReactNode
  page: number
  pages: number
  total: number
  onPage: (p: number) => void
}) {
  // A drawer's "Show it in the list" clears this list's search and filters and goes to its first page.
  useEffect(() => registerList(() => (onSearch(""), onClearFilters?.(), onPage(1))), [onSearch, onClearFilters, onPage])
  return (
    <div className={`@container/main ${FILLS} gap-3`} data-admin-list={id}>
      <div className={TOOLBAR_ROW} data-toolbar>
        <div className={TOOLBAR_SEARCH}>
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => onSearch(e.target.value)} placeholder={searchLabel} aria-label={searchLabel} className="pl-8" />
        </div>
        {facets && facets.length > 0 && <FiltersPopover facets={facets} onClear={() => onClearFilters?.()} />}
        {dates}
        {importable && (
          <Button variant="outline" disabled title={IMPORT_NOTE} aria-description={IMPORT_NOTE} data-import>
            <Upload />
            Import
          </Button>
        )}
        {onExport && (
          <Button variant="outline" onClick={onExport} disabled={exportDisabled} data-export>
            <Download />
            Export CSV
          </Button>
        )}
        {cta}
      </div>
      {note && <p className="text-xs text-muted-foreground" data-list-note>{note}</p>}
      <div className={TABLE_AREA} data-table-view data-table-scroll>
        {children}
      </div>
      <ListPager page={page} pages={pages} total={total} onPage={onPage} />
    </div>
  )
}

/** The head of the column that holds each row's actions menu (RowActions): read out, not shown, and 3rem wide. */
export const ACTIONS = "Actions"

// Columns that give way on a narrow page (the list's own width, so an open sidebar counts): `wide` columns show from
// 56rem, `wider` from 64rem, `widest` from 72rem. What a hidden column says is still in the row's details.
export const HIDE = {
  wide: "hidden @4xl/main:table-cell",
  wider: "hidden @5xl/main:table-cell",
  widest: "hidden @6xl/main:table-cell",
} as const

/** For ONE column of a detail tab's table whose rows are their text (a finding, a note, a value) and have nowhere
 * deeper to put it: the column wraps instead of being cut short. Never for a list's rows: their long text is in
 * the row's details. */
export const WRAP = "whitespace-normal break-words"

/** One line, cut short, with the whole text in its title: for a cell whose content isn't plain text. */
export function Clip({ text, className, children, ...rest }: { text: string; children?: React.ReactNode } & React.ComponentProps<"span">) {
  return (
    <span className={cn("block truncate", className)} title={text} {...rest}>
      {children ?? text}
    </span>
  )
}

/** A plain table: its head, its rows (cells), and what it says when there are none. With onRow, a row also opens on a
 * click anywhere in it (its actions menu has the same, for the keyboard). With unavailable (why Mynt can't answer),
 * the table keeps its head and has one row, "Not available." and that reason: never an empty table, never a 0.
 *
 * With cols (one entry per column: its width and when it hides, e.g. "w-[30%]" or HIDE.wide, or null), the table is
 * laid out to fit its page: fixed layout, every cell one line and cut short (a text cell's full text is its title).
 * A column headed ACTIONS is the rows' actions menus. */
export function AdminTable({ head, rows, empty, rowKeys, onRow, opens, unavailable, cols }: { head: readonly string[]; rows: React.ReactNode[][]; empty: string | EmptyStateProps; rowKeys?: string[]; onRow?: (i: number) => void; opens?: boolean[]; unavailable?: string | null; cols?: readonly (string | null)[] }) {
  // opens: which rows a click opens, when not all of them do (a table of rows from several sources).
  const open = (i: number) => Boolean(onRow) && (opens?.[i] ?? true)
  // The row a drawer just added (lib/highlight.ts): shaded for a moment, and scrolled into view.
  const highlighted = useHighlighted()
  const hiIndex = highlighted && rowKeys ? rowKeys.indexOf(highlighted) : -1
  useEffect(() => {
    if (hiIndex < 0 || typeof document === "undefined") return
    document.querySelector<HTMLElement>(rowSelector(highlighted!))?.scrollIntoView?.({ block: "nearest" })
  }, [hiIndex, highlighted])
  const isActions = (j: number) => Boolean(cols) && head[j] === ACTIONS
  return (
    <Table className={cols ? "table-fixed" : undefined} data-fitted={cols ? "" : undefined}>
      {/* The header row stays at the top of the box its table scrolls in; its bottom line is a shadow, because a
          collapsed table's own border scrolls away from under a sticky row. */}
      <TableHeader className="sticky top-0 z-10 bg-card [&_th]:shadow-[inset_0_-1px_0_var(--border)] [&_tr]:border-b-0" data-sticky-head>
        <TableRow>
          {head.map((h, j) =>
            isActions(j) ? (
              <TableHead key={h} className="w-12" data-actions-head>
                <span className="sr-only">{h}</span>
              </TableHead>
            ) : (
              <TableHead key={h} className={cols ? cn("truncate", cols[j]) : undefined} title={cols ? h : undefined}>
                {h}
              </TableHead>
            ),
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {unavailable ? (
          <TableRow data-not-available>
            <TableCell colSpan={head.length} className="py-10 text-center whitespace-normal text-muted-foreground">
              {`Not available. ${unavailable}`}
            </TableCell>
          </TableRow>
        ) : rows.length ? (
          rows.map((cells, i) => (
            <TableRow key={rowKeys?.[i] ?? i} data-row={rowKeys?.[i]} data-highlighted={i === hiIndex ? "" : undefined} className={cn(open(i) && "cursor-pointer", "transition-colors duration-700", i === hiIndex && "bg-primary/10 hover:bg-primary/10")} onClick={open(i) ? () => onRow!(i) : undefined}>
              {cells.map((c, j) =>
                isActions(j) ? (
                  <TableCell key={j} className="w-12 py-1 text-right" data-actions-cell>
                    {c}
                  </TableCell>
                ) : (
                  <TableCell key={j} className={cn(j === 0 && "font-medium", cols && "truncate", cols?.[j])} title={cols && (typeof c === "string" || typeof c === "number") ? String(c) : undefined}>
                    {c}
                  </TableCell>
                ),
              )}
            </TableRow>
          ))
        ) : (
          <TableRow data-empty-row className="hover:bg-transparent">
            <TableCell colSpan={head.length} className={cn("py-10 text-center text-muted-foreground", cols && "whitespace-normal")}>
              {typeof empty === "string" ? empty : <EmptyState {...empty} />}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </Table>
  )
}

export type EmptyStateProps = {
  /** What to do, starting with a verb, five words or fewer, no full stop ("Add your first obligation"). */
  title: string
  /** One sentence on what the list holds and what the button does. */
  body: string
  /** The same button as the list's call to action (one primary action, Pajamas' empty states). */
  action?: React.ReactNode
}

/** A list with nothing in it yet (Pajamas, "Empty states"): a title that says
 * what to do, one sentence, and the same create button the toolbar has. A search or filter that hides every row says
 * "No results found" instead, with no button (pass a string). */
export function EmptyState({ title, body, action }: EmptyStateProps) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-2 py-4 text-center whitespace-normal" data-empty-state>
      <p className="text-sm font-semibold text-foreground" data-empty-title>
        {title}
      </p>
      <p className="text-sm text-muted-foreground">{body}</p>
      {action && (
        <div className="pt-2" data-empty-action>
          {action}
        </div>
      )}
    </div>
  )
}

/** The empty text of a list that a search or filter emptied (Pajamas: no call to action). */
export const NO_RESULTS = "No results found"

/** One thing a row can do: its label says what ("Replace key", "Stop run"), and choosing it opens that action's sheet. */
export type RowAction = {
  label: string
  onSelect: () => void
  destructive?: boolean // shown last, apart, in the destructive colour
  disabled?: boolean
  why?: string // why it's disabled, read out with it
  attrs?: Record<`data-${string}`, string | undefined> // the item's own data attributes (data-set-key="…")
}
export type RowActionList = readonly (RowAction | null | undefined | false)[]
const listed = (actions: RowActionList) => actions.filter((a): a is RowAction => Boolean(a))

/** True while a row's actions menu is open. A sheet that has such rows inside it (a table in a sheet) ignores a
 * request to close while this is true, so Escape closes the menu and not the sheet under it:
 * `onOpenChange={(o) => !o && !rowMenuOpen() && onClose()}`. */
export const rowMenuOpen = () => typeof document !== "undefined" && document.querySelector("[data-row-menu]") !== null

// shadcn's DropdownMenuContent (components/ui/dropdown-menu.tsx), with the one thing it can't be given: where the
// menu is put on the page (see RowActions).
const MENU_CONTENT =
  "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-44 origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95"

/** A row's actions, as one "more" menu at the end of the row: a button named "Actions for <the row>", opened by a
 * click or the keyboard (Enter, Space or the down arrow; arrows move, Escape closes), each item a label. A row with
 * nothing to do has no menu. Neither the button nor the menu opens the row itself.
 *
 * Two things keep it working beside sheets, whose focus trap knows nothing of this menu:
 * - it isn't modal: an item usually opens a sheet, and a modal menu's own focus trap would fight the sheet's;
 * - for a row inside a sheet (a table in a sheet), the menu is put inside that sheet rather than at the end of the
 *   page, so the sheet's focus trap lets the focus into it; and Escape closes the menu itself (rowMenuOpen is what
 *   the sheet checks, to stay open). */
export function RowActions({ name, actions }: { name: string; actions: RowActionList }) {
  const [open, setOpen] = useState(false)
  const [sheet, setSheet] = useState<HTMLElement | null>(null)
  const all = listed(actions)
  if (!all.length) return null
  const safe = all.filter((a) => !a.destructive)
  const destructive = all.filter((a) => a.destructive)
  const item = (a: RowAction) => (
    <DropdownMenuItem key={a.label} variant={a.destructive ? "destructive" : "default"} disabled={a.disabled} aria-description={a.disabled ? a.why : undefined} title={a.disabled ? a.why : undefined} onSelect={a.onSelect} data-row-action={a.label} {...a.attrs}>
      {a.label}
    </DropdownMenuItem>
  )
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Actions for ${name}`}
          title={`Actions for ${name}`}
          // Before it opens: the sheet this row is in, if it is in one.
          onPointerDownCapture={(e) => setSheet(e.currentTarget.closest<HTMLElement>("[role=dialog]"))}
          onKeyDownCapture={(e) => setSheet(e.currentTarget.closest<HTMLElement>("[role=dialog]"))}
          onClick={(e) => e.stopPropagation()}
          data-row-actions
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <MenuPrimitive.Portal container={sheet ?? undefined}>
        <MenuPrimitive.Content align="end" sideOffset={4} className={MENU_CONTENT} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === "Escape" && setOpen(false)} data-slot="dropdown-menu-content" data-row-menu>
          {safe.map(item)}
          {safe.length > 0 && destructive.length > 0 && <DropdownMenuSeparator />}
          {destructive.map(item)}
        </MenuPrimitive.Content>
      </MenuPrimitive.Portal>
    </DropdownMenu>
  )
}

/** A row's details, opened by a click on the row (or "View details" in its menu): a side sheet with a short title,
 * the row's status in a line, its facts as a two-column list, its long text (what it's for, notes, reasons) in
 * readable lines under them, and the row's actions again as labelled buttons at the bottom. A read view: choosing
 * an action closes the details and opens that action's sheet. */
export function AdminPeek({
  open,
  id,
  title,
  status,
  facts,
  notes = [],
  actions = [],
  onClose,
  children,
}: {
  open: boolean
  id: string
  title: string
  status: string // one line under the title: where the row stands
  facts: readonly (readonly [string, React.ReactNode] | null | false)[]
  notes?: readonly (readonly [string, string | null | undefined] | null | false)[] // long text, each under its own small heading; empty ones are left out
  actions?: RowActionList
  onClose: () => void
  children?: React.ReactNode // more of the row, under its notes (a small table)
}) {
  const buttons = listed(actions)
  return (
    <Sheet open={open} onOpenChange={(o) => !o && !rowMenuOpen() && onClose()}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto sm:max-w-md" data-admin-peek={id}>
        <SheetHeader className="pr-10">
          <SheetTitle className="break-words">{title}</SheetTitle>
          <SheetDescription data-peek-status>{status}</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-4">
          <dl className="grid grid-cols-[minmax(6rem,max-content)_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border p-3 text-sm" data-peek-facts>
            {facts.map((f) =>
              f ? (
                <Fragment key={f[0]}>
                  <dt className="text-muted-foreground">{f[0]}</dt>
                  <dd className="min-w-0 break-words" data-peek-fact={f[0]}>
                    {f[1]}
                  </dd>
                </Fragment>
              ) : null,
            )}
          </dl>
          {notes.map((n) =>
            n && n[1] ? (
              <section key={n[0]} className="flex flex-col gap-1" data-peek-note={n[0]}>
                <h3 className="text-xs font-medium text-muted-foreground">{n[0]}</h3>
                <p className="max-w-prose text-sm leading-relaxed break-words whitespace-pre-wrap">{n[1]}</p>
              </section>
            ) : null,
          )}
          {children}
          {buttons.length > 0 && (
            <div className="flex flex-wrap gap-2 border-t pt-4" data-peek-actions>
              {buttons.map((a) => (
                <Button key={a.label} size="sm" variant={a.destructive ? "destructive" : "outline"} disabled={a.disabled} aria-description={a.disabled ? a.why : undefined} title={a.disabled ? a.why : undefined} onClick={() => (onClose(), a.onSelect())} data-peek-action={a.label}>
                  {a.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** A detail page: Back, the metadata card (title, then label/value pairs, then the labelled actions), the tab selector
 * and the tab's table, in the same box of the page's remaining height as a list's (TABLE_AREA): the card and the tabs
 * stay put and the tab's rows scroll inside the box. Opened in a side sheet, it is as tall as its rows. */
export function AdminDetail<T extends string>({
  backLabel,
  onBack,
  title,
  subtitle,
  fields,
  actions,
  tabs,
  tab,
  onTab,
  children,
}: {
  backLabel: string
  onBack: () => void
  title: string
  subtitle?: string | null
  fields: [string, React.ReactNode][]
  actions?: React.ReactNode
  tabs: { id: T; label: string }[]
  tab: T
  onTab: (t: T) => void
  children: React.ReactNode
}) {
  return (
    <div className={`@container/main ${FILLS} gap-4`} data-admin-detail>
      <div>
        <Button variant="ghost" size="sm" onClick={onBack} data-back>
          <ArrowLeft />
          {backLabel}
        </Button>
      </div>
      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-metadata-card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold">{title}</h2>
            {subtitle && <p className="text-sm text-muted-foreground">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2" data-detail-actions>{actions}</div>}
        </div>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
          {fields.map(([label, value]) => (
            <div key={label} className="flex min-w-0 flex-col">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="truncate">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <TabList aria-label={`${title} tabs`}>
        {tabs.map((t) => (
          <Tab key={t.id} selected={tab === t.id} data-detail-tab={t.id} onClick={() => onTab(t.id)}>
            {t.label}
          </Tab>
        ))}
      </TabList>
      <div className={TABLE_AREA} data-detail-table data-table-scroll>
        {children}
      </div>
    </div>
  )
}

/** Posts one admin action and keeps what Mynt answered: busy, its refusal, or its message. */
export function useAdminAction(fetcher: typeof fetch = (...a) => fetch(...a)) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const reset = useCallback(() => {
    setBusy(false)
    setError(null)
    setResult(null)
  }, [])
  const run = useCallback(
    async (url: string, body: unknown): Promise<Record<string, unknown> | null> => {
      setBusy(true)
      setError(null)
      setResult(null)
      const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null)
      const data = (await res?.json().catch(() => null)) as Record<string, unknown> | null
      setBusy(false)
      if (res?.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("mynt:signed-out"))
      if (!res?.ok) {
        setError(typeof data?.message === "string" ? data.message : "Couldn't reach Mynt. Please try again.")
        return data
      }
      setResult(typeof data?.message === "string" ? data.message : "Done.")
      return data
    },
    [fetcher],
  )
  return { busy, error, result, run, reset }
}

/** An action's sheet (a change that isn't adding something: unlink, replace a key, decide): the shared drawer
 * (components/form-drawer.tsx) with its title, what it does, then its form; Mynt's answer under it. Adding things
 * uses FormDrawer. */
export function AdminSheet({ open, title, description, onClose, error, result, children, id }: { open: boolean; title: string; description: string; onClose: () => void; error?: string | null; result?: string | null; children: React.ReactNode; id: string }) {
  if (!open) return null
  return (
    <Drawer id={id} title={title} description={description} onRequestClose={onClose}>
      <div className="flex flex-col gap-3">
        {children}
        {error && (
          <p role="alert" className="text-sm text-destructive" data-sheet-error>
            {error}
          </p>
        )}
        {result && (
          <p role="status" className="text-sm font-medium" data-sheet-result>
            {result}
          </p>
        )}
      </div>
    </Drawer>
  )
}

export const fieldClass = "rounded-md border border-input bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/20"

/** A labelled field in a sheet's form. */
export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      {label}
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  )
}
