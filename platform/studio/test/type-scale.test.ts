import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The type and icon scale (docs/reference/studio.md, "Type and icon sizes"): text is one of Tailwind's sizes, never
// a pixel or rem size of its own (so never under 12px either), and the shared components' icons are 16px, or 14px
// and 12px beside small text, never larger than the 20px the scale keeps for empty states.
const root = process.cwd();
const files = (dir: string): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return files(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
const source = (file: string) => readFileSync(join(root, file), "utf8");
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

describe("the type scale", () => {
  it("no component or page sets a font size in px or rem of its own", () => {
    const found: string[] = [];
    for (const file of [...files("components"), ...files("app")]) {
      const text = source(file);
      for (const m of text.matchAll(/\btext-\[\d+(?:\.\d+)?(?:px|rem)\]/g)) found.push(`${relative(root, join(root, file))}:${lineOf(text, m.index!)} ${m[0]}`);
    }
    expect(found).toEqual([]);
  });

  it("the shared components size their icons within the scale", () => {
    const shared = [...files("components/ui"), "components/admin-kit.tsx"];
    const found: string[] = [];
    // Rules that size every icon inside (Button's [&_svg:not([class*='size-'])]:size-4, a badge's [&>svg]:size-3).
    const rule = /\[&[_>]svg[^\]]*\]:(?:size|h|w)-(\d+(?:\.\d+)?)/g;
    for (const file of shared) {
      const text = source(file);
      // An icon component's own class (<XIcon className="size-4" />): the names the file imports from lucide or tabler.
      const names = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](?:lucide-react|@tabler\/icons-react)["']/g)].flatMap((m) => m[1].split(",").map((n) => n.trim().split(/\s+as\s+/).pop()!).filter(Boolean));
      const icon = names.length ? new RegExp(`<(?:${names.join("|")})\\b[^>]*?className=(?:"|'|\\{cn\\(\\s*")([^"']*)`, "g") : /$^/g;
      for (const m of text.matchAll(rule)) if (Number(m[1]) > 4) found.push(`${file}:${lineOf(text, m.index!)} ${m[0]}`);
      for (const m of text.matchAll(icon)) {
        for (const s of m[1].matchAll(/(?:^|\s)(?:size|h|w)-(\d+(?:\.\d+)?)(?=\s|$)/g)) if (Number(s[1]) > 5) found.push(`${file}:${lineOf(text, m.index!)} ${m[0].slice(0, 80)}`);
        if (/(?:^|\s)h-\d/.test(m[1]) && /(?:^|\s)w-\d/.test(m[1])) found.push(`${file}:${lineOf(text, m.index!)} h-* w-* (size-* instead)`);
      }
    }
    expect(found).toEqual([]);
  });
});
