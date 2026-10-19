import { addressOf, apiFailure, type AiProviderModule } from "../../provider.js";

const PRESET = "https://generativelanguage.googleapis.com";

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
  async complete(r, fetchImpl) {
    // The key goes in a header, never in the URL (URLs end up in logs).
    const res = await fetchImpl(`${addressOf(r.provider, provider)}/v1beta/models/${encodeURIComponent(r.model)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": r.key ?? "" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: r.system }] },
        contents: [{ role: "user", parts: [{ text: r.user }] }],
        generationConfig: { temperature: 0, maxOutputTokens: r.provider.maxOutputTokens, responseMimeType: "application/json" },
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
