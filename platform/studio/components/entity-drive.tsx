"use client"

// A legal entity's drive, like a shared drive (core/src/entity-drive.ts): a breadcrumb, then one toolbar row (search
// across the whole drive, Filters by document type and expiry, Show deleted for those who change it, Upload and New
// folder), then one table in a box of the page's remaining height whose rows scroll inside it: the folder's subfolders
// first, then its documents (name, type, effective, expiry, size, version, uploaded by, when). A folder row opens the
// folder; a document row opens its details (every version, Open and Download). Each row's actions are one ⋯ menu:
// Open, Download, Change details, Rename, Move, Share with sponsors, Delete (soft, confirmed), Restore. Every change
// opens a sheet and shows Mynt's answer in its words. Open and Download go through the studio's route, which sends the
// browser to a link Mynt made for that one document and that stops working within minutes.
//
// The same browser, read-only, is a regulated firm's Documents tab in the platform admin (base = the admin route).
// A figure Mynt doesn't give says "Not measured", never 0. Server-renderable for the tests.
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Controller, useFormContext } from "react-hook-form"
import { z } from "zod"
import { ChevronRight, FileText, Folder, FolderPlus, Share2, Upload } from "lucide-react"

import { ACTIONS, AdminPeek, AdminSheet, AdminTable, Clip, Field, fieldClass, FILLS, HIDE, RowActions, TABLE_AREA, useAdminAction, type RowActionList } from "@/components/admin-kit"
import { FiltersPopover } from "@/components/filter-controls"
import { FormDrawer, FormField, SelectField, send, TextField } from "@/components/form-drawer"
import { TOOLBAR_ROW, TOOLBAR_SEARCH } from "@/components/list-layout"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import {
  EXPIRY_LABELS,
  EXPIRY_STATES,
  NOT_MEASURED,
  SCAN_LABELS,
  sizeOf,
  storageWords,
  type DocumentDetail,
  type DocumentType,
  type DriveFile,
  type DriveFolder,
  type DriveLimits,
  type DriveListing,
  type ExpiryState,
} from "@/lib/entities"
import { dateOf } from "@/lib/format-date"
import { cn } from "@/lib/utils"

export type DriveQuery = { folder: string | null; q: string; type: string[]; expiry: string[]; deleted: boolean }
export const TOP: DriveQuery = { folder: null, q: "", type: [], expiry: [], deleted: false }

/** The listing route's address for a query (one type and one expiry at a time: Mynt filters by one of each). */
export function listingUrl(base: string, q: DriveQuery): string {
  const p = new URLSearchParams()
  if (q.folder) p.set("folder", q.folder)
  if (q.q.trim()) p.set("q", q.q.trim())
  if (q.type.length === 1) p.set("type", q.type[0])
  if (q.expiry.length === 1) p.set("expiry", q.expiry[0])
  if (q.deleted) p.set("deleted", "1")
  const s = p.toString()
  return s ? `${base}?${s}` : base
}

type Loaded = { kind: "loading" } | { kind: "error"; message: string } | { kind: "unsupported"; message: string } | { kind: "ready"; listing: DriveListing; types: DocumentType[] }

/** Loads one folder (or a search) of the drive from `base`. */
export function useDrive(base: string, query: DriveQuery) {
  const [state, setState] = useState<Loaded>({ kind: "loading" })
  const [tick, setTick] = useState(0)
  const url = listingUrl(base, query)
  useEffect(() => {
    let live = true
    ;(async () => {
      const res = await fetch(url, { cache: "no-store" }).catch(() => null)
      if (res?.status === 401) return window.location.assign("/api/auth/login")
      const body = (await res?.json().catch(() => null)) as { supported?: boolean; message?: string; listing?: DriveListing; types?: DocumentType[] } | null
      if (!live) return
      if (body?.supported === false) return setState({ kind: "unsupported", message: body.message ?? "This comes with Mynt's next update." })
      if (!res?.ok || !body?.listing) return setState({ kind: "error", message: body?.message ?? "Couldn't reach Mynt. Please try again." })
      setState({ kind: "ready", listing: body.listing, types: body.types ?? [] })
    })()
    return () => {
      live = false
    }
  }, [url, tick])
  return { state, reload: useCallback(() => setTick((t) => t + 1), []) }
}

const expiryCell = (f: DriveFile) =>
  f.expiry ? (
    <span className={cn(f.expiryState === "expired" && "text-destructive", f.expiryState === "expiring" && "text-amber-600 dark:text-amber-400")} title={EXPIRY_LABELS[f.expiryState]}>
      {dateOf(f.expiry)}
    </span>
  ) : (
    <span className="text-muted-foreground">None</span>
  )

export type DriveSheetKind =
  | { kind: "upload" }
  | { kind: "folder" }
  | { kind: "rename"; item: { kind: "file" | "folder"; id: string; name: string } }
  | { kind: "move"; item: { kind: "file" | "folder"; id: string; name: string } }
  | { kind: "delete"; item: { kind: "file" | "folder"; id: string; name: string } }
  | { kind: "restore"; item: { kind: "file" | "folder"; id: string; name: string } }
  | { kind: "share"; folder: DriveFolder }
  | { kind: "details"; file: DriveFile }
  | null

/**
 * The drive browser. `base`: the listing route (GET, and POST for changes when writable; `${base}/upload` takes an
 * upload); `linkBase`: where `/<file id>/link` opens a document; `obligationsUrl`: the secretarial route, for a
 * document's linked obligation (writers only).
 */
export function DriveBrowser({
  base,
  linkBase,
  limits,
  writable,
  entityName,
  obligationsUrl,
  initial = TOP,
}: {
  base: string
  linkBase: string
  limits: DriveLimits | null
  writable: boolean
  entityName: string
  obligationsUrl?: string
  initial?: DriveQuery
}) {
  const [query, setQuery] = useState<DriveQuery>(initial)
  const [search, setSearch] = useState(initial.q)
  // The search box waits for a pause in typing before it asks Mynt.
  useEffect(() => {
    const t = setTimeout(() => setQuery((q) => (q.q === search ? q : { ...q, q: search })), 300)
    return () => clearTimeout(t)
  }, [search])
  const { state, reload } = useDrive(base, query)
  const [sheet, setSheet] = useState<DriveSheetKind>(null)
  const [peek, setPeek] = useState<DriveFile | null>(null)
  const open = (folder: string | null) => {
    setSearch("")
    setQuery({ ...query, folder, q: "", type: [], expiry: [] })
  }
  const types = state.kind === "ready" ? state.types : []
  const listing = state.kind === "ready" ? state.listing : null
  const canWrite = writable && Boolean(listing?.write)
  const searching = Boolean(listing?.search)
  const facets = [
    { id: "type", label: "Document type", options: types.map((t) => ({ value: t.id, label: t.label })), selected: query.type, onChange: (v: string[]) => setQuery({ ...query, type: v.slice(-1) }) },
    { id: "expiry", label: "Expiry", options: EXPIRY_STATES.map((e) => ({ value: e, label: EXPIRY_LABELS[e] })), selected: query.expiry, onChange: (v: string[]) => setQuery({ ...query, expiry: v.slice(-1) }) },
  ]
  const link = (f: DriveFile, view: boolean, version?: number) => `${linkBase}/${encodeURIComponent(f.id)}/link${view || version ? `?${[view ? "view=1" : "", version ? `version=${version}` : ""].filter(Boolean).join("&")}` : ""}`
  const noStore = limits ? storageWords(limits) : null

  const fileActions = (f: DriveFile): RowActionList =>
    f.deletedAt
      ? [canWrite && !f.purged && { label: "Restore", onSelect: () => setSheet({ kind: "restore", item: { kind: "file", id: f.id, name: f.name } }) }]
      : [
          { label: "View details", onSelect: () => setPeek(f) },
          { label: f.preview ? "Open in a new tab" : "Open", onSelect: () => window.open(link(f, true), "_blank", "noopener,noreferrer") },
          { label: "Download", onSelect: () => window.location.assign(link(f, false)) },
          canWrite && { label: "Change details", onSelect: () => setSheet({ kind: "details", file: f }) },
          canWrite && { label: "Rename", onSelect: () => setSheet({ kind: "rename", item: { kind: "file", id: f.id, name: f.name } }) },
          canWrite && { label: "Move", onSelect: () => setSheet({ kind: "move", item: { kind: "file", id: f.id, name: f.name } }) },
          canWrite && { label: "Delete", destructive: true, onSelect: () => setSheet({ kind: "delete", item: { kind: "file", id: f.id, name: f.name } }) },
        ]
  const folderActions = (d: DriveFolder): RowActionList =>
    d.deletedAt
      ? [canWrite && { label: "Restore", onSelect: () => setSheet({ kind: "restore", item: { kind: "folder", id: d.id, name: d.name } }) }]
      : [
          { label: "Open", onSelect: () => open(d.id) },
          canWrite && { label: "Rename", onSelect: () => setSheet({ kind: "rename", item: { kind: "folder", id: d.id, name: d.name } }) },
          canWrite && { label: "Move", onSelect: () => setSheet({ kind: "move", item: { kind: "folder", id: d.id, name: d.name } }) },
          canWrite && { label: d.sharedHere ? "Stop sharing with sponsors" : "Share with sponsors", onSelect: () => setSheet({ kind: "share", folder: d }) },
          canWrite && { label: "Delete", destructive: true, onSelect: () => setSheet({ kind: "delete", item: { kind: "folder", id: d.id, name: d.name } }) },
        ]

  const head = ["Name", "Type", "Effective", "Expiry", "Size", "Version", "Uploaded by", "When", ACTIONS] as const
  const cols = ["w-[28%]", "w-[16%]", HIDE.wide, null, HIDE.wider, HIDE.widest, HIDE.wider, HIDE.wide, null] as const
  const rows: React.ReactNode[][] = []
  const keys: string[] = []
  const onRows: (() => void)[] = []
  if (listing) {
    for (const d of listing.folders) {
      keys.push(`folder:${d.id}`)
      onRows.push(() => !d.deletedAt && open(d.id))
      rows.push([
        <span key="n" className="flex min-w-0 items-center gap-2" data-folder-row={d.id}>
          <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <Clip text={d.name} className={cn(d.deletedAt && "text-muted-foreground line-through")} />
          {d.shared && <Share2 className="size-3.5 shrink-0 text-muted-foreground" aria-label="Shared with sponsors" />}
        </span>,
        "Folder",
        "",
        "",
        d.files == null ? NOT_MEASURED : `${d.files} document${d.files === 1 ? "" : "s"}`,
        "",
        "",
        d.deletedAt ? `Deleted ${dateOf(d.deletedAt)}` : "",
        <RowActions key="a" name={d.name} actions={folderActions(d)} />,
      ])
    }
    for (const f of listing.files) {
      keys.push(`file:${f.id}`)
      onRows.push(() => (f.deletedAt ? undefined : setPeek(f)))
      rows.push([
        <span key="n" className="flex min-w-0 items-center gap-2" data-file-row={f.id}>
          <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0">
            <Clip text={f.name} className={cn(f.deletedAt && "text-muted-foreground line-through")} />
            {searching && f.path && <Clip text={f.path} className="text-xs font-normal text-muted-foreground" />}
          </span>
        </span>,
        f.typeLabel,
        f.effective ? (dateOf(f.effective) ?? f.effective) : "None",
        expiryCell(f),
        sizeOf(f.size),
        f.version == null ? NOT_MEASURED : `v${f.version}`,
        f.uploadedBy ?? "Not shown by Mynt",
        f.deletedAt ? `Deleted ${dateOf(f.deletedAt)}` : (dateOf(f.uploadedAt) ?? NOT_MEASURED),
        <RowActions key="a" name={f.name} actions={fileActions(f)} />,
      ])
    }
  }
  const empty = searching ? "No document matches the search." : listing?.folder || listing?.breadcrumb.length ? "This folder is empty." : listing?.sponsorOnly ? "Nothing is shared with sponsors yet." : "No folders yet."

  return (
    <div className={`@container/main ${FILLS} gap-3`} data-drive-browser>
      <nav aria-label="Folder" className="flex min-w-0 flex-wrap items-center gap-1 text-sm" data-breadcrumb>
        <button type="button" className={cn("rounded px-1 hover:underline", !query.folder && !searching && "font-medium")} onClick={() => open(null)} data-crumb="top">
          {entityName}
        </button>
        {(listing?.breadcrumb ?? []).map((b) => (
          <Fragment key={b.id}>
            <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
            <button type="button" className={cn("max-w-48 truncate rounded px-1 hover:underline", b.id === query.folder && "font-medium")} onClick={() => open(b.id)} data-crumb={b.id}>
              {b.name}
            </button>
          </Fragment>
        ))}
        {searching && <span className="text-muted-foreground">· search across the whole drive</span>}
      </nav>
      <div className={TOOLBAR_ROW} data-toolbar>
        <div className={TOOLBAR_SEARCH}>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search this entity's documents by name" aria-label="Search this entity's documents by name" />
        </div>
        <FiltersPopover facets={facets} onClear={() => setQuery({ ...query, type: [], expiry: [] })} />
        {canWrite && (
          <Button variant={query.deleted ? "secondary" : "outline"} onClick={() => setQuery({ ...query, deleted: !query.deleted })} aria-pressed={query.deleted} data-show-deleted>
            {query.deleted ? "Hide deleted" : "Show deleted"}
          </Button>
        )}
        {canWrite && (
          <Button variant="outline" onClick={() => setSheet({ kind: "folder" })} disabled={searching} data-new-folder>
            <FolderPlus />
            New folder
          </Button>
        )}
        {canWrite && (
          <Button onClick={() => setSheet({ kind: "upload" })} disabled={!limits?.configured || !query.folder || searching} title={!limits?.configured ? (noStore ?? undefined) : !query.folder ? "Open a folder to upload into it" : undefined} data-upload>
            <Upload />
            Upload
          </Button>
        )}
      </div>
      {(noStore && canWrite) || limits?.scan === "not_scanned" ? (
        <p className="text-xs text-muted-foreground" data-drive-note>
          {[canWrite ? noStore : null, limits?.scan === "not_scanned" ? "Not scanned: this Mynt has no malware scanner, so documents are recorded as not scanned." : null].filter(Boolean).join(" ")}
        </p>
      ) : null}
      <div className={TABLE_AREA} data-table-view data-table-scroll>
        {state.kind === "loading" ? (
          <Skeleton className="m-3 h-40" data-loading />
        ) : state.kind !== "ready" ? (
          <AdminTable head={head} rows={[]} empty="" unavailable={state.message} cols={cols} />
        ) : (
          <AdminTable head={head} rows={rows} rowKeys={keys} onRow={(i) => onRows[i]()} empty={empty} cols={cols} />
        )}
      </div>
      <DocumentPeek file={peek} base={base} link={link} onClose={() => setPeek(null)} actions={peek ? fileActions(peek).filter((a) => a && a.label !== "View details") : []} />
      {sheet && (
        <DriveSheet
          sheet={sheet}
          base={base}
          folder={query.folder}
          types={types}
          limits={limits}
          obligationsUrl={obligationsUrl}
          onClose={() => setSheet(null)}
          onDone={() => reload()}
        />
      )}
    </div>
  )
}

// A document's details: its facts, every version with Open and Download, and its actions again as buttons.
function DocumentPeek({ file, base, link, onClose, actions }: { file: DriveFile | null; base: string; link: (f: DriveFile, view: boolean, version?: number) => string; onClose: () => void; actions: RowActionList }) {
  const [detail, setDetail] = useState<DocumentDetail | null>(null)
  useEffect(() => {
    setDetail(null)
    if (!file) return
    let live = true
    ;(async () => {
      const res = await fetch(`${base}/${encodeURIComponent(file.id)}`, { cache: "no-store" }).catch(() => null)
      const body = (await res?.json().catch(() => null)) as { detail?: unknown } | null
      if (live && res?.ok && body?.detail && typeof body.detail === "object") setDetail(body.detail as DocumentDetail)
    })()
    return () => {
      live = false
    }
  }, [file, base])
  if (!file) return null
  return (
    <AdminPeek
      open
      id="document"
      title={file.name}
      status={`${file.typeLabel} · v${file.version ?? "?"} · ${EXPIRY_LABELS[file.expiryState as ExpiryState]}`}
      facts={[
        ["Type", file.typeLabel],
        ["Effective", file.effective ? dateOf(file.effective) : "None"],
        ["Expiry", file.expiry ? dateOf(file.expiry) : "None"],
        ["Size", sizeOf(file.size)],
        ["Uploaded by", file.uploadedBy ?? "Not shown by Mynt"],
        ["Uploaded", dateOf(file.uploadedAt) ?? NOT_MEASURED],
        ["Malware scan", file.scan ? (SCAN_LABELS[file.scan] ?? file.scan) : NOT_MEASURED],
        ["Evidence for", file.obligation?.title ?? "No obligation"],
        file.path ? ["Folder", file.path] : false,
      ]}
      actions={actions}
      onClose={onClose}
    >
      <section className="flex flex-col gap-2" data-versions>
        <h3 className="text-xs font-medium text-muted-foreground">Versions</h3>
        {detail?.versions.length ? (
          <ul className="flex flex-col gap-2 text-sm">
            {detail.versions.map((v) => (
              <li key={v.version} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2 py-1.5" data-version={v.version}>
                <span>
                  v{v.version} · {sizeOf(v.size)} · {dateOf(v.uploadedAt) ?? NOT_MEASURED}
                  {v.uploadedBy ? ` · ${v.uploadedBy}` : ""} · {v.scan ? (SCAN_LABELS[v.scan] ?? v.scan) : NOT_MEASURED}
                </span>
                {v.purged ? (
                  <span className="text-muted-foreground">Purged</span>
                ) : (
                  <span className="flex gap-2">
                    <a className="underline" href={link(file, true, v.version)} target="_blank" rel="noopener noreferrer">
                      Open
                    </a>
                    <a className="underline" href={link(file, false, v.version)}>
                      Download
                    </a>
                  </span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{detail ? "No versions." : "Loading versions…"}</p>
        )}
      </section>
    </AdminPeek>
  )
}

// Every folder of the drive, for Move's list: walked from the top a level at a time (at most 200).
async function allFolders(base: string): Promise<{ id: string; path: string }[]> {
  const out: { id: string; path: string }[] = []
  const queue: { id: string | null; path: string }[] = [{ id: null, path: "" }]
  while (queue.length && out.length < 200) {
    const next = queue.shift()!
    const res = await fetch(listingUrl(base, { ...TOP, folder: next.id }), { cache: "no-store" }).catch(() => null)
    const body = (await res?.json().catch(() => null)) as { listing?: DriveListing } | null
    for (const f of body?.listing?.folders ?? []) {
      const path = next.path ? `${next.path} / ${f.name}` : f.name
      out.push({ id: f.id, path })
      queue.push({ id: f.id, path })
    }
  }
  return out
}


/** The drive's sheets: Upload (drag and drop, or Choose file), New folder, Rename, Move, Delete, Restore, Share with
 * sponsors and Change details. Each posts one change and shows Mynt's answer. */
export function DriveSheet({
  sheet,
  base,
  folder,
  types,
  limits,
  obligationsUrl,
  onClose,
  onDone,
  fetcher,
}: {
  sheet: Exclude<DriveSheetKind, null>
  base: string
  folder: string | null
  types: DocumentType[]
  limits: DriveLimits | null
  obligationsUrl?: string
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  const act = useAdminAction(fetcher)
  const [name, setName] = useState(sheet.kind === "rename" ? sheet.item.name : "")
  const [reason, setReason] = useState("")
  const [target, setTarget] = useState<string>("")
  const [targets, setTargets] = useState<{ id: string; path: string }[] | null>(null)
  const [docType, setDocType] = useState(sheet.kind === "details" ? sheet.file.type : types.some((t) => t.id === "other") || !types.length ? "other" : types[0].id)
  const [effective, setEffective] = useState(sheet.kind === "details" ? (sheet.file.effective ?? "") : "")
  const [expiry, setExpiry] = useState(sheet.kind === "details" ? (sheet.file.expiry ?? "") : "")
  const [obligation, setObligation] = useState(sheet.kind === "details" ? (sheet.file.obligation?.id ?? "") : "")
  const [obligations, setObligations] = useState<{ id: string; title: string }[]>([])
  const done = async (body: unknown) => {
    const r = await act.run(base, body)
    if (r && (r as { ok?: unknown }).ok) onDone()
  }
  useEffect(() => {
    if (sheet.kind === "move") void allFolders(base).then((all) => setTargets(sheet.item.kind === "folder" ? all.filter((f) => f.id !== sheet.item.id && !f.path.split(" / ").includes(sheet.item.name)) : all))
    if (sheet.kind === "details" && obligationsUrl)
      void fetch(obligationsUrl, { cache: "no-store" })
        .then((r) => r.json())
        .then((b: { calendar?: { obligations?: { id: string; title: string }[] } }) => setObligations(b.calendar?.obligations ?? []))
        .catch(() => undefined)
  }, [sheet, base, obligationsUrl])

  const footer = (label: string, disabled: boolean, onClick: () => void, destructive = false) => (
    <div className="flex gap-2 pt-2">
      <Button variant={destructive ? "destructive" : "default"} disabled={disabled || act.busy} onClick={onClick} data-sheet-submit>
        {label}
      </Button>
      <Button variant="outline" onClick={onClose}>
        Close
      </Button>
    </div>
  )
  const typeSelect = (
    <Field label="Document type">
      <select className={fieldClass} value={docType} onChange={(e) => setDocType(e.target.value)} data-field="document_type">
        {types.map((t) => (
          <option key={t.id} value={t.id}>
            {t.label}
          </option>
        ))}
      </select>
    </Field>
  )
  const dates = (
    <div className="grid grid-cols-2 gap-3">
      <Field label="Effective date">
        <input type="date" className={fieldClass} value={effective} onChange={(e) => setEffective(e.target.value)} data-field="effective_date" />
      </Field>
      <Field label="Expiry date" hint="Leave empty if it doesn't expire">
        <input type="date" className={fieldClass} value={expiry} min={effective || undefined} onChange={(e) => setExpiry(e.target.value)} data-field="expiry_date" />
      </Field>
    </div>
  )
  const obligationSelect = obligationsUrl ? (
    <Field label="Evidence for a secretarial obligation" hint="Optional: the obligation on the entity's calendar this document evidences">
      <select className={fieldClass} value={obligation} onChange={(e) => setObligation(e.target.value)} data-field="obligation_id">
        <option value="">None</option>
        {obligations.map((o) => (
          <option key={o.id} value={o.id}>
            {o.title}
          </option>
        ))}
      </select>
    </Field>
  ) : null

  switch (sheet.kind) {
    case "upload":
      return <UploadDrawer base={base} folder={folder} types={types} limits={limits} obligationsUrl={obligationsUrl} onClose={onClose} onDone={onDone} fetcher={fetcher} />
    case "folder":
      return <NewFolderDrawer base={base} folder={folder} onClose={onClose} onDone={onDone} fetcher={fetcher} />
    case "rename":
      return (
        <AdminSheet open id="rename" title={`Rename ${sheet.item.kind === "file" ? "document" : "folder"}`} description={sheet.item.kind === "file" ? "A document keeps its file type: keep its extension." : "A name not already used in the same folder."} onClose={onClose} error={act.error} result={act.result}>
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} aria-label="New name" />
          </Field>
          {footer("Rename", !name.trim() || name.trim() === sheet.item.name || /[\\/]/.test(name), () => void done({ action: "rename", kind: sheet.item.kind, id: sheet.item.id, name: name.trim() }))}
        </AdminSheet>
      )
    case "move":
      return (
        <AdminSheet open id="move" title={`Move ${sheet.item.name}`} description="Within this entity's drive only." onClose={onClose} error={act.error} result={act.result}>
          <Field label="Move to">
            <select className={fieldClass} value={target} onChange={(e) => setTarget(e.target.value)} disabled={!targets} data-field="to_folder_id">
              <option value="">{sheet.item.kind === "folder" ? "The top of the drive" : targets ? "Choose a folder" : "Loading folders…"}</option>
              {(targets ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.path}
                </option>
              ))}
            </select>
          </Field>
          {footer("Move", sheet.item.kind === "file" && !target, () => void done({ action: "move", kind: sheet.item.kind, id: sheet.item.id, ...(target ? { to_folder_id: target } : {}) }))}
        </AdminSheet>
      )
    case "delete":
      return (
        <AdminSheet
          open
          id="delete"
          title={`Delete ${sheet.item.name}?`}
          description={`${sheet.item.kind === "folder" ? "The folder and everything in it are" : "The document and every version are"} kept, with who deleted it and why, and can be restored. Only a Mynt admin deletes a document for good.`}
          onClose={onClose}
          error={act.error}
          result={act.result}
        >
          <Field label="Why (optional)">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} aria-label="Why it's deleted" />
          </Field>
          {footer(`Yes, delete ${sheet.item.kind === "folder" ? "folder" : "document"}`, Boolean(act.result), () => void done({ action: "delete", kind: sheet.item.kind, id: sheet.item.id, confirm: true, ...(reason.trim() ? { reason: reason.trim() } : {}) }), true)}
        </AdminSheet>
      )
    case "restore":
      return (
        <AdminSheet open id="restore" title={`Restore ${sheet.item.name}?`} description={sheet.item.kind === "folder" ? "The folder comes back with what was deleted with it." : "It comes back into its folder."} onClose={onClose} error={act.error} result={act.result}>
          {footer("Restore", Boolean(act.result), () => void done({ action: "restore", kind: sheet.item.kind, id: sheet.item.id }))}
        </AdminSheet>
      )
    case "share":
      return (
        <AdminSheet
          open
          id="share"
          title={sheet.folder.sharedHere ? `Stop sharing ${sheet.folder.name}?` : `Share ${sheet.folder.name} with sponsors?`}
          description={
            sheet.folder.sharedHere
              ? "The licence providers sponsoring this entity's products stop reading this folder."
              : "The licence providers sponsoring this entity's products (approved sponsorships) will read this folder and everything in it, and nothing else in the drive. It's recorded in the audit trail."
          }
          onClose={onClose}
          error={act.error}
          result={act.result}
        >
          {footer(sheet.folder.sharedHere ? "Stop sharing" : "Share with sponsors", Boolean(act.result), () => void done({ action: "share", folder_id: sheet.folder.id, shared: !sheet.folder.sharedHere }))}
        </AdminSheet>
      )
    case "details":
      return (
        <AdminSheet open id="details" title={`Details of ${sheet.file.name}`} description="What it is, when it takes effect and expires, and the obligation it evidences." onClose={onClose} error={act.error} result={act.result}>
          {typeSelect}
          {dates}
          {obligationSelect}
          {footer(
            "Save details",
            Boolean(effective && expiry && expiry < effective),
            () =>
              void done({
                action: "details",
                file_id: sheet.file.id,
                document_type: docType,
                effective_date: effective || null,
                expiry_date: expiry || null,
                ...(obligationsUrl ? { obligation_id: obligation || null } : {}),
              }),
          )}
        </AdminSheet>
      )
  }
}

const folderSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name the folder.")
    .max(120, "120 characters at most.")
    .refine((n) => !/[\\/]/.test(n), "A folder's name has no slashes."),
})

/** New folder: one field; Enter adds it. */
export function NewFolderDrawer({ base, folder, onClose, onDone, fetcher }: { base: string; folder: string | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  return (
    <FormDrawer
      id="new-folder"
      title="New folder"
      description={folder ? "Inside the folder you're in." : "At the top of the drive."}
      thing="Folder"
      schema={folderSchema}
      defaultValues={{ name: "" }}
      onSubmit={async (v) => {
        const out = await send(base, { action: "create_folder", name: v.name, ...(folder ? { parent_id: folder } : {}) }, { fetcher, okWhen: (d) => Boolean(d.ok) })
        return out.ok && out.key ? { ...out, key: `folder:${out.key}` } : out
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      <TextField name="name" label="Folder name" maxLength={120} />
    </FormDrawer>
  )
}

/** Upload: a file (dropped, or chosen), its type and dates, and the obligation it evidences. Checked against this
 * Mynt's size and file-type limits when it's submitted, never by a disabled button. */
export function UploadDrawer({ base, folder, types, limits, obligationsUrl, onClose, onDone, fetcher }: { base: string; folder: string | null; types: DocumentType[]; limits: DriveLimits | null; obligationsUrl?: string; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const [obligations, setObligations] = useState<{ id: string; title: string }[]>([])
  useEffect(() => {
    if (!obligationsUrl) return
    void fetch(obligationsUrl, { cache: "no-store" })
      .then((r) => r.json())
      .then((b: { calendar?: { obligations?: { id: string; title: string }[] } }) => setObligations(b.calendar?.obligations ?? []))
      .catch(() => undefined)
  }, [obligationsUrl])
  const maxBytes = limits?.maxBytes ?? null
  const maxMb = maxBytes ? maxBytes / 1048576 : null
  const allowedKey = (limits?.fileTypes ?? []).join(",")
  const schema = useMemo(() => {
    const allowed = allowedKey ? allowedKey.split(",") : []
    return z
      .object({
        file: z.custom<File | null>().refine((f) => typeof File !== "undefined" && f instanceof File, "Choose a file to upload."),
        documentType: z.string().min(1, "Choose the document's type."),
        effective: z.string(),
        expiry: z.string(),
        obligation: z.string(),
      })
      .superRefine((v, ctx) => {
        const f = v.file
        if (f && maxBytes && f.size > maxBytes) ctx.addIssue({ code: "custom", path: ["file"], message: `That file is over the ${maxBytes / 1048576} MB limit.` })
        const ext = f?.name.split(".").pop()?.toLowerCase() ?? ""
        if (f && allowed.length && !allowed.includes(ext)) ctx.addIssue({ code: "custom", path: ["file"], message: `This Mynt takes ${allowed.map((t) => `.${t}`).join(", ")} files.` })
        if (v.effective && v.expiry && v.expiry < v.effective) ctx.addIssue({ code: "custom", path: ["expiry"], message: "The expiry date is after the effective date." })
      })
  }, [maxBytes, allowedKey])
  const allowed = allowedKey ? allowedKey.split(",") : []
  return (
    <FormDrawer
      id="upload"
      title="Upload"
      description={`Into this folder. A file named like one already here becomes its next version; the old versions are kept.${maxMb ? ` Up to ${maxMb} MB` : ""}${allowed.length ? `; ${allowed.map((t) => `.${t}`).join(", ")}.` : "."}`}
      thing="Document"
      done="uploaded"
      schema={schema}
      defaultValues={{ file: null, documentType: types.some((t) => t.id === "other") || !types.length ? "other" : types[0].id, effective: "", expiry: "", obligation: "" }}
      fields={{ document_type: "documentType", effective_date: "effective", expiry_date: "expiry", obligation_id: "obligation" }}
      onSubmit={async (v) => {
        if (!folder) return { ok: false, message: "Open a folder to upload into it." }
        const form = new FormData()
        form.set("file", v.file as File)
        form.set("folder_id", folder)
        form.set("document_type", v.documentType)
        if (v.effective) form.set("effective_date", v.effective)
        if (v.expiry) form.set("expiry_date", v.expiry)
        if (v.obligation) form.set("obligation_id", v.obligation)
        const res = await (fetcher ?? fetch)(`${base}/upload`, { method: "POST", body: form }).catch(() => null)
        const body = (await res?.json().catch(() => null)) as { message?: string; field?: string; document?: { id?: string } | null } | null
        if (!res?.ok) return { ok: false, message: body?.message ?? "Couldn't upload. Please try again.", field: body?.field ?? null }
        return { ok: true, message: body?.message ?? "Uploaded.", key: body?.document?.id ? `file:${body.document.id}` : null }
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      <FileField name="file" label="File" accept={allowed.map((t) => `.${t}`).join(",")} />
      <SelectField name="documentType" label="Document type" options={types.map((t) => ({ value: t.id, label: t.label }))} />
      <TextField name="effective" label="Effective date" optional type="date" />
      <TextField name="expiry" label="Expiry date" optional type="date" description="Leave empty if it doesn't expire" />
      {obligationsUrl && <SelectField name="obligation" label="Evidence for a secretarial obligation" optional none="None" description="The obligation on the entity's calendar this document evidences" options={obligations.map((o) => ({ value: o.id, label: o.title }))} />}
      {limits?.scanWords && <p className="text-xs text-muted-foreground">{limits.scanWords}</p>}
    </FormDrawer>
  )
}

/** A file, dropped on the zone or chosen: a form field (its value is the File). */
function FileField({ name, label, accept }: { name: string; label: string; accept?: string }) {
  const { control } = useFormContext()
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  return (
    <FormField name={name} label={label}>
      {({ id, invalid, describedBy }) => (
        <Controller
          control={control}
          name={name}
          render={({ field }) => {
            const file = field.value as File | null
            const pick = (f: File | null | undefined) => {
              if (!f) return
              field.onChange(f)
              field.onBlur()
            }
            return (
              <div
                className={cn("flex flex-col items-center gap-2 rounded-lg border-2 border-dashed p-6 text-center text-sm", over && "border-primary bg-muted", invalid && "border-destructive")}
                onDragOver={(e) => {
                  e.preventDefault()
                  setOver(true)
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setOver(false)
                  pick(e.dataTransfer.files?.[0])
                }}
                data-drop-zone
              >
                <Upload className="size-5 text-muted-foreground" aria-hidden />
                <span data-chosen-file>{file ? `${file.name} · ${sizeOf(file.size)}` : "Drag a file here, or choose one"}</span>
                <Button id={id} ref={field.ref} type="button" variant="outline" size="sm" onClick={() => input.current?.click()} aria-invalid={invalid || undefined} aria-describedby={describedBy} data-choose-file>
                  Choose file
                </Button>
                <input ref={input} type="file" className="sr-only" tabIndex={-1} accept={accept} onChange={(e) => pick(e.target.files?.[0])} aria-label="File to upload" data-field={name} />
              </div>
            )
          }}
        />
      )}
    </FormField>
  )
}
