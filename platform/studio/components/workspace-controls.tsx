"use client";
// The builder chat's controls for the app's long-running workspace: its state (Warm, Paused, Restoring, Rebuilt from
// saved state), Stop for the agent's turn under way, and the picker /resume opens. Labelled buttons, never icon-only.
import { useEffect, useRef, useState } from "react";
import { CircleStop, History, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { badgeDetail, badgeTone, workspaceFrom, WORKSPACE_TRANSITIONING, type WorkspaceState } from "@/lib/workspace-chat";
import { cn } from "@/lib/utils";

/** The page's workspace state changed (its preview, for the panel beside the chat). */
export const WORKSPACE_STATE_EVENT = "mynt:workspace-state";

const TONE: Record<ReturnType<typeof badgeTone>, string> = {
  ok: "bg-emerald-500",
  idle: "bg-muted-foreground/50",
  busy: "bg-amber-500 animate-pulse",
  warn: "bg-red-500",
};

/**
 * Reads the app's workspace (GET /api/app-workspaces/<id>) now and then: often while it's coming up or the agent is at
 * work, else every half minute. `onState` gets each reading; null when this Mynt has no app workspaces.
 */
export function useWorkspace(projectId: string, onState?: (w: WorkspaceState | null) => void, refreshKey = 0, enabled = true) {
  const [ws, setWs] = useState<WorkspaceState | null>(null);
  const cb = useRef(onState);
  cb.current = onState;
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    let timer: number | undefined;
    const load = async () => {
      let next: WorkspaceState | null = null;
      try {
        const res = await fetch(`/api/app-workspaces/${encodeURIComponent(projectId)}`, { cache: "no-store" });
        if (res.ok) next = workspaceFrom(((await res.json().catch(() => null)) as { workspace?: unknown } | null)?.workspace);
      } catch {
        next = null;
      }
      if (stop) return;
      setWs(next);
      cb.current?.(next);
      window.dispatchEvent(new CustomEvent(WORKSPACE_STATE_EVENT, { detail: { projectId, previewUrl: next?.previewUrl ?? null, state: next?.state ?? null } }));
      const busy = !!next && (WORKSPACE_TRANSITIONING.has(next.state) || !!next.turn || !!next.ship);
      timer = window.setTimeout(load, busy ? 4000 : 30000);
    };
    void load();
    return () => {
      stop = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [projectId, refreshKey, enabled]);
  return ws;
}

/** The workspace's state, with what happens next to it. */
export function WorkspaceBadge({ workspace }: { workspace: WorkspaceState }) {
  const detail = badgeDetail(workspace);
  return (
    <span className="flex min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs" title={detail} data-workspace-state={workspace.state}>
      <span className={cn("size-2 shrink-0 rounded-full", TONE[badgeTone(workspace.state)])} aria-hidden />
      <span className="font-medium">Workspace: {workspace.label}</span>
      <span className="text-muted-foreground hidden truncate sm:inline">· {detail}</span>
    </span>
  );
}

/** Stop: interrupts the agent's turn under way; its work so far stays in the workspace. */
export function StopTurnButton({ onStop, busy }: { onStop: () => void; busy: boolean }) {
  return (
    <Button type="button" size="sm" variant="outline" className="h-7 rounded-full" onClick={onStop} disabled={busy} data-stop-turn>
      <CircleStop className="size-3.5" />
      Stop
    </Button>
  );
}

export type ConversationSummary = { id: string; title: string | null; turns: number; resumable: boolean; current: boolean; updated_at: string };

/** /resume: the workspace's conversations, newest first; choosing one reopens it with the agent's context. */
export function ConversationPicker({
  conversations,
  onPick,
  onClose,
}: {
  conversations: ConversationSummary[] | null;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="flex w-full flex-col gap-1 text-left" data-conversation-picker>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <History className="size-3.5" />
          Resume a conversation
        </span>
        <Button type="button" size="sm" variant="ghost" className="h-6 px-2" onClick={onClose}>
          <X className="size-3" />
          Close
        </Button>
      </div>
      {conversations === null ? (
        <span>Loading the workspace's conversations…</span>
      ) : conversations.length === 0 ? (
        <span>No earlier conversations in this workspace yet.</span>
      ) : (
        <ul className="max-h-48 overflow-y-auto">
          {conversations.map((c) => (
            <li key={c.id}>
              <Button type="button" variant="ghost" size="sm" className="h-auto w-full justify-between gap-2 py-1 text-left font-normal" onClick={() => onPick(c.id)} disabled={c.current}>
                <span className="min-w-0 truncate">{c.title ?? "Untitled conversation"}</span>
                <span className="text-muted-foreground shrink-0 text-xs">
                  {c.current ? "Open now" : `${c.turns} turn${c.turns === 1 ? "" : "s"}${c.resumable ? "" : " · starts afresh"}`}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
