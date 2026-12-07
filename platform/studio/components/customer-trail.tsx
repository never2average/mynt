"use client"

// The customers' audit trail of one app or one product (lib/customers.ts), read live from Mynt as the signed-in user:
// - CustomersList: the Customers tab's list of customers, one row each (who, environments, first and last seen, their
//   latest event and counts), with search, Filters (environment, product), the date range with its quick choices,
//   Export CSV and pages. A row opens the customer's page in place: its metadata card, then tabs, each a table:
//   Activity (their trail), Products, Consents, Hand-offs and Money.
// - CustomerEvents: the Activity tab's customer events, the same trail for every customer, with Filters (event type,
//   category, environment, who) and a row's details in a side peek.
// Read views only: nothing here changes anything. Mynt decides who sees what: the app's workspace owners and admins see
// the app's own customer references, everyone else pseudonyms. Where Mynt can't answer, the table says "Not
// available." and why; a count Mynt didn't give is "Not measured", never 0.
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { ACTIONS, AdminDetail, AdminList, AdminPeek, AdminTable, Clip, HIDE, RowActions } from "@/components/admin-kit"
import { DateRangeFilter } from "@/components/filter-controls"
import { downloadCsv } from "@/components/licences-view"
import { usePaged } from "@/components/list-layout"
import { Skeleton } from "@/components/ui/skeleton"
import { csvOf } from "@/lib/admin"
import {
  actorWords,
  CATEGORY_LABELS,
  countWords,
  customerCsvRow,
  customerName,
  CUSTOMERS_CSV_HEAD,
  dollars,
  ENVIRONMENT_LABELS,
  ENVIRONMENTS,
  eventCsvRow,
  eventFacets,
  EVENTS_CSV_HEAD,
  filterCustomers,
  filterEvents,
  NO_CUSTOMER_FILTERS,
  NO_EVENT_FILTERS,
  scopeQuery,
  shortPseudonym,
  statusWords,
  whenWords,
  type CustomerDetail,
  type CustomerEvent,
  type CustomerEvents,
  type CustomerFilters,
  type CustomerList,
  type CustomerRow,
  type CustomerScope,
  type EventFilters,
} from "@/lib/customers"

export type Loaded<T> = { kind: "loading" } | { kind: "unsupported"; message: string } | { kind: "refused"; message: string } | { kind: "error"; message: string } | { kind: "ready"; data: T }

/** One read of /api/customers: Mynt's refusal (who may not see these customers) is "Not available." with its reason. */
const browserFetch: typeof fetch = (...a) => fetch(...a)
// `refresh`: read again when it changes (the tab's own reads), keeping what's shown until the answer comes.
export function useCustomerData<T>(path: string | null, pick: (body: Record<string, unknown>) => T | undefined, fetcher: typeof fetch = browserFetch, refresh: unknown = null): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ kind: "loading" })
  const shown = useRef<string | null>(null)
  useEffect(() => {
    if (!path) return
    let live = true
    if (shown.current !== path) setState({ kind: "loading" })
    shown.current = path
    ;(async () => {
      const res = await fetcher(path, { cache: "no-store" }).catch(() => null)
      if (res?.status === 401) {
        window.location.assign("/api/auth/login")
        return
      }
      const body = (await res?.json().catch(() => null)) as Record<string, unknown> | null
      if (!live) return
      const message = typeof body?.message === "string" ? body.message : null
      if (body?.supported === false) return setState({ kind: "unsupported", message: message ?? "The customers' audit trail comes with Mynt's next update." })
      if (res && (res.status === 403 || res.status === 422)) return setState({ kind: "refused", message: message ?? "Mynt didn't let you read these customers." })
      if (!res?.ok || !body) return setState({ kind: "error", message: message ?? "Couldn't reach Mynt. Please try again." })
      const data = pick(body)
      setState(data === undefined ? { kind: "error", message: "Mynt's answer wasn't readable." } : { kind: "ready", data })
    })()
    return () => {
      live = false
    }
  }, [path, pick, fetcher, refresh])
  return state
}

const why = (s: Loaded<unknown>) => (s.kind === "unsupported" || s.kind === "refused" ? s.message : null)

function NotLoaded({ state }: { state: Exclude<Loaded<unknown>, { kind: "ready" }> }) {
  if (state.kind === "loading") return <Skeleton className="h-72 w-full rounded-lg" data-loading />
  if (state.kind === "error")
    return (
      <p role="alert" className="text-sm text-destructive">
        {state.message}
      </p>
    )
  return (
    <div className="rounded-lg border" data-customers-unavailable>
      <AdminTable head={["Customers"]} rows={[]} empty="" unavailable={state.message} />
    </div>
  )
}

const envWords = (envs: readonly string[]) => (envs.length ? envs.map((e) => ENVIRONMENT_LABELS[e as "live"] ?? e).join(", ") : "—")
const params = (o: Record<string, string | null | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v)
    .map(([k, v]) => `&${k}=${encodeURIComponent(v!)}`)
    .join("")

// ---- the list of customers ----

const CUSTOMER_HEAD = ["Customer", "Environments", "Last seen", "Latest event", "Hand-offs", "Money", ACTIONS] as const
const CUSTOMER_COLS = ["w-[26%]", "w-28", "w-40", null, HIDE.wide, HIDE.wide, null] as const

export function CustomersListView({ data, limit, onOpen, from, to, onDates, now }: { data: CustomerList; limit: number; onOpen: (c: CustomerRow) => void; from: string; to: string; onDates: (from: string, to: string) => void; now?: Date }) {
  const [f, setF] = useState<CustomerFilters>(NO_CUSTOMER_FILTERS)
  const shown = useMemo(() => filterCustomers(data.customers, f), [data.customers, f])
  const { page, pages, shown: onPage, setPage } = usePaged(shown)
  const set = (patch: Partial<CustomerFilters>) => {
    setF((x) => ({ ...x, ...patch }))
    setPage(1)
  }
  const products = [...new Set(data.customers.flatMap((c) => c.productIds))].sort()
  const facet = (id: "environment" | "product", label: string, options: { value: string; label: string }[]) => ({ id, label, options, selected: f[id], onChange: (v: string[]) => set({ [id]: v }) })
  const notes = [
    data.showsReferences ? null : "Customers are shown by pseudonym: only the app's workspace owners and admins see its own references.",
    data.pseudonymNote,
    data.unnamed ? `${data.unnamed} customer${data.unnamed === 1 ? "" : "s"} can't be named on this server, so ${data.unnamed === 1 ? "isn't" : "aren't"} listed.` : null,
    (data.total ?? 0) > data.customers.length || data.truncated ? `The ${limit} most recently active customers are loaded; search and filters look through those.` : null,
  ].filter(Boolean)
  return (
    <AdminList
      id="customers"
      search={f.query}
      onSearch={(q) => set({ query: q })}
      searchLabel={data.showsReferences ? "Search customers by reference, pseudonym or product" : "Search customers by pseudonym or product"}
      facets={[facet("environment", "Environment", ENVIRONMENTS.map((e) => ({ value: e, label: ENVIRONMENT_LABELS[e] }))), facet("product", "Product", products.map((p) => ({ value: p, label: p })))]}
      onClearFilters={() => set({ environment: [], product: [] })}
      dates={<DateRangeFilter label="Active" from={from} to={to} now={now} onChange={onDates} />}
      onExport={() => downloadCsv("customers.csv", csvOf(CUSTOMERS_CSV_HEAD, shown.map(customerCsvRow)))}
      exportDisabled={!shown.length}
      importable={false}
      note={notes.join(" ") || null}
      page={page}
      pages={pages}
      total={shown.length}
      onPage={setPage}
    >
      <AdminTable
        head={CUSTOMER_HEAD}
        cols={CUSTOMER_COLS}
        rowKeys={onPage.map((c) => c.key)}
        onRow={(i) => onOpen(onPage[i])}
        rows={onPage.map((c) => [
          <Clip key="c" text={customerName(c)} data-customer={c.key} />,
          envWords(c.environments),
          <Clip key="w" text={whenWords(c.lastSeen)} className="tabular-nums" />,
          c.lastEvent ?? "—",
          countWords(c.handoffs),
          countWords(c.moneyMovements),
          <RowActions key="o" name={customerName(c)} actions={[{ label: "Open customer", onSelect: () => onOpen(c), attrs: { "data-open-customer": c.key } }]} />,
        ])}
        empty={data.customers.length ? "No customers match these filters." : from || to ? "No customer was active in these dates." : "No customers yet: they appear here from their first client session, hand-off or enrolment."}
      />
    </AdminList>
  )
}

// ---- the trail ----

const EVENT_HEAD = ["When", "Event", "Customer", "Environment", "Who", ACTIONS] as const
const EVENT_COLS = ["w-40", null, "w-[20%]", "w-24", HIDE.wide, null] as const

export function CustomerEventsView({
  data,
  limit,
  from,
  to,
  onDates,
  showCustomer = true,
  now,
}: {
  data: CustomerEvents
  limit: number
  from: string
  to: string
  onDates: (from: string, to: string) => void
  showCustomer?: boolean
  now?: Date
}) {
  const [f, setF] = useState<EventFilters>(NO_EVENT_FILTERS)
  const [peek, setPeek] = useState<CustomerEvent | null>(null)
  const options = useMemo(() => eventFacets(data.events), [data.events])
  const shown = useMemo(() => filterEvents(data.events, f), [data.events, f])
  const { page, pages, shown: onPage, setPage } = usePaged(shown)
  const set = (patch: Partial<EventFilters>) => {
    setF((x) => ({ ...x, ...patch }))
    setPage(1)
  }
  const facet = (id: "category" | "kind" | "environment" | "actor", label: string) => ({ id, label, options: options[id], selected: f[id], onChange: (v: string[]) => set({ [id]: v }) })
  const head = showCustomer ? EVENT_HEAD : EVENT_HEAD.filter((h) => h !== "Customer")
  const cols = showCustomer ? EVENT_COLS : EVENT_COLS.filter((_, i) => i !== 2)
  return (
    <>
      <AdminList
        id="customer-events"
        search={f.query}
        onSearch={(q) => set({ query: q })}
        searchLabel="Search customer events by what happened, who, record or detail"
        facets={[facet("category", "Event type"), facet("kind", "Event"), facet("environment", "Environment"), facet("actor", "Who")]}
        onClearFilters={() => set({ category: [], kind: [], environment: [], actor: [] })}
        dates={<DateRangeFilter label="When" from={from} to={to} now={now} onChange={onDates} />}
        onExport={() => downloadCsv("customer-events.csv", csvOf(EVENTS_CSV_HEAD, shown.map(eventCsvRow)))}
        exportDisabled={!shown.length}
        importable={false}
        note={data.more ? `The newest ${limit} events are loaded; search and filters look through those. Narrow the dates to see older ones.` : null}
        page={page}
        pages={pages}
        total={shown.length}
        onPage={setPage}
      >
        <AdminTable
          head={head}
          cols={cols}
          rowKeys={onPage.map((e) => e.id)}
          onRow={(i) => setPeek(onPage[i])}
          rows={onPage.map((e) => [
            <Clip key="w" text={whenWords(e.at)} className="tabular-nums" />,
            <Clip key="s" text={e.summary} data-event-kind={e.kind} />,
            ...(showCustomer ? [<Clip key="c" text={e.customer ? customerName(e.customer) : "No customer named"} />] : []),
            ENVIRONMENT_LABELS[e.environment],
            <Clip key="a" text={actorWords(e)} />,
            <RowActions key="o" name={`${e.label}, ${whenWords(e.at)}`} actions={[{ label: "View details", onSelect: () => setPeek(e), attrs: { "data-view-event": e.id } }]} />,
          ])}
          empty={data.events.length ? "No events match these filters." : from || to ? "Nothing happened to these customers in these dates." : "Nothing has happened to a customer yet."}
        />
      </AdminList>
      <AdminPeek
        open={peek !== null}
        id="customer-event"
        title={peek?.label ?? ""}
        status={peek ? `${whenWords(peek.at)} · ${ENVIRONMENT_LABELS[peek.environment]}` : ""}
        facts={
          peek
            ? [
                ["Event type", peek.category ? CATEGORY_LABELS[peek.category] : "—"],
                ["Customer", peek.customer ? customerName(peek.customer) : "No customer named"],
                peek.customer?.ref ? ["Pseudonym", <code key="p" className="text-xs break-all">{peek.customer.id ?? "—"}</code>] : null,
                ["Who", actorWords(peek)],
                peek.actor.id ? ["Who (id)", <code key="i" className="text-xs break-all">{peek.actor.id}</code>] : null,
                ["App", peek.inApp?.name ?? peek.inApp?.id ?? "—"],
                ["Products", peek.productIds.join(", ") || "—"],
                ["Evidence", <code key="r" className="text-xs break-all">{`${peek.record.type}: ${peek.record.id}`}</code>],
                ...peek.details.map(([k, v]) => [k, v] as const),
              ]
            : []
        }
        notes={peek ? [["What happened", peek.summary]] : []}
        onClose={() => setPeek(null)}
      />
    </>
  )
}

// ---- one customer ----

type DetailTab = "activity" | "products" | "consents" | "handoffs" | "money"
const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: "activity", label: "Activity" },
  { id: "products", label: "Products" },
  { id: "consents", label: "Consents" },
  { id: "handoffs", label: "Hand-offs" },
  { id: "money", label: "Money" },
]

export function CustomerDetailView({
  detail,
  events,
  onBack,
  initialTab = "activity",
}: {
  detail: CustomerDetail
  events: Loaded<CustomerEvents>
  onBack: () => void
  initialTab?: DetailTab
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab)
  const name = customerName({ id: detail.id, ref: detail.ref, kind: detail.kind })
  return (
    <AdminDetail
      backLabel="Back to customers"
      onBack={onBack}
      title={name}
      subtitle={detail.kind === "consumer" ? "A consumer enrolled directly" : detail.inApp ? `A customer of ${detail.inApp.name ?? detail.inApp.id}` : null}
      fields={[
        ["Pseudonym", <code key="p" className="text-xs" title={detail.id ?? undefined}>{shortPseudonym(detail.id) ?? "Not available"}</code>],
        ["Environments", envWords(detail.environments)],
        ["First seen", whenWords(detail.firstSeen)],
        ["Last seen", whenWords(detail.lastSeen)],
        ["Events", countWords(detail.events)],
        ["Products", String(detail.products.length)],
        ["Consents given", String(detail.consents.filter((c) => c.state === "given").length)],
        ["Hand-offs", String(detail.handoffs.length)],
      ]}
      tabs={DETAIL_TABS}
      tab={tab}
      onTab={setTab}
    >
      {tab === "activity" &&
        (events.kind === "ready" ? (
          <AdminTable
            head={["When", "Event", "Environment", "Who", "Evidence"]}
            cols={["w-40", null, "w-24", HIDE.wide, HIDE.wider]}
            rowKeys={events.data.events.map((e) => e.id)}
            rows={events.data.events.map((e) => [whenWords(e.at), e.summary, ENVIRONMENT_LABELS[e.environment], actorWords(e), `${e.record.type}: ${e.record.id}`])}
            empty="Nothing recorded for this customer."
          />
        ) : events.kind === "loading" ? (
          <Skeleton className="h-48 w-full" />
        ) : (
          <AdminTable head={["When", "Event"]} rows={[]} empty="" unavailable={why(events) ?? (events.kind === "error" ? events.message : null)} />
        ))}
      {tab === "products" && (
        <AdminTable
          head={["Product", "Environments", "First seen", "Last seen", "Events"]}
          rowKeys={detail.products.map((p) => p.productId)}
          rows={detail.products.map((p) => [p.productId, envWords(p.environments), whenWords(p.firstSeen), whenWords(p.lastSeen), countWords(p.events)])}
          empty={detail.enrollments.length ? "Enrolled directly; see the enrolments below." : "No product named in this customer's events."}
        />
      )}
      {tab === "products" && detail.enrollments.length > 0 && (
        <AdminTable
          head={["Enrolment", "Product", "Status", "Enrolled"]}
          rowKeys={detail.enrollments.map((n) => n.id)}
          rows={detail.enrollments.map((n) => [n.id, n.productId ?? "—", statusWords(n.status), whenWords(n.enrolledAt)])}
          empty=""
        />
      )}
      {tab === "consents" && (
        <AdminTable
          head={["Product", "Purpose or document", "State", "When", "Environment", "Evidence"]}
          rowKeys={[...detail.consents.map((c) => `c:${c.evidenceId}`), ...detail.disclosures.map((d) => `d:${d.evidenceId}`)]}
          rows={[
            ...detail.consents.map((c) => [c.productId ?? "—", c.purpose, c.state === "given" ? "Consent given" : "Consent withdrawn", whenWords(c.at), ENVIRONMENT_LABELS[c.environment], c.evidenceId]),
            ...detail.disclosures.map((d) => [d.productId ?? "—", d.document, "Disclosure shown", whenWords(d.at), ENVIRONMENT_LABELS[d.environment], d.evidenceId]),
          ]}
          empty="No consent or disclosure recorded for this customer."
        />
      )}
      {tab === "handoffs" && (
        <AdminTable
          head={["Hand-off", "Product", "Action", "Status", "Started", "Ended", "Environment"]}
          rowKeys={detail.handoffs.map((h) => h.id)}
          rows={detail.handoffs.map((h) => [h.id, h.productId ?? "—", h.action ?? "—", statusWords(h.status), whenWords(h.startedAt), h.resolvedAt ? whenWords(h.resolvedAt) : "Not yet", ENVIRONMENT_LABELS[h.environment]])}
          empty="No hand-off for this customer."
        />
      )}
      {tab === "handoffs" && (
        <AdminTable
          head={["Vendor service", "Product", "Service", "Status", "Requested", "Last change", "Environment"]}
          rowKeys={detail.services.map((s) => s.id)}
          rows={detail.services.map((s) => [s.id, s.productId ?? "—", s.serviceType ?? "—", statusWords(s.status), whenWords(s.requestedAt), whenWords(s.updatedAt), ENVIRONMENT_LABELS[s.environment]])}
          empty="No vendor service (identity check, quote or transfer) for this customer."
        />
      )}
      {tab === "money" && (
        <AdminTable
          head={["Movement", "Product", "Direction", "Amount", "Settled", "Status", "Requested", "Environment"]}
          rowKeys={detail.money.map((m) => m.id)}
          rows={[
            ...detail.money.map((m) => [
              m.id,
              m.productId ?? "—",
              m.direction?.replace("_", " ") ?? "—",
              dollars(m.amountCents),
              m.status === "settled" || m.status === "reversed" ? dollars(m.settledCents ?? m.amountCents) : "—",
              statusWords(m.status),
              whenWords(m.requestedAt),
              ENVIRONMENT_LABELS[m.environment],
            ]),
          ]}
          empty="No money movement for this customer."
        />
      )}
    </AdminDetail>
  )
}

// ---- the sections the tabs show ----

const pickList = (b: Record<string, unknown>) => (b.list ? ({ list: b.list as CustomerList, limit: Number(b.limit ?? 500) }) : undefined)
const pickEvents = (b: Record<string, unknown>) => (b.events ? ({ events: b.events as CustomerEvents, limit: Number(b.limit ?? 500) }) : undefined)
const pickDetail = (b: Record<string, unknown>) => (b.detail ? (b.detail as CustomerDetail) : undefined)

/** The Customers tab's list, and a customer's page in its place once one is opened. */
export function CustomersList({ scope, fetcher, refresh = null }: { scope: CustomerScope; fetcher?: typeof fetch; refresh?: unknown }) {
  const [dates, setDates] = useState({ from: "", to: "" })
  const [open, setOpen] = useState<CustomerRow | null>(null)
  const list = useCustomerData(`/api/customers?view=list&${scopeQuery(scope)}${params(dates)}`, pickList, fetcher, refresh)
  const who = open ? params(open.ref ? { customer_ref: open.ref } : { customer: open.id }) : null
  const detail = useCustomerData(who ? `/api/customers?view=detail&${scopeQuery(scope)}${who}` : null, pickDetail, fetcher, refresh)
  const events = useCustomerData(who ? `/api/customers?view=events&${scopeQuery(scope)}${who}` : null, pickEvents, fetcher, refresh)
  const onDates = useCallback((from: string, to: string) => setDates({ from, to }), [])
  if (open) {
    if (detail.kind !== "ready") return <NotLoaded state={detail} />
    return <CustomerDetailView detail={detail.data} events={events.kind === "ready" ? { kind: "ready", data: events.data.events } : events} onBack={() => setOpen(null)} />
  }
  if (list.kind !== "ready") return <NotLoaded state={list} />
  return <CustomersListView data={list.data.list} limit={list.data.limit} onOpen={setOpen} from={dates.from} to={dates.to} onDates={onDates} />
}

/** The Activity tab's customer events: every customer's trail, newest first. */
export function CustomerEvents({ scope, fetcher, refresh = null }: { scope: CustomerScope; fetcher?: typeof fetch; refresh?: unknown }) {
  const [dates, setDates] = useState({ from: "", to: "" })
  const events = useCustomerData(`/api/customers?view=events&${scopeQuery(scope)}${params(dates)}`, pickEvents, fetcher, refresh)
  const onDates = useCallback((from: string, to: string) => setDates({ from, to }), [])
  if (events.kind !== "ready") return <NotLoaded state={events} />
  return <CustomerEventsView data={events.data.events} limit={events.data.limit} from={dates.from} to={dates.to} onDates={onDates} />
}
