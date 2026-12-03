"use client";

// The composer's slash-command menu (lib/slash-commands.ts): when the input starts with "/", a popover above the
// composer lists the chat's commands matching what's typed, grouped under Workflows, Conversation and Help, one row
// each: the command in mono with the letters that matched highlighted, its argument hint ("<area>"), then its
// one-line description. Matching ignores dashes ("/infosec" finds /infosec-loop). Nothing matching says so ("No
// commands match "/xyz""). Up/Down move, Enter or Tab chooses, Esc closes, a click chooses; the list has a fixed
// maximum height and scrolls inside. A command typed in full with its argument ("/test-loop sign-up") and sent runs
// with that argument. The composer's "/" button opens the same menu.
import { useAui, useAuiState } from "@assistant-ui/react";
import { Fragment, useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";

import { Command, CommandGroup, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { groupCommands, matchCommands, matchedLetters, noMatch, slashQuery, typedCommand, type SlashCommand } from "@/lib/slash-commands";

export type SlashMenu = {
  open: boolean;
  query: string;
  items: SlashCommand[];
  active: number;
  setActive: (i: number) => void;
  choose: (c: SlashCommand) => void;
  dismiss: () => void;
  /** The "/" button: an empty input gets "/" (typing then filters); otherwise every command shows. */
  openMenu: () => void;
  /** The input's key handler, ahead of the composer's: while the menu is open, Enter chooses instead of sending. */
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
};

const focusEnd = (input: HTMLTextAreaElement | null) => {
  if (!input) return;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
};

export function useSlashMenu(commands: readonly SlashCommand[], inputRef: RefObject<HTMLTextAreaElement | null>): SlashMenu {
  const aui = useAui();
  const text = useAuiState((s) => (s.composer.isEditing ? s.composer.text : ""));
  // The text the menu was closed on (Esc, a click outside); it opens again once the text changes.
  const [dismissed, setDismissed] = useState<string | null>(null);
  // The text the "/" button opened the menu on, when that wasn't a command being typed.
  const [forced, setForced] = useState<string | null>(null);
  const typed = slashQuery(text);
  const query = typed ?? (forced !== null && forced === text ? "" : null);
  // In the order the menu shows them (grouped), so the keys move down the list as it reads.
  const items = useMemo(() => (query === null ? [] : groupCommands(matchCommands(commands, query)).flatMap((g) => g.commands)), [commands, query]);
  const open = query !== null && commands.length > 0 && dismissed !== text;
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [query]);
  // Once the button's "/" is in the input, typing drives the menu again (deleting the "/" closes it).
  useEffect(() => {
    if (forced === "" && typed !== null) setForced(null);
  }, [forced, typed]);

  const setText = useCallback((t: string) => aui.composer().setText(t), [aui]);
  const choose = useCallback(
    (c: SlashCommand) => {
      setDismissed(null);
      setForced(null);
      if (c.template !== undefined) {
        setText(c.template);
        // After the input shows the template: the cursor at its end, to finish it.
        setTimeout(() => focusEnd(inputRef.current), 0);
        return;
      }
      setText("");
      c.run?.();
    },
    [setText, inputRef],
  );
  const dismiss = useCallback(() => setDismissed(text), [text]);
  const openMenu = useCallback(() => {
    setDismissed(null);
    if (!text) {
      // The menu lists everything at once, without waiting for the "/" to reach the composer's store.
      setForced("");
      setText("/");
    } else if (slashQuery(text) === null) setForced(text);
    setTimeout(() => focusEnd(inputRef.current), 0);
  }, [text, setText, inputRef]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (!open) {
      // "/test-loop sign-up" sent: the command runs with its argument instead of going to the agent as a message.
      const whole = e.key === "Enter" && !e.shiftKey ? typedCommand(commands, text) : null;
      if (whole) {
        e.preventDefault();
        setText("");
        whole.command.run?.(whole.arg || undefined);
      }
      return;
    }
    const n = items.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (n) setActive((i) => (e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n));
    } else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      // Nothing matching: Enter closes the menu and sends nothing.
      e.preventDefault();
      const c = items[Math.min(active, n - 1)];
      if (c) choose(c);
      else dismiss();
    } else if (e.key === "Escape") {
      e.preventDefault();
      dismiss();
    }
  };

  return { open, query: query ?? "", items, active, setActive, choose, dismiss, openMenu, onKeyDown };
}

// Whether an event's target is in the composer the menu is anchored to.
const insideAnchor = (t: EventTarget | null) => t instanceof Element && t.closest("[data-slash-anchor]") !== null;

/** The command's name with the letters that matched what's typed picked out. */
export function HighlightedName({ name, query }: { name: string; query: string }) {
  const hit = new Set(matchedLetters(name, query) ?? []);
  return (
    <>
      /
      {[...name].map((ch, i) =>
        hit.has(i) ? (
          <span key={i} className="font-semibold text-primary" data-slash-match="">
            {ch}
          </span>
        ) : (
          <Fragment key={i}>{ch}</Fragment>
        ),
      )}
    </>
  );
}

/** The popover, anchored to `children` (the composer's box) and opening above it. */
export function SlashCommandPopover({ menu, children }: { menu: SlashMenu; children: ReactNode }) {
  const { open, query, items, active, setActive, choose, dismiss } = menu;
  const groups = groupCommands(items);
  return (
    <Popover open={open} onOpenChange={(o) => !o && dismiss()}>
      <PopoverAnchor asChild data-slash-anchor="">
        {children}
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        // Focus stays in the composer: the keys there move the selection.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        // The composer is "outside" the popover, but typing in it, clicking it or its "/" button, or focus
        // returning to it must keep the menu open (it closed the moment "/" was typed). Anywhere else closes it.
        onInteractOutside={(e) => {
          if (insideAnchor(e.target)) e.preventDefault();
        }}
        onFocusOutside={(e) => {
          if (insideAnchor(e.target)) e.preventDefault();
        }}
        onMouseDown={(e) => e.preventDefault()}
        className="w-(--radix-popover-trigger-width) max-w-(--thread-max-width) p-1"
        data-slash-menu
      >
        <Command
          shouldFilter={false}
          value={items[active]?.name ?? ""}
          onValueChange={(v) => {
            const i = items.findIndex((c) => c.name === v);
            if (i >= 0) setActive(i);
          }}
          className="bg-transparent"
          label="Commands"
        >
          <CommandList className="max-h-72 overflow-y-auto" data-slash-list>
            {!items.length && (
              <p className="px-3 py-4 text-center text-sm text-muted-foreground" data-slash-empty>
                {noMatch(query)}
              </p>
            )}
            {groups.map((g) => {
              const rows = g.commands.map((c) => (
                <CommandItem key={c.name} value={c.name} onSelect={() => choose(c)} className="gap-2" data-slash-command={c.name}>
                  <span className="shrink-0 font-mono text-sm" data-slash-name>
                    <HighlightedName name={c.name} query={query} />
                  </span>{" "}
                  {c.argHint ? (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground/80" data-slash-hint>
                      {c.argHint}
                    </span>
                  ) : null}
                  {c.argHint ? " " : null}
                  <span className="min-w-0 truncate text-muted-foreground" data-slash-description>
                    {c.description}
                  </span>
                </CommandItem>
              ));
              return g.group ? (
                <CommandGroup key={g.group} heading={g.group} data-slash-group={g.group}>
                  {rows}
                </CommandGroup>
              ) : (
                <Fragment key="ungrouped">{rows}</Fragment>
              );
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
