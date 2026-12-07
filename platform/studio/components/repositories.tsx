"use client"

// The developer's connected GitHub repositories: up to five in the header's GitHub menu (with
// Connect repository; components/github-control.tsx), all of them on the Settings page's Repositories tab, each with its approval (approved, waiting for
// an admin and why, or rejected), and Connect repository, which calls connect_repository with an
// owner/name and shows what Mynt answered. The tab has one toolbar row (search, Status, Export
// CSV, Connect repository) over a paged table. Server-renderable for the tests.
import { useCallback, useEffect, useMemo, useState } from "react"
import { Download, ExternalLink, GitBranchPlus } from "lucide-react"
import { z } from "zod"

import { EmptyState } from "@/components/admin-kit"
import { FiltersPopover } from "@/components/filter-controls"
import { FormDrawer, TextField } from "@/components/form-drawer"
import { downloadCsv } from "@/components/licences-view"
import { ListLayout, matches, usePaged } from "@/components/list-layout"
import { dateOf } from "@/lib/format-date"
import { StatusDot } from "@/components/promotion-view"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { toCsv } from "@/lib/compliance"
import { APPROVAL_LABELS, APPROVAL_TONE, connectResultText, REPOSITORY, type ConnectResult, type Repo, type RepoApproval } from "@/lib/repositories"

const STATUS_OPTIONS = (["approved", "pending", "rejected"] as RepoApproval[]).map((a) => ({ value: a, label: APPROVAL_LABELS[a] }))

export type ReposState = { kind: "loading" } | { kind: "unsupported" } | { kind: "error"; message: string } | { kind: "ready"; repos: Repo[]; connect: boolean }


/** Loads the developer's repositories (/api/repositories); `reload` after connecting one. */
export function useRepositories(): { state: ReposState; reload: () => void } {
  const [state, setState] = useState<ReposState>({ kind: "loading" })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    void (async () => {
      const res = await fetch("/api/repositories", { cache: "no-store" }).catch(() => null)
      const body = (await res?.json().catch(() => null)) as { supported?: boolean; connect?: boolean; repositories?: Repo[]; message?: string } | null
      if (!live) return
      if (!res?.ok || !body) setState({ kind: "error", message: body?.message ?? "Couldn't load your repositories." })
      else if (body.supported === false) setState({ kind: "unsupported" })
      else setState({ kind: "ready", repos: body.repositories ?? [], connect: body.connect === true })
    })()
    return () => {
      live = false
    }
  }, [tick])
  return { state, reload: useCallback(() => setTick((t) => t + 1), []) }
}

export function RepoStatus({ repo }: { repo: Repo }) {
  return <StatusDot tone={APPROVAL_TONE[repo.approval]} label={APPROVAL_LABELS[repo.approval]} />
}

/** What Mynt answered: approved now, sent to an admin (with why and the GitHub link), or install the app first. */
export function ConnectResultView({ result }: { result: ConnectResult }) {
  const link = result.kind === "install" ? result.installUrl : result.kind === "pending" || result.kind === "rejected" ? result.manageUrl : null
  return (
    <div role="status" className="flex flex-col gap-2 text-sm" data-connect-result={result.kind}>
      <p className="font-medium">{connectResultText(result)}</p>
      {link && (
        <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
          {result.kind === "install" ? "Install the GitHub App" : "Link your GitHub account"}
          <ExternalLink className="size-3.5" />
        </a>
      )}
      {result.kind === "pending" && result.manageUrl && (
        <p className="text-muted-foreground">Once your GitHub account is linked and can push to it, connect it again to be approved at once.</p>
      )}
    </div>
  )
}

const repoSchema = z.object({
  repository: z
    .string()
    .trim()
    .min(1, "Enter the repository as owner/name.")
    .refine((r) => REPOSITORY.test(r), "Enter it as owner/name, like octo-org/savings-app."),
})

/** The link that goes with what Mynt answered: install the GitHub App, or link your GitHub account. */
const resultLink = (result: ConnectResult) => {
  const href = result.kind === "install" ? result.installUrl : result.kind === "pending" || result.kind === "rejected" ? result.manageUrl : null
  return href ? { label: result.kind === "install" ? "Install the GitHub App" : "Link your GitHub account", href } : null
}

/**
 * Connect repository: a labelled button and the shared drawer it opens (components/form-drawer.tsx). Given `open` and
 * `onOpenChange` (the header's GitHub menu), the drawer is opened from outside and `trigger={false}` drops the button.
 * Approved at once: the drawer closes and the list shows it. Waiting for an admin, rejected, or the GitHub App not
 * installed: the drawer stays open with what Mynt said and the link that helps.
 */
export function ConnectRepository({
  enabled,
  onConnected,
  open: openProp,
  onOpenChange,
  trigger = true,
}: {
  enabled: boolean
  onConnected?: () => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  trigger?: boolean
}) {
  const [openState, setOpenState] = useState(false)
  const open = openProp ?? openState
  const setOpen = (o: boolean) => (onOpenChange ? onOpenChange(o) : setOpenState(o))
  return (
    <>
      {trigger && (
        <Button disabled={!enabled} onClick={() => setOpen(true)} data-connect-repository>
          <GitBranchPlus />
          Connect repository
        </Button>
      )}
      {open && (
        <FormDrawer
          id="connect-repository"
          title="Connect repository"
          thing="Repository"
          done="connected"
          schema={repoSchema}
          defaultValues={{ repository: "" }}
          onSubmit={async (v) => {
            const res = await fetch("/api/repositories", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repository: v.repository }) }).catch(() => null)
            const body = (await res?.json().catch(() => null)) as { result?: ConnectResult; message?: string; field?: string } | null
            if (!res?.ok || !body?.result) return { ok: false, message: body?.message ?? "Couldn't connect it. Please try again.", field: body?.field ?? null }
            const result = body.result
            const said = connectResultText(result)
            if (result.kind === "approved") return { ok: true, message: said }
            return { ok: true, message: said, visible: false, view: resultLink(result) }
          }}
          onAdded={() => onConnected?.()}
          onClose={() => setOpen(false)}
        >
          <TextField name="repository" label="Repository" description="As owner/name, like octo-org/savings-app" maxLength={200} autoComplete="off" />
        </FormDrawer>
      )}
    </>
  )
}

export function RepositoriesTab({ state, onConnected }: { state: ReposState; onConnected?: () => void }) {
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<string[]>([])
  const repos = useMemo(() => (state.kind === "ready" ? state.repos : []), [state])
  const rows = useMemo(() => repos.filter((r) => (!status.length || status.includes(r.approval)) && matches(query, r.repository, APPROVAL_LABELS[r.approval], r.note)), [repos, query, status])
  const { page, pages, shown, setPage } = usePaged(rows)
  if (state.kind === "loading")
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3" data-tab-panel="repositories" data-loading>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  if (state.kind === "error")
    return (
      <p role="alert" className="text-sm text-destructive">
        {state.message}
      </p>
    )
  if (state.kind === "unsupported")
    return (
      <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground" data-tab-panel="repositories" data-empty="not-available">
        Connected repositories aren&apos;t available yet. They come with Mynt&apos;s next update.
      </p>
    )
  const exportCsv = () =>
    downloadCsv("repositories.csv", toCsv(["Repository", "Status", "Note", "Connected"], rows.map((r) => [r.repository, APPROVAL_LABELS[r.approval], r.note, r.connectedAt?.slice(0, 10) ?? null])))
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-tab-panel="repositories">
      <ListLayout
        search={query}
        onSearch={setQuery}
        searchLabel="Search repositories by name or status"
        actions={
          <>
            <FiltersPopover facets={[{ id: "status", label: "Status", options: STATUS_OPTIONS, selected: status, onChange: setStatus }]} onClear={() => setStatus([])} />
            <Button variant="outline" onClick={exportCsv} disabled={!rows.length}>
              <Download />
              Export CSV
            </Button>
          </>
        }
        cta={<ConnectRepository enabled={state.connect} onConnected={onConnected} />}
        page={page}
        pages={pages}
        total={rows.length}
        onPage={setPage}
      >
        <Table>
          <TableHeader className="sticky top-0 bg-card">
            <TableRow>
              <TableHead>Repository</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Note</TableHead>
              <TableHead>Connected</TableHead>
              <TableHead className="text-right">Links</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length ? (
              shown.map((r) => (
                <TableRow key={r.repository} data-repo-row={r.repository}>
                  <TableCell className="font-mono text-xs">{r.repository}</TableCell>
                  <TableCell>
                    <RepoStatus repo={r} />
                  </TableCell>
                  <TableCell className="max-w-80 text-muted-foreground">{r.note ?? (r.approval === "pending" ? "An admin hasn't decided yet" : "No note")}</TableCell>
                  <TableCell className="text-muted-foreground">{dateOf(r.connectedAt) ?? "Not recorded"}</TableCell>
                  <TableCell className="text-right">
                    <Button asChild size="sm" variant="outline">
                      <a href={`https://github.com/${r.repository}`} target="_blank" rel="noopener noreferrer">
                        Open on GitHub
                      </a>
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={5} className="py-10 text-center whitespace-normal text-muted-foreground" data-empty-row>
                  {repos.length ? (
                    "No results found"
                  ) : state.connect ? (
                    <EmptyState title="Connect your first repository" body="Your apps' builds push to the GitHub repositories you connect here, once Mynt or an admin approves each one." action={<ConnectRepository enabled onConnected={onConnected} />} />
                  ) : (
                    "No repositories connected yet."
                  )}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </ListLayout>
    </div>
  )
}
