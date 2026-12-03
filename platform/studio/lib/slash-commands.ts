// Slash commands in the studio's chat composers (an app's or a service's builder chat, Earn, the Build page): typing
// "/" at the start of the input lists the chat's commands, grouped (Workflows, Conversation, Help), one row each:
// "/command  <argument>  what it does". Matching is loose: dashes and case don't count, so "/infosec" finds
// /infosec-loop and "/testloop" finds /test-loop. A command either runs an action the chat has (and clears the input)
// or fills the input with a prompt to finish. Pure: the composer's menu (components/assistant-ui/slash-command-menu.tsx)
// and the tests share it.

export const COMMAND_GROUPS = ["Workflows", "Conversation", "Help"] as const;
export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export type SlashCommand = {
  /** Typed after "/": lowercase letters, digits and dashes. */
  name: string;
  description: string;
  /** What it takes after its name, as the menu shows it: "<area>", "[fix]". */
  argHint?: string;
  /** The menu's heading it sits under; ungrouped commands are listed first, without a heading. */
  group?: CommandGroup;
  /** An action: runs, and the input is cleared. Typed with an argument and sent ("/test-loop sign-up"), it gets it. */
  run?: (arg?: string) => void;
  /** A prompt: replaces the input, for the user to finish and send. */
  template?: string;
  /** Shown only to these roles; every role when left out. */
  roles?: readonly string[];
};

/** The commands this user's roles may use. */
export const visibleCommands = (commands: readonly SlashCommand[], roles: readonly string[] = []): SlashCommand[] =>
  commands.filter((c) => !c.roles || c.roles.some((r) => roles.includes(r)));

/** What's typed after "/" when the input is a command being typed (no space yet); null otherwise. */
export const slashQuery = (text: string): string | null => {
  const m = /^\/(\S*)$/.exec(text);
  return m ? m[1] : null;
};

/** A whole command typed with its argument ("/test-loop sign-up"): the command and the rest; null when it isn't one. */
export function typedCommand(commands: readonly SlashCommand[], text: string): { command: SlashCommand; arg: string } | null {
  const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const command = commands.find((c) => c.name === m[1]);
  return command && command.run ? { command, arg: (m[2] ?? "").trim() } : null;
}

// Dashes, spaces and case don't count.
const fold = (s: string) => s.toLowerCase().replace(/[-_\s]/g, "");

/**
 * Where the typed letters are in a command's name (indexes into the name, for highlighting): first as one run
 * (dashes skipped), else in order with gaps; null when they aren't all there.
 */
export function matchedLetters(name: string, query: string): number[] | null {
  const q = fold(query);
  if (!q) return [];
  const lower = name.toLowerCase();
  // The name's letters without its dashes, each with where it is in the name.
  const at: number[] = [];
  for (let i = 0; i < lower.length; i++) if (!/[-_\s]/.test(lower[i])) at.push(i);
  const letters = at.map((i) => lower[i]).join("");
  const run = letters.indexOf(q);
  if (run >= 0) return at.slice(run, run + q.length);
  const out: number[] = [];
  let j = 0;
  for (let i = 0; i < letters.length && j < q.length; i++) if (letters[i] === q[j]) out.push(at[i]), j++;
  return j === q.length ? out : null;
}

/**
 * Commands matching what's typed, best first: the name starting with it, then containing it as one run, then a
 * description word starting with it, then the name's letters in order. Dashes and case never count.
 */
export function matchCommands(commands: readonly SlashCommand[], query: string): SlashCommand[] {
  const q = fold(query);
  if (!q) return [...commands];
  const rank = (c: SlashCommand) => {
    const n = fold(c.name);
    if (n.startsWith(q)) return 0;
    if (n.includes(q)) return 1;
    if (c.description.toLowerCase().split(/[^a-z0-9&$]+/).some((w) => w.startsWith(q))) return 2;
    return matchedLetters(c.name, query) ? 3 : null;
  };
  return commands
    .map((c, i) => ({ c, i, r: rank(c) }))
    .filter((x): x is { c: SlashCommand; i: number; r: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.c);
}

/**
 * The matches laid out as the menu shows them, each group under its heading: the groups in the order their best
 * match comes (so the best match is always first), each keeping its rank order. With nothing typed, that is the
 * chat's own order: ungrouped commands, then Workflows, Conversation and Help.
 */
export function groupCommands(commands: readonly SlashCommand[]): { group: CommandGroup | null; commands: SlashCommand[] }[] {
  const out: { group: CommandGroup | null; commands: SlashCommand[] }[] = [];
  for (const c of commands) {
    const g = c.group ?? null;
    const at = out.find((x) => x.group === g);
    if (at) at.commands.push(c);
    else out.push({ group: g, commands: [c] });
  }
  return out;
}

/** The empty menu's words. */
export const noMatch = (query: string) => `No commands match "/${query}"`;
