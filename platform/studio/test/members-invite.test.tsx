// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { fieldError, fill, pickRadio, stubBrowser, submitDrawer } from "./drawer-helpers";

// A workspace's Invite member (Settings → Members and Invitations) is the shared Invite member drawer
// (components/invite-member-drawer.tsx), the same as the platform admin's: email labelled on top, the role as radio
// buttons saying what each lets them do, Mynt's refusal on the form, and an empty Invitations tab with the same button.

vi.mock("sonner", () => ({ toast: { success: () => undefined }, Toaster: () => null }));
const { InviteMember, InvitationsTab } = await import("@/components/members-view");

beforeAll(stubBrowser);
afterEach(cleanup);

const WS = { id: "w1", name: "Acme Labs", role: "owner" } as never;
const data = { supported: true, canManage: true, members: [], invites: [] };

describe("Invite member in a workspace", () => {
  it("opens the shared drawer: email, then the role with what it lets them do; sends email and role", async () => {
    const sent: [string, string][] = [];
    let answer: string | null = "That email is already a member";
    render(<InviteMember workspace={WS} onInvite={async (e, r) => (sent.push([e, r]), answer)} />);
    await act(async () => void fireEvent.click(document.querySelector("[data-invite-member]")!));
    const drawer = document.querySelector("[data-form-drawer=invite-member]")!;
    expect(drawer.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Invite member");
    expect(drawer.querySelector("[data-form-field=email] label")!.textContent).toBe("Email");
    expect(drawer.querySelector("input[placeholder]")).toBeNull();
    expect([...drawer.querySelectorAll("[data-form-field=role] [data-option]")].map((o) => o.textContent)).toEqual(["AdminManages the workspace's members and apps", "MemberBuilds the workspace's apps"]);
    await submitDrawer();
    expect(fieldError("email")).toBe("Enter their email address.");
    expect(sent).toEqual([]);
    await fill("email", "Dev@Example.com");
    await pickRadio("role", "admin");
    await submitDrawer();
    expect(sent).toEqual([["dev@example.com", "admin"]]);
    expect(document.querySelector("[data-sheet-error]")!.textContent).toBe("That email is already a member");
    answer = null;
    await submitDrawer();
    expect(sent).toHaveLength(2);
    expect(document.querySelector("[data-form-drawer=invite-member]")).toBeNull();
  });

  it("an empty Invitations tab has a title, one sentence and the same Invite member button", () => {
    const html = renderToStaticMarkup(<InvitationsTab workspace={WS} data={data} actions={{ invite: async () => null, changeRole: async () => null, remove: async () => null, revoke: async () => null }} />);
    expect(html).toContain("Invite your first member");
    expect(html).toMatch(/data-empty-action[\s\S]*?data-invite-member[\s\S]*?Invite member<\/button>/);
  });
});
