import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => JSON.parse(readFileSync(path.join(process.cwd(), file), "utf8"));

describe("agent plugins", () => {
  const plugin = "plugins/reviewbot";

  it("lists the one plugin folder in both marketplaces", () => {
    const claude = read(".claude-plugin/marketplace.json");
    const codex = read(".agents/plugins/marketplace.json");
    expect(claude.plugins.map((p: { name: string; source: string }) => [p.name, p.source])).toEqual([["reviewbot", `./${plugin}`]]);
    expect(codex.plugins).toEqual([expect.objectContaining({ name: "reviewbot", source: { source: "local", path: `./${plugin}` } })]);
    // Codex requires the policy and the category on every entry.
    expect(codex.plugins[0].policy).toEqual({ installation: expect.any(String), authentication: expect.any(String) });
    expect(codex.plugins[0].category).toEqual(expect.any(String));
  });

  it("gives Codex the shared skill and none of the Claude Code plugin's MCP servers", () => {
    const manifest = read(`${plugin}/.codex-plugin/plugin.json`);
    expect(manifest.name).toBe("reviewbot");
    // Codex caches an installed plugin by its version.
    expect(manifest.version).toBe(read("package.json").version);
    expect(existsSync(path.join(plugin, manifest.skills, "reviewbot", "SKILL.md"))).toBe(true);
    // Without its own mcpServers file Codex would read .mcp.json, whose ${user_config.*} only Claude Code fills in.
    expect(manifest.mcpServers).not.toBe("./.mcp.json");
    expect(read(path.join(plugin, manifest.mcpServers))).toEqual({ mcpServers: {} });
    expect(manifest.interface.defaultPrompt.length).toBeLessThanOrEqual(3);
  });

  it("tells the agent how each client connects the server", () => {
    const skill = readFileSync(path.join(plugin, "skills/reviewbot/SKILL.md"), "utf8");
    expect(skill).toContain("Configure options");
    expect(skill).toContain("--bearer-token-env-var REVIEWBOT_TOKEN");
  });
});
