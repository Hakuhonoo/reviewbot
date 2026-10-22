import { describe, expect, it } from "vitest";
import { aiProviderSchema } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";

describe("Anthropic provider module", () => {
  it("the key in a header; an answer cut by the limit is incomplete", async () => {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: Fetch = async (url, init) => {
      requests.push({ url, headers: init.headers });
      return { ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: "text", text: "{}" }], stop_reason: "max_tokens" }) };
    };
    const provider = aiProviderSchema.parse({ id: "anthropic", name: "Anthropic", kind: "anthropic", model: "claude-x" });
    const answer = await complete({ provider, key: "sk-ant", model: "claude-x", system: "s", user: "u" }, fetchImpl);
    expect(requests[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[0].headers["x-api-key"]).toBe("sk-ant");
    expect(answer.complete).toBe(false);
  });

  it("the reasoning level is the effort; no temperature, which current models reject", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: "text", text: "{}" }], stop_reason: "end_turn" }) };
    };
    const provider = aiProviderSchema.parse({ id: "anthropic", name: "Anthropic", kind: "anthropic", model: "claude-x", reasoning: "xhigh" });
    await complete({ provider, key: "k", model: "claude-x", system: "s", user: "u" }, fetchImpl);
    await complete({ provider: { ...provider, reasoning: "" }, key: "k", model: "claude-x", system: "s", user: "u" }, fetchImpl);
    expect(bodies[0]).toMatchObject({ output_config: { effort: "xhigh" } });
    expect(bodies[0].temperature).toBeUndefined();
    expect(bodies[1].output_config).toBeUndefined();
  });
});
