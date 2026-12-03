"use client";

import { AssistantRuntimeProvider, useAuiState } from "@assistant-ui/react";
import {
  useAISDKRuntime,
  AssistantChatTransport,
} from "@assistant-ui/react-ai-sdk";
import { useChat } from "@ai-sdk/react";
import { type UIMessage } from "ai";
import { Thread } from "@/components/assistant-ui/thread";
import { HeldMessage, ShipButton } from "@/components/build-controls";
import { ChatPutOnlineButton } from "@/components/hosting-control";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { HelpSheet, ResumeSheet, StopSheet } from "@/components/builder-chat-sheets";
import { useWorkflowRuns, WorkflowRunPanel, WorkflowStartSheet } from "@/components/workflow-run";
import { canShip, FINISHED, startsNewBuild, type BuildState } from "@/lib/chat";
import { useProjectConversations } from "@/lib/project-conversations-context";
import { visibleCommands, type SlashCommand } from "@/lib/slash-commands";
import { BUILDER_MESSAGE_EVENT, serviceHref } from "@/lib/services";
import { OPEN_STATUSES, WORKFLOWS, type WorkflowKind } from "@/lib/workflows";

type ThreadState = {
  isEmpty: boolean;
  isRunning: boolean;
};

type BuildData = { buildId: string; started: boolean; session?: boolean };
type FollowData = { buildId: string; after: number | null; shipping?: boolean };
/** A message sent while the app's build was shipping or being verified: sent once that ends. */
export type HeldData = { buildId: string; text: string; after: number | null };

// The slash menu's /ship (and the Ship button) ask the builder chat to ship its session build.
export const SHIP_EVENT = "mynt:ship-build";

// Where the chat follows a build on from (GET /api/chat): the build, and the activity cursor it
// has shown up to. `shipping`: Ship was just pressed, so the reply first says what that does.
export function followUrl(projectId: string, buildId: string, after: number | null, shipping = false): string {
  const q = new URLSearchParams({ projectId, buildId });
  if (after !== null) q.set("after", String(after));
  if (shipping) q.set("shipping", "1");
  return `/api/chat?${q.toString()}`;
}

// A held message is kept per app in this browser, so a reload doesn't lose it.
export const heldKey = (projectId: string) => `mynt:held-message:${projectId}`;
export function readHeld(projectId: string): HeldData | null {
  try {
    const v = JSON.parse(window.localStorage.getItem(heldKey(projectId)) ?? "null") as Partial<HeldData> | null;
    return v && typeof v.buildId === "string" && typeof v.text === "string" && v.text ? { buildId: v.buildId, text: v.text, after: typeof v.after === "number" ? v.after : null } : null;
  } catch {
    return null;
  }
}
function writeHeld(projectId: string, held: HeldData | null) {
  try {
    if (held) window.localStorage.setItem(heldKey(projectId), JSON.stringify(held));
    else window.localStorage.removeItem(heldKey(projectId));
  } catch {
    // Storage blocked: the message is still held for as long as the page is open.
  }
}

const EMPTY_MESSAGES: UIMessage[] = [];

// The builder chat's slash commands, as Claude Code's are: workflows and session controls, never tab shortcuts (the
// tabs are a click away). Workflows open a confirmation sheet first; the conversation commands work on this chat; help
// lists them all. Workflows only owners and admins start are shown to them only (`manager` role).
export type BuilderActions = {
  workflow: (kind: WorkflowKind, arg?: string) => void;
  ship: () => void;
  stop: () => void;
  clear: () => void;
  resume: () => void;
  help: () => void;
};
export const MANAGER = "manager";
export const builderCommands = (go: BuilderActions, kind: "app" | "service" = "app"): SlashCommand[] => [
  ...WORKFLOWS.filter((w) => kind === "app" || w.services).map(
    (w): SlashCommand => ({
      name: w.kind,
      description: w.description,
      ...(w.argHint ? { argHint: w.argHint } : {}),
      group: "Workflows",
      run: (arg) => go.workflow(w.kind, arg),
      ...(w.managers ? { roles: [MANAGER] } : {}),
    }),
  ),
  { name: "plan", argHint: "<what>", description: "Ask the agent for a plan and to wait for your go-ahead before coding", group: "Conversation", template: PLAN_TEMPLATE },
  { name: "ship", description: "Ship the build: the agent wraps up, then Mynt verifies and ships it", group: "Conversation", run: go.ship },
  { name: "stop", description: "Stop the agent's reply or the workflow run under way", group: "Conversation", run: go.stop },
  { name: "clear", description: "Start a new conversation for this app", group: "Conversation", run: go.clear },
  { name: "resume", description: "Open an earlier conversation for this app", group: "Conversation", run: go.resume },
  { name: "help", description: "Every command, with what it does and what it takes", group: "Help", run: go.help },
];
// /plan's message, for the user to finish: the agent's own session takes it as the next request.
export const PLAN_TEMPLATE = "Before you change any code, propose a plan for this and wait for my go-ahead: ";

// Mynt Studio: Adorable's chat panel, talking to Mynt's coding agent. Adorable's /api/chat ran
// its own model; the studio's sends each message to Mynt, which steers the app's running build
// or starts one, and streams back what the agent does. Each build is one conversation.
export const Assistant = ({
  initialMessages,
  follow = null,
  build = null,
  selectedProjectId,
  selectedConversationId = null,
  onThreadStateChange,
  welcome,
  kind = "app",
}: {
  /** What the id is: an app, or a service (built with the same chat, at /services/<id>, with its own tabs' commands). */
  kind?: "app" | "service";
  initialMessages?: UIMessage[];
  /** The build is still going: follow it live from this cursor as the page opens. */
  follow?: { after: number } | null;
  /** The conversation's build as the page loaded it (its status, session, shipping). */
  build?: BuildState | null;
  selectedProjectId: string;
  selectedConversationId?: string | null;
  onThreadStateChange?: (next: ThreadState) => void;
  welcome?: ReactNode;
}) => {
  return (
    <ProjectAssistant
      key={`${selectedProjectId}:${selectedConversationId ?? "new"}`}
      projectId={selectedProjectId}
      conversationId={selectedConversationId}
      initialMessages={initialMessages ?? EMPTY_MESSAGES}
      follow={follow}
      initialBuild={build}
      onThreadStateChange={onThreadStateChange}
      welcome={welcome}
      kind={kind}
    />
  );
};

function ProjectAssistant({
  projectId,
  conversationId,
  initialMessages,
  follow,
  initialBuild,
  onThreadStateChange,
  welcome,
  kind,
}: {
  kind: "app" | "service";
  projectId: string;
  conversationId: string | null;
  initialMessages: UIMessage[];
  follow: { after: number } | null;
  initialBuild: BuildState | null;
  onThreadStateChange?: (next: ThreadState) => void;
  welcome?: ReactNode;
}) {
  // The build this conversation is about; set by the first reply when a message starts one.
  const activeBuildIdRef = useRef<string | null>(conversationId);
  // Where to follow the build on from, and whether the reply that just ended asked to be followed
  // on (a watch ends after a few minutes, or when the agent hands over to Mynt's verification).
  const followRef = useRef<FollowData | null>(conversationId && follow ? { buildId: conversationId, after: follow.after } : null);
  const followOnRef = useRef(false);
  // What the composer shows: Ship while a session is open, a held message.
  const [build, setBuild] = useState<BuildState | null>(initialBuild);
  const cursorRef = useRef<number | null>(follow?.after ?? null);
  const [held, setHeldState] = useState<HeldData | null>(null);
  const heldRef = useRef<HeldData | null>(null);
  const setHeld = useCallback(
    (h: HeldData | null) => {
      heldRef.current = h;
      setHeldState(h);
      writeHeld(projectId, h);
    },
    [projectId],
  );
  // Builds Mynt has said are over (a follow answered 204): a message held for one is sent.
  const [ended, setEnded] = useState<Set<string>>(() => new Set());
  const [shipNote, setShipNote] = useState<string | null>(null);
  const [shipping, setShipping] = useState(false);

  const dispatchProjectsUpdated = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent("adorable:projects-updated", { detail: { projectId } }),
    );
  }, [projectId]);

  const handleData = useCallback(
    (part: { type: string; data?: unknown }) => {
      if (part.type === "data-follow") {
        const f = part.data as Partial<FollowData> | undefined;
        if (typeof f?.buildId !== "string") return;
        followRef.current = { buildId: f.buildId, after: typeof f.after === "number" ? f.after : null };
        followOnRef.current = true;
        return;
      }
      if (part.type === "data-state") {
        const s = part.data as Partial<BuildState & { after: number | null }> | undefined;
        if (typeof s?.buildId !== "string" || typeof s.status !== "string") return;
        const next = { buildId: s.buildId, status: s.status, session: s.session === true, finishing: s.finishing === true };
        // Ship pressed here is known before Mynt's state says so.
        setBuild((prev) => ({ ...next, finishing: next.finishing || (prev?.buildId === next.buildId && prev.finishing && !FINISHED.has(next.status)) }));
        if (typeof s.after === "number") cursorRef.current = s.after;
        return;
      }
      if (part.type === "data-hold") {
        const h = part.data as Partial<HeldData> | undefined;
        if (typeof h?.buildId !== "string" || typeof h.text !== "string") return;
        setHeld({ buildId: h.buildId, text: h.text, after: typeof h.after === "number" ? h.after : null });
        return;
      }
      if (part.type !== "data-build") return;
      const data = part.data as BuildData | undefined;
      if (!data?.buildId) return;
      if (data.started) setBuild({ buildId: data.buildId, status: "queued", session: data.session === true, finishing: false });
      if (data.buildId === activeBuildIdRef.current) return;
      activeBuildIdRef.current = data.buildId;
      // Show this build's address and preview without reloading the chat.
      window.history.replaceState(
        window.history.state,
        "",
        kind === "service" ? serviceHref(projectId, data.buildId) : `/${projectId}/${data.buildId}`,
      );
      window.dispatchEvent(
        new CustomEvent("adorable:active-conversation", {
          detail: { projectId, conversationId: data.buildId },
        }),
      );
      dispatchProjectsUpdated();
    },
    [projectId, dispatchProjectsUpdated, setHeld, kind],
  );

  const transport = useMemo(
    () =>
      new AssistantChatTransport({
        api: "/api/chat",
        prepareSendMessagesRequest: async (options) => ({
          body: {
            // Only the new message: Mynt keeps the conversation, and the server reads just this.
            messages: options.messages.slice(-1),
            projectId,
            conversationId: activeBuildIdRef.current,
          },
        }),
        // Following a build on: no message, just what the agent and Mynt do next.
        prepareReconnectToStreamRequest: async ({ headers, credentials }) => {
          const f = followRef.current;
          return { api: f ? followUrl(projectId, f.buildId, f.after, f.shipping) : followUrl(projectId, activeBuildIdRef.current ?? "", null), headers, credentials };
        },
        // A follow answered 204: that build is over (a message held for it can go now).
        fetch: async (input, init) => {
          const res = await fetch(input, init);
          if ((init?.method ?? "GET") === "GET" && res.status === 204) {
            const id = new URL(String(input), window.location.origin).searchParams.get("buildId");
            if (id) setEnded((prev) => new Set(prev).add(id));
          }
          return res;
        },
      }),
    [projectId],
  );

  const chatRef = useRef<{ resumeStream: () => Promise<void> } | null>(null);
  const onFinish = useCallback(
    ({ isAbort, isError }: { isAbort?: boolean; isError?: boolean }) => {
      dispatchProjectsUpdated();
      const again = followOnRef.current && !isAbort && !isError;
      followOnRef.current = false;
      // After the chat has settled, so the follow is a request of its own.
      if (again) window.setTimeout(() => void chatRef.current?.resumeStream(), 0);
    },
    [dispatchProjectsUpdated],
  );

  const chat = useChat<UIMessage>({
    id: `${projectId}:${conversationId ?? "new"}`,
    transport,
    messages: initialMessages,
    onData: handleData,
    onFinish,
  });
  chatRef.current = chat;

  // A build that's still going is followed as soon as its page opens; so is the build a held
  // message waits for (after a reload), from where the message was held.
  const followed = useRef(false);
  useEffect(() => {
    if (followed.current) return;
    followed.current = true;
    const kept = readHeld(projectId);
    if (kept) {
      heldRef.current = kept;
      setHeldState(kept);
      if (!followRef.current || followRef.current.buildId !== kept.buildId) followRef.current = { buildId: kept.buildId, after: kept.after };
    }
    if (followRef.current) void chat.resumeStream();
  }, [chat, projectId]);

  // Verification has ended (shipped or not): the held message goes, as the next request.
  const idle = chat.status === "ready" || chat.status === "error";
  useEffect(() => {
    const h = heldRef.current;
    if (!h || !idle) return;
    const over = ended.has(h.buildId) || (build?.buildId === h.buildId && FINISHED.has(build.status));
    if (!over) return;
    setHeld(null);
    void chat.sendMessage({ text: h.text });
  }, [idle, ended, build, chat, setHeld, held]);

  // Ship (the button, or /ship): finish_build through the studio. It never interrupts the agent's
  // current request, so it's offered whenever the session is open. The chat then follows the
  // build to its end, starting with what shipping does.
  const ship = useCallback(async () => {
    const b = build;
    if (!b || !canShip(b) || shipping) {
      if (!b || !canShip(b)) setShipNote("There's no build waiting for your next message to ship.");
      return;
    }
    setShipping(true);
    setShipNote(null);
    try {
      const res = await fetch(`/api/builds/${encodeURIComponent(b.buildId)}/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const data = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setShipNote(data?.message ?? "Couldn't ship the build. Please try again.");
        return;
      }
      setBuild({ ...b, finishing: true });
      followRef.current = { buildId: b.buildId, after: cursorRef.current, shipping: true };
      if (chat.status === "ready" || chat.status === "error") void chat.resumeStream();
      else followOnRef.current = true; // the reply under way ends, then the chat follows on
    } catch {
      setShipNote("Couldn't reach the studio. Check your connection.");
    } finally {
      setShipping(false);
    }
  }, [build, shipping, projectId, chat]);
  useEffect(() => {
    const onShip = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) void ship();
    };
    window.addEventListener(SHIP_EVENT, onShip);
    return () => window.removeEventListener(SHIP_EVENT, onShip);
  }, [ship, projectId]);

  const runtime = useAISDKRuntime(chat);
  // The workflow commands' sheet, the run card and the conversation commands' sheets.
  const router = useRouter();
  const { conversations, onSelectConversation } = useProjectConversations();
  const workflows = useWorkflowRuns(projectId);
  const [starting, setStarting] = useState<{ kind: WorkflowKind; arg: string } | null>(null);
  const [sheet, setSheet] = useState<"help" | "stop" | "resume" | null>(null);
  const shipRef = useRef(ship);
  shipRef.current = ship;
  const commands = useMemo(
    () =>
      builderCommands(
        {
          workflow: (k, arg) => setStarting({ kind: k, arg: arg ?? "" }),
          ship: () => void shipRef.current(),
          stop: () => setSheet("stop"),
          // A new conversation: the app's chat with no build selected. A message there may still steer a build that
          // is running, as the app's chat always does.
          clear: () => router.push(kind === "service" ? serviceHref(projectId) : `/${projectId}`),
          resume: () => setSheet("resume"),
          help: () => setSheet("help"),
        },
        kind,
      ),
    [projectId, kind, router],
  );
  const roles = useMemo(() => (workflows.state?.canStartManaged ? [MANAGER] : []), [workflows.state?.canStartManaged]);
  const openRun = workflows.state?.runs.find((r) => OPEN_STATUSES.includes(r.status)) ?? null;
  // A prepared message from the page (a service's checklist: "Ask the builder to add it") is sent as the user's own.
  useEffect(() => {
    const onMessage = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId?: string; text?: string }>).detail;
      if (detail?.projectId !== projectId || typeof detail.text !== "string" || !detail.text.trim()) return;
      void chat.sendMessage({ text: detail.text });
    };
    window.addEventListener(BUILDER_MESSAGE_EVENT, onMessage);
    return () => window.removeEventListener(BUILDER_MESSAGE_EVENT, onMessage);
  }, [chat, projectId]);

  const toolbar = (
    <>
      {canShip(build) && <ShipButton onShip={() => void ship()} busy={shipping} />}
      {/* Shipped: Put online opens the top bar's sheet for hosting the app's verified build. */}
      {build?.status === "succeeded" && <ChatPutOnlineButton projectId={projectId} />}
    </>
  );
  const note = held ? <HeldMessage text={held.text} onRemove={() => setHeld(null)} /> : shipNote;

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadStateBridge
        projectId={projectId}
        onThreadStateChange={onThreadStateChange}
      />
      <Thread welcome={welcome} commands={commands} roles={roles} toolbar={toolbar} note={note} aside={<WorkflowRunPanel appId={projectId} state={workflows.state} reload={workflows.reload} />} />
      <WorkflowStartSheet appId={projectId} kind={starting?.kind ?? null} arg={starting?.arg ?? ""} state={workflows.state} onClose={() => setStarting(null)} />
      <HelpSheet open={sheet === "help"} onClose={() => setSheet(null)} commands={visibleCommands(commands, roles)} />
      <StopSheet open={sheet === "stop"} onClose={() => setSheet(null)} projectId={projectId} build={build} run={openRun} />
      <ResumeSheet open={sheet === "resume"} onClose={() => setSheet(null)} conversations={conversations} current={conversationId} onOpen={onSelectConversation} />
    </AssistantRuntimeProvider>
  );
}

function ThreadStateBridge({
  projectId,
  onThreadStateChange,
}: {
  projectId: string | null;
  onThreadStateChange?: (next: ThreadState) => void;
}) {
  const isEmpty = useAuiState(({ thread }) => thread.isEmpty);
  const isRunning = useAuiState(({ thread }) => thread.isRunning);

  useEffect(() => {
    onThreadStateChange?.({ isEmpty, isRunning });
    window.dispatchEvent(
      new CustomEvent("adorable:thread-state", {
        detail: { projectId, isRunning },
      }),
    );
  }, [isEmpty, isRunning, onThreadStateChange, projectId]);

  return null;
}
