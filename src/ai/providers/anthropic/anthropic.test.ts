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
});
