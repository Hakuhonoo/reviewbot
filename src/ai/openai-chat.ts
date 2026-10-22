import { addressOf, apiFailure, type ApiRequest, type Completion, type Fetch } from "./provider.js";

/**
 * The OpenAI chat completions API, shared by the providers that speak it (openai, qwen,
 * openai-compatible): each passes the address preset of its kind and the options its servers take.
 */
export async function openAiChat(
  r: ApiRequest,
  fetchImpl: Fetch,
  options: { preset: string; jsonMode: boolean; tokenField: "max_completion_tokens" | "max_tokens"; temperature: boolean; reasoningEffort?: boolean }
): Promise<Completion> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (r.key) headers.authorization = `Bearer ${r.key}`;
  const body: Record<string, unknown> = {
    model: r.model,
    messages: [
      { role: "system", content: r.system },
      { role: "user", content: r.user },
    ],
    [options.tokenField]: r.provider.maxOutputTokens,
  };
  if (options.temperature) body.temperature = 0;
  if (options.reasoningEffort && r.provider.reasoning) body.reasoning_effort = r.provider.reasoning;
  if (options.jsonMode) body.response_format = { type: "json_object" };
  const url = addressOf(r.provider, { address: options.preset ? { preset: options.preset } : "required" });
  const res = await fetchImpl(`${url}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: r.signal });
  if (!res.ok) throw await apiFailure(res, r.provider.name);
  const data = JSON.parse(await res.text()) as { choices?: { message?: { content?: string | null }; finish_reason?: string }[] };
  const choice = data.choices?.[0];
  const finishReason = choice?.finish_reason ?? "unknown";
  return { text: choice?.message?.content ?? "", complete: finishReason === "stop", finishReason };
}
