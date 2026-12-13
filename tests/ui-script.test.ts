import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** The top-level arguments of every `replaceChildren(...)` call in the UI script. */
function replaceChildrenArgs(source: string): { line: number; arg: string }[] {
  const found: { line: number; arg: string }[] = [];
  for (const m of source.matchAll(/replaceChildren\(/g)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let from = start;
    let quote = "";
    for (let i = start; i < source.length && depth; i++) {
      const c = source[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) depth--;
      if ((c === "," && depth === 1) || depth === 0) {
        found.push({ line: source.slice(0, from).split("\n").length, arg: source.slice(from, i).trim() });
        from = i + 1;
      }
    }
  }
  return found;
}

describe("the UI script", () => {
  const source = readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

  it("never hands replaceChildren a null or false: the DOM shows it as the text \"null\" (h() skips them, it does not)", () => {
    const args = replaceChildrenArgs(source);
    expect(args.length).toBeGreaterThan(10);
    const bad = args.filter((a) => /:\s*(null|false|undefined)$/.test(a.arg) || /^(null|false|undefined)$/.test(a.arg));
    expect(bad.map((a) => `line ${a.line}: ${a.arg.slice(-80)}`)).toEqual([]);
  });
});
