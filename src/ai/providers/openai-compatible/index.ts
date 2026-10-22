import { openAiChat } from "../../openai-chat.js";
import type { AiProviderModule } from "../../provider.js";

export const provider: AiProviderModule = {
  kind: "openai-compatible",
  label: "OpenAI-compatible / local",
  order: 40,
  description: "Any OpenAI-compatible server: OpenRouter, or a local Ollama, LM Studio or vLLM. Needs its address.",
  defaultModel: "qwen2.5-coder:32b",
  address: "required",
  needsKey: false,
  keyHint: "Optional: local servers (Ollama, LM Studio, vLLM) usually need none; OpenRouter and others do.",
  maxOutputTokens: true,
  // Sent as reasoning_effort, which OpenRouter, Ollama and vLLM take for their reasoning models.
  reasoning: ["low", "medium", "high"],
  // Local servers differ in JSON mode support, so they get the prompt's instruction only.
  complete: (r, fetchImpl) => openAiChat(r, fetchImpl, { preset: "", jsonMode: false, tokenField: "max_tokens", temperature: true, reasoningEffort: true }),
};
