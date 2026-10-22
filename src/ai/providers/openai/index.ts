import { openAiChat } from "../../openai-chat.js";
import type { AiProviderModule } from "../../provider.js";

const PRESET = "https://api.openai.com/v1";

export const provider: AiProviderModule = {
  kind: "openai",
  label: "ChatGPT (OpenAI API)",
  order: 20,
  description: "OpenAI's API (ChatGPT models). Needs an API key.",
  defaultModel: "gpt-5",
  address: { preset: PRESET },
  needsKey: true,
  keyHint: "An OpenAI API key (sk-…).",
  maxOutputTokens: true,
  reasoning: ["low", "medium", "high"],
  // OpenAI's current models take max_completion_tokens and only their default temperature.
  complete: (r, fetchImpl) => openAiChat(r, fetchImpl, { preset: PRESET, jsonMode: true, tokenField: "max_completion_tokens", temperature: false, reasoningEffort: true }),
};
