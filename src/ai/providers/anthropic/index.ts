import { addressOf, apiFailure, type AiProviderModule } from "../../provider.js";

const PRESET = "https://api.anthropic.com";

export const provider: AiProviderModule = {
  kind: "anthropic",
  label: "Anthropic API",
  order: 10,
  description: "Claude models through Anthropic's API. Needs an API key.",
  defaultModel: "claude-sonnet-5-5",
  address: { preset: PRESET },
  needsKey: true,
  keyHint: "An Anthropic API key (sk-ant-…).",
  maxOutputTokens: true,
  reasoning: ["low", "medium", "high", "xhigh", "max"],
  starter: { id: "anthropic", name: "Anthropic", model: "claude-sonnet-5-5", reasoning: "high" },
  async complete(r, fetchImpl) {
    const res = await fetchImpl(`${addressOf(r.provider, provider)}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": r.key ?? "", "anthropic-version": "2023-06-01" },
      // No temperature: current Claude models reject one. The effort sets how hard the model thinks.
      body: JSON.stringify({
        model: r.model,
        max_tokens: r.provider.maxOutputTokens,
        system: r.system,
        messages: [{ role: "user", content: r.user }],
        ...(r.provider.reasoning ? { output_config: { effort: r.provider.reasoning } } : {}),
      }),
      signal: r.signal,
    });
    if (!res.ok) throw await apiFailure(res, r.provider.name);
    const data = JSON.parse(await res.text()) as { content?: { type: string; text?: string }[]; stop_reason?: string };
    const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const finishReason = data.stop_reason ?? "unknown";
    return { text, complete: finishReason === "end_turn" || finishReason === "stop_sequence", finishReason };
  },
};
