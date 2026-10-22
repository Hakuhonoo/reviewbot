import { addressOf, apiFailure, type AiProviderModule } from "../../provider.js";

const PRESET = "https://generativelanguage.googleapis.com";
/**
 * Thinking tokens per level. They count toward maxOutputTokens, so the budget is at most half of it:
 * the rest is left for the answer, which would otherwise be cut off and the batch not reviewed.
 */
const THINKING_BUDGET = { low: 1024, medium: 8192, high: 24576 } as const;

export function thinkingBudget(reasoning: string, maxOutputTokens: number): number | undefined {
  const budget = THINKING_BUDGET[reasoning as keyof typeof THINKING_BUDGET];
  return budget === undefined ? undefined : Math.min(budget, Math.floor(maxOutputTokens / 2));
}

export const provider: AiProviderModule = {
  kind: "gemini",
  label: "Google Gemini",
  order: 50,
  description: "Google's Gemini models (AI Studio API). Needs an API key.",
  defaultModel: "gemini-2.5-pro",
  address: { preset: PRESET },
  needsKey: true,
  keyHint: "A Gemini API key from Google AI Studio.",
  maxOutputTokens: true,
  reasoning: ["low", "medium", "high"],
  async complete(r, fetchImpl) {
    // The key goes in a header, never in the URL (URLs end up in logs).
    const res = await fetchImpl(`${addressOf(r.provider, provider)}/v1beta/models/${encodeURIComponent(r.model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": r.key ?? "" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: r.system }] },
        contents: [{ role: "user", parts: [{ text: r.user }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: r.provider.maxOutputTokens,
          responseMimeType: "application/json",
          ...(r.provider.reasoning ? { thinkingConfig: { thinkingBudget: thinkingBudget(r.provider.reasoning, r.provider.maxOutputTokens) } } : {}),
        },
      }),
      signal: r.signal,
    });
    if (!res.ok) throw await apiFailure(res, r.provider.name);
    const data = JSON.parse(await res.text()) as { candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[] };
    const candidate = data.candidates?.[0];
    const text = (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    const finishReason = candidate?.finishReason ?? "unknown";
    return { text, complete: finishReason === "STOP", finishReason };
  },
};
