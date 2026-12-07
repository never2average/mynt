import { expect } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";

// Filling in the shared add drawer (components/form-drawer.tsx) in jsdom: each field's control carries
// data-field=<its form name>; a select is shadcn's (Radix) Select, chosen through the hidden native select Radix keeps
// in a form; a picker is a searchable list (data-picker-option=<value>).

const q = <T extends Element = HTMLElement>(s: string, root: ParentNode = document) => root.querySelector<T>(s);

/** jsdom lacks what Radix and cmdk ask of the browser. */
export function stubBrowser() {
  Element.prototype.scrollIntoView ??= function () {};
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => undefined;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  window.matchMedia ??= ((m: string) => ({ matches: false, media: m, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
}

export const field = (name: string, root: ParentNode = document) => q<HTMLInputElement>(`[data-field="${name}"]`, root);

/** Types into a text field or a multi-line one. */
export async function fill(name: string, value: string, root: ParentNode = document) {
  const el = field(name, root);
  if (!el) throw new Error(`no field ${name}`);
  await act(async () => void fireEvent.change(el, { target: { value } }));
}

/** Chooses `value` in a select field (shadcn's Select). */
export async function choose(name: string, value: string, root: ParentNode = document) {
  const native = q<HTMLSelectElement>(`[data-form-field="${name}"] select`, root);
  if (!native) throw new Error(`no select ${name}`);
  await act(async () => void fireEvent.change(native, { target: { value } }));
}

/** Chooses a radio option. */
export async function pickRadio(name: string, value: string, root: ParentNode = document) {
  const item = q<HTMLButtonElement>(`[data-form-field="${name}"] [data-option="${value}"] button`, root);
  if (!item) throw new Error(`no option ${value} in ${name}`);
  await act(async () => void fireEvent.click(item));
}

/** Ticks (or unticks) one box of a checkbox group. */
export async function check(name: string, value: string, root: ParentNode = document) {
  const box = q<HTMLButtonElement>(`[data-form-field="${name}"] [data-option="${value}"] button`, root);
  if (!box) throw new Error(`no box ${value} in ${name}`);
  await act(async () => void fireEvent.click(box));
}

/** Chooses an option in a searchable picker. */
export async function pick(value: string, root: ParentNode = document) {
  await waitFor(() => expect(q(`[data-picker-option="${value}"]`, root)).not.toBeNull());
  await act(async () => void fireEvent.click(q(`[data-picker-option="${value}"]`, root)!));
}

/** Presses the drawer's primary action. */
export async function submitDrawer(root: ParentNode = document) {
  await act(async () => void fireEvent.click(q("[data-sheet-submit]", root)!));
}

export const fieldError = (name: string, root: ParentNode = document) => q(`[data-field-error="${name}"]`, root)?.textContent ?? null;
