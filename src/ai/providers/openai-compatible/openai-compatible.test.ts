import { describe, expect, it } from "vitest";
import { aiProviderSchema, parseConfig } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";

describe("OpenAI-compatible provider module", () => {
  it("a local server: its own address, no key, no JSON mode", async () => {
    const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl: Fetch = async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }) };
    };
    const local = aiProviderSchema.parse({ id: "local", name: "Ollama", kind: "openai-compatible", model: "qwen2.5-coder", baseUrl: "http://ollama:11434/v1/" });
    const answer = await complete({ provider: local, model: "qwen2.5-coder", system: "s", user: "u" }, fetchImpl);
    expect(requests[0].url).toBe("http://ollama:11434/v1/chat/completions");
    expect(requests[0].headers.authorization).toBeUndefined();
    expect(requests[0].body.response_format).toBeUndefined();
    expect(answer.complete).toBe(true);
  });

  it("needs its address", () => {
    const local = { id: "local", name: "Ollama", kind: "openai-compatible", model: "qwen2.5-coder" };
    expect(() => parseConfig({ settings: { aiProviders: [local], defaultAiProvider: "local" } })).toThrow(/needs its address/);
  });
});
