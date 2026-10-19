import { addressOf, apiFailure, type AiProviderModule } from "../../provider.js";

const PRESET = "https://api.anthropic.com";

export const provider: AiProviderModule = {
  kind: "anthropic",
  label: "Anthropic API",
  order: 10,
  description: "Claude models through Anthropic's API. Needs an API key.",
  defaultModel: "claude-opus-5-5",
  address: { preset: PRESET },
  needsKey: true,
  keyHint: "An Anthropic API key (sk-ant-…).",
  maxOutputTokens: true,
  starter: { id: "anthropic", name: "Anthropic", model: "claude-opus-5-5" },
  async complete(r, fetchImpl) {
    const res = await fetchImpl(`${addressOf(r.provider, provider)}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": r.key ?? "", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: r.model, max_tokens: r.provider.maxOutputTokens, temperature: 0, system: r.system, messages: [{ role: "user", content: r.user }] }),
      signal: r.signal,
    });
    if (!res.ok) throw await apiFailure(res, r.provider.name);
    const data = JSON.parse(await res.text()) as { content?: { type: string; text?: string }[]; stop_reason?: string };
    const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const finishReason = data.stop_reason ?? "unknown";
    return { text, complete: finishReason === "end_turn" || finishReason === "stop_sequence", finishReason };
  },
};
