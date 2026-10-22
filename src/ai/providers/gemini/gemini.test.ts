import { describe, expect, it } from "vitest";
import { aiProviderSchema } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";
import { thinkingBudget } from "./index.js";

describe("Gemini provider module", () => {
  it("the key in a header, never in the address", async () => {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl: Fetch = async (url, init) => {
      requests.push({ url, headers: init.headers });
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }] }) };
    };
    const provider = aiProviderSchema.parse({ id: "gemini", name: "Gemini", kind: "gemini", model: "gemini-x" });
    const answer = await complete({ provider, key: "AIza-key", model: "gemini-x", system: "s", user: "u" }, fetchImpl);
    expect(requests[0].url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent");
    expect(requests[0].url).not.toContain("AIza-key");
    expect(requests[0].headers["x-goog-api-key"]).toBe("AIza-key");
    expect(answer.complete).toBe(true);
  });

  it("the thinking budget leaves at least half of the answer limit for the answer", () => {
    expect(thinkingBudget("high", 8192)).toBe(4096);
    expect(thinkingBudget("medium", 8192)).toBe(4096);
    expect(thinkingBudget("low", 8192)).toBe(1024);
    expect(thinkingBudget("high", 65536)).toBe(24576);
    expect(thinkingBudget("", 8192)).toBeUndefined();
  });

  it("the reasoning level is a thinking budget", async () => {
    const bodies: { generationConfig: Record<string, unknown> }[] = [];
    const fetchImpl: Fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body) as { generationConfig: Record<string, unknown> });
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }] }) };
    };
    const provider = aiProviderSchema.parse({ id: "gemini", name: "Gemini", kind: "gemini", model: "gemini-x", reasoning: "low" });
    await complete({ provider, key: "k", model: "gemini-x", system: "s", user: "u" }, fetchImpl);
    await complete({ provider: { ...provider, reasoning: "" }, key: "k", model: "gemini-x", system: "s", user: "u" }, fetchImpl);
    expect(bodies[0].generationConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    expect(bodies[1].generationConfig.thinkingConfig).toBeUndefined();
  });
});
