import { describe, expect, it } from "vitest";
import { aiProviderSchema } from "../../../config/schema.js";
import type { Fetch } from "../../provider.js";
import { complete } from "../../registry.js";

/** A fake OpenAI API: records the request, answers with `finish`. */
function fakeApi(finish: string) {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: finish }] }) };
  };
  return { fetchImpl, requests };
}

describe("OpenAI provider module", () => {
  it("bearer key, JSON mode, max_completion_tokens; an answer cut by the limit is incomplete", async () => {
    const api = fakeApi("length");
    const provider = aiProviderSchema.parse({ id: "gpt", name: "ChatGPT", kind: "openai", model: "gpt-test" });
    const answer = await complete({ provider, key: "sk-k", model: "gpt-test", system: "s", user: "u" }, api.fetchImpl);
    expect(api.requests[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(api.requests[0].headers.authorization).toBe("Bearer sk-k");
    expect(api.requests[0].body).toMatchObject({ model: "gpt-test", response_format: { type: "json_object" }, max_completion_tokens: 8192 });
    expect(api.requests[0].body.temperature).toBeUndefined();
    expect(answer.complete).toBe(false);
  });

  it("the reasoning level is reasoning_effort", async () => {
    const api = fakeApi("stop");
    const provider = aiProviderSchema.parse({ id: "gpt", name: "ChatGPT", kind: "openai", model: "gpt-test", reasoning: "medium" });
    await complete({ provider, key: "sk-k", model: "gpt-test", system: "s", user: "u" }, api.fetchImpl);
    expect(api.requests[0].body.reasoning_effort).toBe("medium");
  });
});
