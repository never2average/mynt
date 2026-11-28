// For tests of the platform admin's tables: a row's actions are one "more" menu at the end of the row
// (components/admin-kit.tsx RowActions), whose items exist only while it is open. These open it the way a keyboard
// does and read or choose its items.
import { act, fireEvent } from "@testing-library/react";

const menu = () => document.querySelector("[data-row-menu]");

/** A row's menu button: the row (or its selector), or the button itself. Null for a row with no actions. */
export function rowMenuButton(row: Element | string): HTMLButtonElement | null {
  const el = typeof row === "string" ? document.querySelector(row) : row;
  return (el?.matches("[data-row-actions]") ? el : (el?.querySelector("[data-row-actions]") ?? null)) as HTMLButtonElement | null;
}

// Radix hands the focus back a timer tick after a menu or a sheet closes (its focus scope's setTimeout(0)). A menu
// opened before that tick has run loses the focus to it and, not being modal, closes at once: nobody's hands are that
// fast, but a test's are, and how soon the tick runs depends on how busy the machine is. So the helpers let pending
// timers run before a menu opens and after one closes.
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));

/** Closes the open menu, if one is. */
export async function closeRowMenu() {
  const open = menu();
  if (open) await act(async () => void fireEvent.keyDown(open, { key: "Escape" }));
  await settle();
}

/** Opens a row's actions menu with the keyboard (Enter on its button) and returns its items' labels, in order. */
export async function openRowMenu(row: Element | string): Promise<string[]> {
  await closeRowMenu();
  const button = rowMenuButton(row);
  if (!button) throw new Error("This row has no actions menu");
  await act(async () => {
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
  });
  await settle();
  if (!menu()) throw new Error(`The actions menu of "${button.getAttribute("aria-label")}" didn't stay open`);
  return [...document.querySelectorAll("[data-row-menu] [role=menuitem]")].map((i) => i.textContent ?? "");
}

/** The labels in a row's menu, read and closed again. Empty for a row with no menu. */
export async function rowMenuItems(row: Element | string): Promise<string[]> {
  if (!rowMenuButton(row)) return [];
  const items = await openRowMenu(row);
  await closeRowMenu();
  return items;
}

/**
 * Clicks what `sel` names: on the page when it's there (a toolbar button, a sheet's button), otherwise the item
 * of that selector in a row's actions menu, opening each row's menu in turn until one has it. `within` narrows
 * the rows searched (one row's selector).
 */
export async function clickAction(sel: string, within: string = "body"): Promise<void> {
  const direct = document.querySelector(sel);
  if (direct) return void (await act(async () => void fireEvent.click(direct)));
  for (const button of document.querySelectorAll<HTMLButtonElement>(`${within} [data-row-actions], ${within}[data-row-actions]`)) {
    await openRowMenu(button);
    const item = document.querySelector(`[data-row-menu] ${sel}, [data-row-menu]${sel}`);
    if (item) return void (await act(async () => void fireEvent.click(item)));
  }
  await closeRowMenu();
  throw new Error(`Nothing on the page or in any row's actions menu matches ${sel}`);
}
