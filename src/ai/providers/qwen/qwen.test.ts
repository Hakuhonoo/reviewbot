import { describe, expect, it } from "vitest";
import { aiProviderSchema } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";

describe("Qwen provider module", () => {
  it("uses its preset address, max_tokens and temperature 0", async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl: Fetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }) };
    };
    const provider = aiProviderSchema.parse({ id: "qwen", name: "Qwen", kind: "qwen", model: "qwen-max" });
    const answer = await complete({ provider, key: "k", model: "qwen-max", system: "s", user: "u" }, fetchImpl);
    expect(requests[0].url).toBe("https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(requests[0].body).toMatchObject({ max_tokens: 8192, temperature: 0, response_format: { type: "json_object" } });
    expect(answer.complete).toBe(true);
  });
});
