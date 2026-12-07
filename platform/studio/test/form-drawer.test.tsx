// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { z } from "zod";

// The shared drawer every add flow uses (components/form-drawer.tsx, after GitLab Pajamas' drawer, forms, saving and
// feedback, and modal guidance): its title is the button's label, its footer sticks with the primary first and
// Cancel, the primary is never disabled, fields are checked on blur and on submit (focus to the first error),
// ⌘/Ctrl+Enter submits, a dirty drawer asks before it closes, a second submit does nothing, it starts empty every
// time, and after adding it closes with a toast and a highlighted row, or stays open with a link.

const toasts: { title: string; opts?: { action?: { label: string; onClick: () => void } } }[] = [];
vi.mock("sonner", () => ({ toast: { success: (title: string, opts?: never) => void toasts.push({ title, opts }) }, Toaster: () => null }));

const { FormDrawer, TextField, TextareaField, SelectField, fieldOf, send } = await import("@/components/form-drawer");
const { AdminTable, EmptyState } = await import("@/components/admin-kit");
const { clearHighlight } = await import("@/lib/highlight");
const { Button } = await import("@/components/ui/button");

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= function () {};
  Element.prototype.hasPointerCapture ??= () => false;
});
afterEach(() => {
  cleanup();
  toasts.length = 0;
  clearHighlight();
});

const schema = z.object({
  title: z.string().trim().min(3, "Give it a title of 3 characters or more."),
  authority: z.string().trim().min(1, "Name the authority."),
  notes: z.string().optional(),
});
const blank = { title: "", authority: "", notes: "" };

type Out = Awaited<ReturnType<typeof send>>;

function Harness({ submit, addAnother, rows = [] as string[], hides = false }: { submit: (v: z.output<typeof schema>) => Promise<Out>; addAnother?: boolean; rows?: string[]; hides?: boolean }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState(rows);
  return (
    <div>
      <Button onClick={() => setOpen(true)} data-cta>
        Add obligation
      </Button>
      <AdminTable head={["Obligation"]} rows={list.map((r) => [r])} rowKeys={list} empty={{ title: "Add your first obligation", body: "Obligations are the firm's corporate housekeeping.", action: <Button onClick={() => setOpen(true)} data-empty-cta>Add obligation</Button> }} />
      {open && (
        <FormDrawer
          id="add-obligation"
          title="Add obligation"
          description="From Mynt's catalogue."
          thing="Obligation"
          schema={schema}
          defaultValues={blank}
          addAnother={addAnother}
          onSubmit={submit}
          onAdded={(out) => out.key && !hides && setList((l) => [...l, out.key!])}
          onClose={() => setOpen(false)}
        >
          <TextField name="title" label="Title" />
          <TextField name="authority" label="Authority" description="Who it's owed to" />
          <TextareaField name="notes" label="Notes" optional />
        </FormDrawer>
      )}
    </div>
  );
}

const q = <T extends Element = HTMLElement>(s: string) => document.querySelector<T>(s);
const drawer = () => q("[data-form-drawer=add-obligation]");
const input = (name: string) => q<HTMLInputElement>(`[data-field=${name}]`)!;
const openDrawer = async () => {
  q<HTMLButtonElement>("[data-cta]")!.focus();
  await act(async () => void fireEvent.click(q("[data-cta]")!));
};
const type = async (name: string, value: string) => act(async () => void fireEvent.change(input(name), { target: { value } }));
const submit = async () => act(async () => void fireEvent.click(q("[data-sheet-submit]")!));

describe("the shared add drawer", () => {
  it("is titled as the button that opened it, with a sticky footer: the primary first, then Cancel", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    const d = drawer()!;
    expect(d.querySelector("[data-slot=sheet-title]")!.textContent).toBe("Add obligation");
    const footer = d.querySelector("[data-drawer-footer]")!;
    expect(footer.className).toContain("shrink-0");
    expect(footer.className).toContain("border-t");
    // The body scrolls between the header and the footer; the footer is outside the scroller.
    expect(d.querySelector("[data-drawer-body]")!.className).toContain("overflow-y-auto");
    expect(d.querySelector("[data-drawer-body] [data-drawer-footer]")).toBeNull();
    const buttons = [...footer.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Add obligation", "Cancel"]);
    // Labels on top, "(optional)" on the optional field only, help text under its label.
    expect(d.querySelector("[data-form-field=notes] label")!.textContent).toBe("Notes(optional)");
    expect(d.querySelector("[data-form-field=title] label")!.textContent).toBe("Title");
    expect(d.querySelector("[data-form-field=authority] [data-slot=field-description]")!.textContent).toBe("Who it's owed to");
    // Multi-line notes.
    expect(input("notes").tagName).toBe("TEXTAREA");
  });

  it("focuses the first field when it opens", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    await waitFor(() => expect(document.activeElement).toBe(input("title")));
  });

  it("never disables the primary: submitting an empty form shows each error on its field and focuses the first", async () => {
    const sent = vi.fn(async () => ({ ok: true }) as Out);
    render(<Harness submit={sent} />);
    await openDrawer();
    const primary = q<HTMLButtonElement>("[data-sheet-submit]")!;
    expect(primary.disabled).toBe(false);
    expect(primary.getAttribute("aria-disabled")).toBeNull();
    await submit();
    expect(sent).not.toHaveBeenCalled();
    expect(q("[data-field-error=title]")!.textContent).toBe("Give it a title of 3 characters or more.");
    expect(q("[data-field-error=authority]")!.textContent).toBe("Name the authority.");
    expect(input("title").getAttribute("aria-invalid")).toBe("true");
    expect(input("title").getAttribute("aria-describedby")).toContain("error");
    expect(document.activeElement).toBe(input("title"));
  });

  it("checks a field when it is left, then live while it is wrong", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    await type("title", "ab");
    expect(q("[data-field-error=title]")).toBeNull(); // not while typing the first time
    await act(async () => void fireEvent.blur(input("title")));
    expect(q("[data-field-error=title]")!.textContent).toBe("Give it a title of 3 characters or more.");
    await type("title", "abc");
    await waitFor(() => expect(q("[data-field-error=title]")).toBeNull());
  });

  it("⌘/Ctrl+Enter submits from anywhere in the drawer, a multi-line field included", async () => {
    const sent = vi.fn(async (_v: unknown) => ({ ok: true }) as Out);
    render(<Harness submit={sent} />);
    await openDrawer();
    await type("title", "Annual return");
    await type("authority", "Registrar");
    await act(async () => void fireEvent.keyDown(input("notes"), { key: "Enter", ctrlKey: true }));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(sent.mock.calls[0][0]).toMatchObject({ title: "Annual return", authority: "Registrar" });
  });

  it("asks before closing with unsaved changes (Escape, ✕, Cancel), and closes at once when nothing changed", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    await act(async () => void fireEvent.click(q("[data-sheet-cancel]")!));
    expect(drawer()).toBeNull(); // clean: no question
    await openDrawer();
    await type("title", "Draft");
    await act(async () => void fireEvent.keyDown(drawer()!, { key: "Escape" }));
    const dialog = q("[data-discard-dialog]")!;
    expect(dialog.textContent).toContain("Discard changes?");
    expect(dialog.textContent).toContain("Your changes are not saved.");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Keep editing", "Discard changes"]);
    await act(async () => void fireEvent.click(q("[data-discard-keep]")!));
    expect(drawer()).not.toBeNull();
    expect(input("title").value).toBe("Draft");
    await act(async () => void fireEvent.click(drawer()!.querySelector("[data-slot=sheet-content] > button, button.absolute")!));
    expect(q("[data-discard-dialog]")).not.toBeNull();
    await act(async () => void fireEvent.click(q("[data-discard-confirm]")!));
    expect(drawer()).toBeNull();
  });

  it("asks the browser before leaving the page while the drawer has changes", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    await type("title", "Draft");
    const dirty = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it("starts from its defaults every time it opens", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    await openDrawer();
    await type("title", "Old value");
    await act(async () => void fireEvent.keyDown(drawer()!, { key: "Escape" }));
    await act(async () => void fireEvent.click(q("[data-discard-confirm]")!));
    await openDrawer();
    expect(input("title").value).toBe("");
  });

  it("sends once however often it is submitted, and shows it is saving", async () => {
    let finish: (o: Out) => void = () => undefined;
    const sent = vi.fn(() => new Promise<Out>((r) => (finish = r)));
    render(<Harness submit={sent} />);
    await openDrawer();
    await type("title", "Annual return");
    await type("authority", "Registrar");
    await submit();
    await submit();
    await act(async () => void fireEvent.keyDown(input("title"), { key: "Enter", metaKey: true }));
    expect(sent).toHaveBeenCalledTimes(1);
    const primary = q("[data-sheet-submit]")!;
    expect(primary.getAttribute("aria-busy")).toBe("true");
    expect(primary.querySelector("svg.animate-spin")).not.toBeNull();
    await act(async () => finish({ ok: true, key: "o1" }));
    await waitFor(() => expect(drawer()).toBeNull());
  });

  it("after adding a row the list shows: closes, refreshes the list, shades the new row and toasts with View; focus goes back to the button", async () => {
    render(<Harness submit={async () => ({ ok: true, key: "Annual return" })} rows={["Board minutes"]} />);
    await openDrawer();
    await type("title", "Annual return");
    await type("authority", "Registrar");
    await submit();
    await waitFor(() => expect(drawer()).toBeNull());
    const row = q('[data-row="Annual return"]')!;
    expect(row).not.toBeNull();
    expect(row.hasAttribute("data-highlighted")).toBe(true);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("Obligation added");
    expect(toasts[0].opts?.action?.label).toBe("View");
    await waitFor(() => expect(document.activeElement).toBe(q("[data-cta]")));
  });

  it("after adding a row the list won't show: stays open with a success alert and a link, its fields emptied", async () => {
    const onView = vi.fn();
    render(<Harness submit={async () => ({ ok: true, key: "x", visible: false, message: "Obligation added. Your search hides it.", view: { label: "View obligation", onView } })} />);
    await openDrawer();
    await type("title", "Annual return");
    await type("authority", "Registrar");
    await submit();
    expect(drawer()).not.toBeNull();
    expect(q("[data-sheet-result]")!.textContent).toContain("Obligation added. Your search hides it.");
    expect(q("[data-saved-link]")!.textContent).toBe("View obligation");
    expect(input("title").value).toBe("");
    expect(toasts).toHaveLength(0);
  });

  it("after adding a row the refreshed list doesn't show (a search, a filter, another page): stays open and says so, with a way to it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<Harness hides submit={async () => ({ ok: true, key: "hidden-1", message: "Obligation added." })} />);
      await openDrawer();
      await type("title", "Annual return");
      await type("authority", "Registrar");
      await submit();
      await act(async () => void (await vi.advanceTimersByTimeAsync(2500)));
      expect(drawer()).not.toBeNull();
      expect(q("[data-sheet-result]")!.textContent).toContain("It isn't in the list on this page");
      expect(q("[data-saved-link]")!.textContent).toBe("Show it in the list");
      expect(toasts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Add another keeps the drawer open and empties it for the next one", async () => {
    let n = 0;
    render(<Harness addAnother submit={async () => ({ ok: true, key: `o${++n}` })} />);
    await openDrawer();
    await act(async () => void fireEvent.click(q("[data-add-another] button")!));
    await type("title", "Annual return");
    await type("authority", "Registrar");
    await submit();
    expect(drawer()).not.toBeNull();
    expect(input("title").value).toBe("");
    expect(toasts.map((t) => t.title)).toEqual(["Obligation added"]);
    expect(q('[data-row="o1"]')).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(input("title")));
  });

  it("puts Mynt's refusal on the field it names, else above the form", async () => {
    let answer: Out = { ok: false, message: "That authority isn't known.", field: "authority" };
    render(<Harness submit={async () => answer} />);
    await openDrawer();
    await type("title", "Annual return");
    await type("authority", "Nobody");
    await submit();
    expect(q("[data-field-error=authority]")!.textContent).toBe("That authority isn't known.");
    expect(document.activeElement).toBe(input("authority"));
    expect(q("[data-sheet-error]")).toBeNull();
    answer = { ok: false, message: "Title: That name is taken." };
    await submit();
    expect(q("[data-field-error=title]")!.textContent).toBe("That name is taken.");
    answer = { ok: false, message: "Mynt is busy." };
    await type("title", "Annual return 2");
    await submit();
    expect(q("[data-sheet-error]")!.textContent).toBe("Mynt is busy.");
  });
});

describe("fieldOf and send", () => {
  it("maps a request's field name, camelCase or a label prefix to the form's field", () => {
    const labels = new Map([["exampleInput", "Example input"]]);
    expect(fieldOf({ message: "Bad", field: "legal_name" }, ["legalName"], labels)).toEqual({ name: "legalName", message: "Bad" });
    expect(fieldOf({ message: "Bad", field: "lei" }, ["code"], labels, { lei: "code" })).toEqual({ name: "code", message: "Bad" });
    expect(fieldOf({ message: "Example input: That isn't valid JSON." }, ["exampleInput"], labels)).toEqual({ name: "exampleInput", message: "That isn't valid JSON." });
    expect(fieldOf({ message: "Something else" }, ["exampleInput"], labels)).toBeNull();
  });

  it("reads Mynt's answer: the new id, or the refusal and its field", async () => {
    const ok = await send("/x", {}, { fetcher: (async () => new Response(JSON.stringify({ ok: true, id: "n1", message: "Done." }), { status: 200 })) as typeof fetch });
    expect(ok).toMatchObject({ ok: true, key: "n1", message: "Done." });
    const bad = await send("/x", {}, { fetcher: (async () => new Response(JSON.stringify({ error: "bad_request", message: "Name it.", field: "name" }), { status: 400 })) as typeof fetch });
    expect(bad).toMatchObject({ ok: false, message: "Name it.", field: "name" });
    const down = await send("/x", {}, { fetcher: (async () => Promise.reject(new Error("down"))) as typeof fetch });
    expect(down).toMatchObject({ ok: false, message: "Couldn't reach Mynt. Please try again." });
  });
});

describe("an empty list", () => {
  it("has a title, one sentence and the same create button as the toolbar", async () => {
    render(<Harness submit={async () => ({ ok: true })} />);
    const empty = q("[data-empty-state]")!;
    expect(empty.querySelector("[data-empty-title]")!.textContent).toBe("Add your first obligation");
    expect(empty.textContent).toContain("Obligations are the firm's corporate housekeeping.");
    const cta = empty.querySelector<HTMLButtonElement>("[data-empty-action] button")!;
    expect(cta.textContent).toBe(q("[data-cta]")!.textContent);
    await act(async () => void fireEvent.click(cta));
    expect(drawer()).not.toBeNull();
  });

  it("says No results found with no button when a search empties it", () => {
    render(<AdminTable head={["Obligation"]} rows={[]} empty="No results found" />);
    expect(q("[data-empty-row]")!.textContent).toBe("No results found");
    expect(q("[data-empty-row] button")).toBeNull();
    render(<EmptyState title="Add your first risk" body="One sentence." />);
    expect(q("[data-empty-action]")).toBeNull();
  });
});

describe("a select field", () => {
  it("is shadcn's Select, labelled on top, with a none option for an optional choice", async () => {
    const s = z.object({ who: z.string() });
    render(
      <FormDrawer id="pick" title="Assign" thing="Owner" schema={s} defaultValues={{ who: "" }} onSubmit={async () => ({ ok: true })} onClose={() => undefined}>
        <SelectField name="who" label="Responsible" optional none="Nobody named" options={[{ value: "u1", label: "Olga" }]} />
      </FormDrawer>,
    );
    const trigger = q("[data-field=who]")!;
    expect(trigger.getAttribute("role")).toBe("combobox");
    expect(trigger.textContent).toBe("Nobody named");
    expect(q("select:not([aria-hidden])")).toBeNull();
  });
});
