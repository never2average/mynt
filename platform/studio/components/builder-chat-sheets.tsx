"use client"

// The builder chat's conversation and help commands, each a sheet: /help lists every command with its argument and
// what it does; /stop lists what is running with a labelled Stop for what the studio may stop (the agent's reply, a
// workflow run and the build or review it has under way); /resume lists the app's earlier conversations to open one.
// The studio never stops a build by itself (no stop_build here): a build ends at its cap, or a run's Stop ends its own.
import { useState } from "react"
import { useAui, useAuiState } from "@assistant-ui/react"
import { CircleStop } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { FINISHED, type BuildState } from "@/lib/chat"
import type { ProjectConversation } from "@/lib/project-conversations-context"
import { groupCommands, type SlashCommand } from "@/lib/slash-commands"
import { OPEN_STATUSES, shortId, WORKFLOW_RUN_EVENT, type WorkflowRun } from "@/lib/workflows"

export function HelpSheet({ open, onClose, commands }: { open: boolean; onClose: () => void; commands: readonly SlashCommand[] }) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-help-sheet>
        <SheetHeader>
          <SheetTitle>Commands</SheetTitle>
          <SheetDescription>Type / in the chat to use one. A workflow asks before it starts, with its limits; Mynt judges when it&apos;s done.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-4">
          {groupCommands(commands).map((g) => (
            <section key={g.group ?? "other"} data-help-group={g.group ?? ""}>
              {g.group && <h3 className="mb-1 text-xs font-medium text-muted-foreground">{g.group}</h3>}
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                {g.commands.map((c) => (
                  <div key={c.name} className="contents" data-help-command={c.name}>
                    <dt className="font-mono whitespace-nowrap">
                      /{c.name}
                      {c.argHint ? <span className="text-muted-foreground"> {c.argHint}</span> : null}
                    </dt>
                    <dd className="text-muted-foreground">{c.description}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  )
}

export function StopSheet({ open, onClose, projectId, build, run }: { open: boolean; onClose: () => void; projectId: string; build: BuildState | null; run: WorkflowRun | null }) {
  const aui = useAui()
  const replying = useAuiState(({ thread }) => thread.isRunning)
  const [busy, setBusy] = useState<string | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const buildRunning = !!build && !FINISHED.has(build.status)
  const runOpen = !!run && OPEN_STATUSES.includes(run.status)
  const stopRun = async () => {
    setBusy("run")
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(projectId)}/workflows`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop", id: run!.id }) })
      const data = (await res.json().catch(() => null)) as { message?: string } | null
      setSaid(data?.message ?? (res.ok ? "Stopped." : "Mynt didn't stop it."))
      window.dispatchEvent(new CustomEvent(WORKFLOW_RUN_EVENT, { detail: { appId: projectId } }))
    } catch {
      setSaid("Couldn't reach the studio. Check your connection.")
    } finally {
      setBusy(null)
    }
  }
  return (
    <Sheet open={open} onOpenChange={(o) => !o && (setSaid(null), onClose())}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-stop-sheet>
        <SheetHeader>
          <SheetTitle>Stop</SheetTitle>
          <SheetDescription>What is running for this app now. Stopping keeps what was done and spent so far.</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-col gap-2 px-4 pb-4 text-sm">
          {replying && (
            <li className="flex items-center gap-2 rounded-lg border p-2" data-stop-item="reply">
              <span className="flex-1">The reply being written</span>
              <Button size="sm" variant="outline" onClick={() => aui.thread().cancelRun()}>
                <CircleStop />
                Stop reply
              </Button>
            </li>
          )}
          {buildRunning && (
            <li className="flex items-center gap-2 rounded-lg border p-2" data-stop-item="build">
              <span className="flex-1">
                Build {shortId(build!.buildId)} ({build!.status})
                <span className="block text-xs text-muted-foreground">
                  {runOpen ? "Stopping the run below stops this build with it." : "Mynt Studio doesn't stop builds: it ends by itself, at the latest at its cap."}
                </span>
              </span>
            </li>
          )}
          {runOpen && (
            <li className="flex items-center gap-2 rounded-lg border p-2" data-stop-item="run">
              <span className="flex-1">
                <span className="font-mono">/{run!.kind}</span> ({run!.statusWords.toLowerCase()})
              </span>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void stopRun()}>
                <CircleStop />
                {busy === "run" ? "Stopping…" : "Stop run"}
              </Button>
            </li>
          )}
          {!replying && !buildRunning && !runOpen && <li className="text-muted-foreground" data-stop-nothing>Nothing is running for this app.</li>}
          {said && (
            <li role="status" className="text-sm font-medium">
              {said}
            </li>
          )}
        </ul>
      </SheetContent>
    </Sheet>
  )
}

export function ResumeSheet({ open, onClose, conversations, current, onOpen }: { open: boolean; onClose: () => void; conversations: ProjectConversation[]; current: string | null; onOpen: (id: string) => void }) {
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-resume-sheet>
        <SheetHeader>
          <SheetTitle>Earlier conversations</SheetTitle>
          <SheetDescription>Each build of this app is a conversation with the coding agent. Open one to pick it up.</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-col gap-2 px-4 pb-4 text-sm">
          {conversations.map((c) => (
            <li key={c.id} className="flex items-center gap-2 rounded-lg border p-2" data-resume-conversation={c.id}>
              <span className="min-w-0 flex-1">
                <span className="block truncate" title={c.title}>
                  {c.title || `Build ${shortId(c.id)}`}
                </span>
                <span className="text-xs text-muted-foreground">
                  {c.status} · {c.updatedAt.slice(0, 10)}
                </span>
              </span>
              {c.id === current ? (
                <span className="text-xs text-muted-foreground">Open now</span>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onClose()
                    onOpen(c.id)
                  }}
                >
                  Open
                </Button>
              )}
            </li>
          ))}
          {!conversations.length && <li className="text-muted-foreground">No earlier conversations for this app yet.</li>}
        </ul>
      </SheetContent>
    </Sheet>
  )
}
