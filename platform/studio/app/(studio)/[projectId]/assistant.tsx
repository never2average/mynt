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
import { APP_TABS, PANEL_TAB_EVENT, type AppTab } from "@/lib/app-panel";
import { canShip, FINISHED, startsNewBuild, type BuildState } from "@/lib/chat";
import type { SlashCommand } from "@/lib/slash-commands";
import { BUILDER_MESSAGE_EVENT, SERVICE_TABS, serviceHref, type ServiceTab } from "@/lib/services";
import { ConversationPicker, StopTurnButton, useWorkspace, WorkspaceBadge, WORKSPACE_STATE_EVENT, type ConversationSummary } from "@/components/workspace-controls";
import type { WorkspaceState } from "@/lib/workspace-chat";

type ThreadState = {
  isEmpty: boolean;
  isRunning: boolean;
};

type BuildData = { buildId: string; started: boolean; session?: boolean };
type FollowData = { buildId: string; after: number | null; shipping?: boolean; conversationId?: string };
/** A message sent while the app's build was shipping or being verified: sent once that ends. */
export type HeldData = { buildId: string; text: string; after: number | null };

// The slash menu's /ship (and the Ship button) ask the builder chat to ship its session build (or, on a Mynt with
// app workspaces, the workspace's work). /clear starts a new conversation in the workspace; /resume opens an earlier one.
export const SHIP_EVENT = "mynt:ship-build";
export const CLEAR_EVENT = "mynt:clear-conversation";
export const RESUME_EVENT = "mynt:resume-conversation";

// Where the chat follows a build on from (GET /api/chat): the build, and the activity cursor it
// has shown up to. `shipping`: Ship was just pressed, so the reply first says what that does.
// Following a workspace conversation on (GET /api/chat?conversationId=…), from a cursor.
export function conversationFollowUrl(projectId: string, conversationId: string, after: number | null, shipping = false): string {
  const q = new URLSearchParams({ projectId, conversationId });
  if (after !== null) q.set("after", String(after));
  if (shipping) q.set("shipping", "1");
  return `/api/chat?${q.toString()}`;
}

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

const TAB_DESCRIPTIONS: Record<AppTab, string> = {
  preview: "Show the app's live preview",
  products: "Open the products the app uses, with their sponsors",
  agreements: "Open the app's agreements with the firms behind its products",
  customers: "Open the customers and personas the app targets",
  security: "Open Security & risk: the risk register, infosec checks and signals",
  pnl: "Open the app's P&L",
  sdk: "Open the app's SDK",
  activity: "Open the app's activity",
};

// The builder chat's slash commands: open a panel tab (the workspace shell listens for
// "adorable:panel-tab"), ship the session build, or start a message to the coding agent. There's
// no /new: a message with no build selected may still steer the app's running build, so the chat
// can't promise a fresh one.
export const builderCommands = (projectId: string): SlashCommand[] => [
  ...APP_TABS.flatMap((tab) => {
    const command = { name: tab, description: TAB_DESCRIPTIONS[tab], run: () => window.dispatchEvent(new CustomEvent(PANEL_TAB_EVENT, { detail: { projectId, tab } })) };
    // /risk opens Security & risk too: an app's risk register lives there (it has no Risk tab of its own).
    return tab === "security" ? [command, { ...command, name: "risk", description: "Open the app's risk register, on Security & risk" }] : [command];
  }),
  ...conversationCommands(projectId),
  { name: "fix", description: "Ask the coding agent to fix something", template: "Fix " },
  { name: "add", description: "Ask the coding agent to add a feature", template: "Add " },
];

// Ship, /clear and /resume: the same in an app's and a service's builder chat.
const conversationCommands = (projectId: string): SlashCommand[] => [
  {
    name: "ship",
    description: "Ship the work: the agent wraps up, then Mynt verifies it, and only that decides whether it ships",
    run: () => window.dispatchEvent(new CustomEvent(SHIP_EVENT, { detail: { projectId } })),
  },
  {
    name: "clear",
    description: "Start a new conversation in the workspace: same tree, the agent's context fresh",
    run: () => window.dispatchEvent(new CustomEvent(CLEAR_EVENT, { detail: { projectId } })),
  },
  {
    name: "resume",
    description: "Reopen an earlier conversation, the agent's context restored",
    run: () => window.dispatchEvent(new CustomEvent(RESUME_EVENT, { detail: { projectId } })),
  },
];

// A service's builder chat: the same chat, with the service's own tabs (/contract, /conformance, …) and no app tabs.
const SERVICE_TAB_DESCRIPTIONS: Record<ServiceTab, string> = {
  overview: "Open the service's overview and checklist",
  contract: "Open the contract: what the service takes in and gives back, its endpoint and signing rule",
  conformance: "Open the conformance and practice runs",
  terms: "Open Terms & pricing: the standard terms versions",
  subscribers: "Open the firms and apps subscribed",
  reliability: "Open Reliability: calls, error rate and incidents",
  security: "Open Security & risk: the risk register and infosec checks",
  activity: "Open the service's activity",
};
export const serviceBuilderCommands = (serviceId: string): SlashCommand[] => [
  ...SERVICE_TABS.map((tab) => ({ name: tab, description: SERVICE_TAB_DESCRIPTIONS[tab], run: () => window.dispatchEvent(new CustomEvent(PANEL_TAB_EVENT, { detail: { projectId: serviceId, tab } })) })),
  ...conversationCommands(serviceId),
  { name: "fix", description: "Ask the coding agent to fix something", template: "Fix " },
  { name: "add", description: "Ask the coding agent to add a feature", template: "Add " },
];

// Mynt Studio: Adorable's chat panel, talking to Mynt's coding agent. Adorable's /api/chat ran
// its own model; the studio's sends each message to Mynt, which steers the app's running build
// or starts one, and streams back what the agent does. On a Mynt with app workspaces, the app has one long-running
// workspace and each message is the next turn of a continuing conversation with the agent there (Mynt keeps the
// conversation, the tree and the agent's session); from before workspaces, each build was one conversation.
export const Assistant = ({
  initialMessages,
  follow = null,
  build = null,
  workspace = false,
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
  /** The conversation is one in the app's workspace (not a build from before workspaces). */
  workspace?: boolean;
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
      workspaceConversation={workspace}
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
  workspaceConversation,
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
  workspaceConversation: boolean;
  onThreadStateChange?: (next: ThreadState) => void;
  welcome?: ReactNode;
}) {
  // The build this conversation is about; set by the first reply when a message starts one.
  const activeBuildIdRef = useRef<string | null>(conversationId);
  // Where to follow the build on from, and whether the reply that just ended asked to be followed
  // on (a watch ends after a few minutes, or when the agent hands over to Mynt's verification).
  const followRef = useRef<FollowData | null>(
    conversationId && follow ? (workspaceConversation ? { buildId: "", conversationId, after: follow.after } : { buildId: conversationId, after: follow.after }) : null,
  );
  // The app's workspace (on a Mynt that has them): every message is a turn of the conversation on this page (else the
  // workspace's current one), and Ship, Stop, /clear and /resume act on it.
  const workspaceRef = useRef(workspaceConversation);
  const [ws, setWs] = useState<WorkspaceState | null>(null);
  const [wsRefresh, setWsRefresh] = useState(0);
  const onWorkspace = useCallback((w: WorkspaceState | null) => {
    if (w) workspaceRef.current = true;
    setWs(w);
  }, []);
  // Read once the page is known to be a workspace conversation (or a reply says so): pages from before workspaces never ask.
  const [wsEnabled, setWsEnabled] = useState(workspaceConversation);
  const polled = useWorkspace(projectId, onWorkspace, wsRefresh, wsEnabled);
  const [stopping, setStopping] = useState(false);
  const [picker, setPicker] = useState<ConversationSummary[] | null | false>(false);
  const conversationHref = useCallback((id: string) => (kind === "service" ? serviceHref(projectId, id) : `/${projectId}/${id}`), [kind, projectId]);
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
      if (part.type === "data-conversation") {
        const c = part.data as { conversationId?: unknown; workspace?: WorkspaceState | null } | undefined;
        if (typeof c?.conversationId !== "string") return;
        workspaceRef.current = true;
        setWsEnabled(true);
        if (c.workspace) setWs(c.workspace);
        setWsRefresh((n) => n + 1);
        if (c.conversationId === activeBuildIdRef.current) return;
        activeBuildIdRef.current = c.conversationId;
        // The conversation's own address, without reloading the chat.
        window.history.replaceState(window.history.state, "", kind === "service" ? serviceHref(projectId, c.conversationId) : `/${projectId}/${c.conversationId}`);
        window.dispatchEvent(new CustomEvent("adorable:active-conversation", { detail: { projectId, conversationId: c.conversationId } }));
        dispatchProjectsUpdated();
        return;
      }
      if (part.type === "data-follow-conversation") {
        const f = part.data as { conversationId?: unknown; after?: unknown } | undefined;
        if (typeof f?.conversationId !== "string") return;
        followRef.current = { buildId: "", conversationId: f.conversationId, after: typeof f.after === "number" ? f.after : null };
        followOnRef.current = true;
        return;
      }
      if (part.type === "data-workspace") {
        const w = part.data as { state?: unknown; label?: unknown; previewUrl?: unknown } | undefined;
        if (typeof w?.state !== "string" || typeof w.label !== "string") return;
        setWs((prev) => (prev ? { ...prev, state: w.state as string, label: w.label as string, previewUrl: typeof w.previewUrl === "string" ? w.previewUrl : prev.previewUrl } : prev));
        window.dispatchEvent(new CustomEvent(WORKSPACE_STATE_EVENT, { detail: { projectId, previewUrl: typeof w.previewUrl === "string" ? w.previewUrl : null, state: w.state } }));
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
          if (f?.conversationId) return { api: conversationFollowUrl(projectId, f.conversationId, f.after, f.shipping), headers, credentials };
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
  // Ship in the app's workspace: ship_workspace. The agent wraps up after anything under way, then Mynt verifies the
  // tree in a clean sandbox; the chat follows the conversation (then the build) from here.
  const shipWorkspace = useCallback(async () => {
    const conv = activeBuildIdRef.current;
    if (shipping) return;
    setShipping(true);
    setShipNote(null);
    try {
      const res = await fetch(`/api/app-workspaces/${encodeURIComponent(projectId)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "ship" }) });
      const data = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        setShipNote(data?.message ?? "Couldn't ship. Please try again.");
        return;
      }
      setWsRefresh((n) => n + 1);
      const target = conv ?? ws?.conversationId ?? null;
      if (!target) return;
      followRef.current = { buildId: "", conversationId: target, after: null, shipping: true };
      if (chat.status === "ready" || chat.status === "error") void chat.resumeStream();
      else followOnRef.current = true;
    } catch {
      setShipNote("Couldn't reach the studio. Check your connection.");
    } finally {
      setShipping(false);
    }
  }, [shipping, projectId, ws, chat]);

  // Stop: interrupts the agent's turn under way in the workspace (its work so far is kept and saved).
  const stopTurn = useCallback(async () => {
    setStopping(true);
    try {
      const res = await fetch(`/api/app-workspaces/${encodeURIComponent(projectId)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop" }) });
      if (!res.ok) setShipNote(((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? "Couldn't stop the agent. Please try again.");
      setWsRefresh((n) => n + 1);
    } catch {
      setShipNote("Couldn't reach the studio. Check your connection.");
    } finally {
      setStopping(false);
    }
  }, [projectId]);

  // /clear: a new conversation in the workspace (same tree, fresh context); /resume: an earlier one, its context back.
  const workspaceAction = useCallback(
    async (body: Record<string, string>) => {
      const res = await fetch(`/api/app-workspaces/${encodeURIComponent(projectId)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => null)) as { conversation_id?: unknown; message?: string } | null;
      if (!res.ok || typeof data?.conversation_id !== "string") {
        setShipNote(data?.message ?? "Couldn't do that. Please try again.");
        return;
      }
      window.location.assign(conversationHref(data.conversation_id));
    },
    [projectId, conversationHref],
  );
  useEffect(() => {
    const onClear = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId !== projectId) return;
      void workspaceAction({ action: "new_conversation" });
    };
    const onResume = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId !== projectId) return;
      setPicker(null);
      void fetch(`/api/app-workspaces/${encodeURIComponent(projectId)}?conversations=1`, { cache: "no-store" })
        .then(async (res) => ((await res.json().catch(() => null)) as { conversations?: ConversationSummary[] } | null)?.conversations ?? [])
        .then((list) => setPicker(list))
        .catch(() => setPicker([]));
    };
    window.addEventListener(CLEAR_EVENT, onClear);
    window.addEventListener(RESUME_EVENT, onResume);
    return () => {
      window.removeEventListener(CLEAR_EVENT, onClear);
      window.removeEventListener(RESUME_EVENT, onResume);
    };
  }, [projectId, workspaceAction]);

  const ship = useCallback(async () => {
    if (workspaceRef.current) return shipWorkspace();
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
  }, [build, shipping, projectId, chat, shipWorkspace]);
  useEffect(() => {
    const onShip = (e: Event) => {
      if ((e as CustomEvent<{ projectId?: string }>).detail?.projectId === projectId) void ship();
    };
    window.addEventListener(SHIP_EVENT, onShip);
    return () => window.removeEventListener(SHIP_EVENT, onShip);
  }, [ship, projectId]);

  const runtime = useAISDKRuntime(chat);
  const commands = useMemo(() => (kind === "service" ? serviceBuilderCommands(projectId) : builderCommands(projectId)), [projectId, kind]);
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

  const workspace = ws ?? polled;
  const inWorkspace = workspaceRef.current && !!workspace;
  const turnHere = !!workspace?.turn && (!workspace.turn.conversationId || workspace.turn.conversationId === activeBuildIdRef.current);
  const toolbar = (
    <>
      {inWorkspace && <WorkspaceBadge workspace={workspace!} />}
      {inWorkspace && (turnHere || chat.status === "streaming") && workspace!.turn && workspace!.turn.kind === "message" && (
        <StopTurnButton onStop={() => void stopTurn()} busy={stopping || workspace!.turn.stopping} />
      )}
      {inWorkspace ? (
        !workspace!.ship && (workspace!.conversationId || activeBuildIdRef.current) && <ShipButton onShip={() => void ship()} busy={shipping} />
      ) : (
        canShip(build) && <ShipButton onShip={() => void ship()} busy={shipping} />
      )}
      {/* Shipped: Put online opens the top bar's sheet for hosting the app's verified build. */}
      {build?.status === "succeeded" && <ChatPutOnlineButton projectId={projectId} />}
    </>
  );
  const note =
    picker !== false ? (
      <ConversationPicker
        conversations={picker}
        onClose={() => setPicker(false)}
        onPick={(id) => {
          setPicker(false);
          void workspaceAction({ action: "resume_conversation", conversationId: id });
        }}
      />
    ) : held ? (
      <HeldMessage text={held.text} onRemove={() => setHeld(null)} />
    ) : (
      shipNote
    );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadStateBridge
        projectId={projectId}
        onThreadStateChange={onThreadStateChange}
      />
      <Thread welcome={welcome} commands={commands} toolbar={toolbar} note={note} />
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
