import { describe, expect, it } from "vitest";
import { badgeDetail, badgeTone, hasWorkspaces, noteText, turnOpen, wakingNote, workspaceFollowFrom, workspaceFrom, workspaceToMessages } from "@/lib/workspace-chat";
import { builderCommands, conversationFollowUrl, serviceBuilderCommands } from "@/app/(studio)/[projectId]/assistant";

describe("the builder chat on app workspaces", () => {
  it("knows a Mynt with app workspaces by its tools", () => {
    const all = ["send_workspace_message", "get_workspace_activity", "get_app_workspace", "ship_workspace", "stop_workspace_turn"].map((name) => ({ name }));
    expect(hasWorkspaces(all)).toBe(true);
    expect(hasWorkspaces(all.slice(1))).toBe(false);
    expect(hasWorkspaces([{ name: "start_build" }])).toBe(false);
  });

  it("rebuilds a conversation from its activity: the developer's messages, the agent's, and the workspace's notes", () => {
    const reply = {
      activity: [
        { seq: 4, type: "message", summary: "Added the chart" },
        { seq: 3, type: "tool_use", summary: 'Bash {"command":"npm test"}' },
        { seq: 2, type: "workspace", summary: "Resuming the paused workspace" },
        { seq: 1, type: "user", summary: "Add a chart" },
      ],
      cursor: 4,
    };
    const messages = workspaceToMessages("conv1", reply);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0].parts).toEqual([{ kind: "text", text: "Add a chart" }]);
    expect(messages[1].parts[0]).toEqual({ kind: "text", text: "_Resuming the paused workspace_" });
    expect(messages[1].parts[1]).toMatchObject({ kind: "tool", toolName: "bashTool" });
    expect(messages[1].parts[2]).toEqual({ kind: "text", text: "Added the chart" });
  });

  it("follows a conversation on only while a turn is open there", () => {
    expect(workspaceFollowFrom({ turn: { status: "running" }, cursor: 9 })).toEqual({ after: 9 });
    expect(workspaceFollowFrom({ turn: null, queued: 1, cursor: 9 })).toEqual({ after: 9 });
    expect(workspaceFollowFrom({ turn: null, queued: 0, cursor: 9 })).toBeNull();
    expect(turnOpen({ turn: { status: "done" } })).toBe(false);
  });

  it("reads the workspace's state, and says what happens next to it", () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const w = workspaceFrom({
      state: "warm",
      label: "Rebuilt from saved state",
      preview_url: "https://p.example",
      conversation: { id: "c1" },
      turn: null,
      idle: { pauses_at: "2026-12-07T10:07:00Z", host_can_pause: true, pause_after_minutes: 10, delete_after_hours: 24 },
    })!;
    expect(w.label).toBe("Rebuilt from saved state");
    expect(w.previewUrl).toBe("https://p.example");
    expect(badgeTone(w.state)).toBe("ok");
    expect(badgeDetail(w, now)).toBe("Pauses in 7 min with nothing happening");
    const paused = workspaceFrom({ state: "paused", label: "Paused", idle: { deletes_at: "2026-12-08T09:00:00Z" } })!;
    expect(badgeDetail(paused, now)).toMatch(/^Paused: memory and disk kept, no machine time billed\. Your next message resumes it\. Deleted \(everything saved\) in about 23 h$/);
    expect(badgeTone("resuming")).toBe("busy");
    expect(workspaceFrom({ error: "x" })).toBeNull();
    expect(wakingNote("Restoring")).toMatch(/Restoring the workspace/);
    expect(wakingNote("Warm")).toBeNull();
  });

  it("draws a ship as a line saying where it stands", () => {
    expect(noteText({ type: "ship", summary: "0123456789ab succeeded" })).toBe("_Ship: Verified by Mynt and shipped (build 01234567)._");
    expect(noteText({ type: "message", summary: "x" })).toBeNull();
  });

  it("offers /ship, /clear and /resume in an app's and a service's chat, and follows a conversation by its own address", () => {
    for (const commands of [builderCommands("app1"), serviceBuilderCommands("svc1")]) {
      const names = commands.map((c) => c.name);
      for (const n of ["ship", "clear", "resume"]) expect(names).toContain(n);
    }
    expect(conversationFollowUrl("app1", "conv1", 7, true)).toBe("/api/chat?projectId=app1&conversationId=conv1&after=7&shipping=1");
  });
});
