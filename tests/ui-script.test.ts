import { readFileSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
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

  it("parses: no name is declared twice at the top level (two changes merged cleanly can still each add one)", () => {
    expect(() => new Script(source, { filename: "app.js" })).not.toThrow();
  });

  it("adds to a loaded log tail only the bytes of live output the tail does not hold", () => {
    const code = source.match(/const utf8 = [^\r\n]*\r?\n[\s\S]*?\nfunction afterBytes[\s\S]*?\n}\r?\n/);
    expect(code).not.toBeNull();
    const afterBytes = new Script(`${code![0]}; afterBytes`).runInNewContext({ TextEncoder, TextDecoder }) as (text: string, skip: number) => string;
    expect(afterBytes("ok\n", 0)).toBe("ok\n");
    expect(afterBytes("ok\n", -5)).toBe("ok\n");
    expect(afterBytes("ok\nok\n", 3)).toBe("ok\n");
    expect(afterBytes("ok\n", 3)).toBe("");
    expect(afterBytes("ok\n", 10)).toBe("");
    expect(afterBytes("é\nx", 3)).toBe("x");
  });

  it("never hands replaceChildren a null or false: the DOM shows it as the text \"null\" (h() skips them, it does not)", () => {
    const args = replaceChildrenArgs(source);
    expect(args.length).toBeGreaterThan(10);
    const bad = args.filter((a) => /:\s*(null|false|undefined)$/.test(a.arg) || /^(null|false|undefined)$/.test(a.arg));
    expect(bad.map((a) => `line ${a.line}: ${a.arg.slice(-80)}`)).toEqual([]);
  });
});
