import { openAiChat } from "../../openai-chat.js";
import type { AiProviderModule } from "../../provider.js";

const PRESET = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";

export const provider: AiProviderModule = {
  kind: "qwen",
  label: "Qwen (Alibaba Cloud)",
  order: 30,
  description: "Qwen models on Alibaba Cloud DashScope (OpenAI-compatible API). Needs an API key.",
  defaultModel: "qwen-max",
  address: { preset: PRESET },
  needsKey: true,
  keyHint: "A DashScope API key. For the China region, set the address to https://dashscope.aliyuncs.com/compatible-mode/v1.",
  maxOutputTokens: true,
  complete: (r, fetchImpl) => openAiChat(r, fetchImpl, { preset: PRESET, jsonMode: true, tokenField: "max_tokens", temperature: true }),
};
