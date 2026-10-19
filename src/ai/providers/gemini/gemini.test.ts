import { describe, expect, it } from "vitest";
import { aiProviderSchema } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";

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
});
