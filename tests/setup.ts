import { openAiChat } from "../src/ai/openai-chat.js";
import { installProvider, providerModule } from "../src/ai/registry.js";

/**
 * A fake HTTP API provider for the tests that are about ReviewBot, not about one provider: they do
 * not depend on which folders src/ai/providers/ holds. It speaks the OpenAI chat format, so the
 * tests answer with that shape.
 */
export const TEST_API = "https://api.test.invalid/v1";

if (!providerModule("test-api")) {
  installProvider({
    kind: "test-api",
    label: "Test API",
    order: 1000,
    description: "A fake HTTP API for the tests.",
    defaultModel: "test-model",
    address: { preset: TEST_API },
    needsKey: true,
    keyHint: "Any test key.",
    maxOutputTokens: true,
    reasoning: ["low", "high"],
    complete: (r, fetchImpl) => openAiChat(r, fetchImpl, { preset: TEST_API, jsonMode: true, tokenField: "max_completion_tokens", temperature: false, reasoningEffort: true }),
  });
  // Like a local server: no preset address, no key needed.
  installProvider({
    kind: "test-local",
    label: "Test local server",
    order: 1001,
    description: "A fake local server for the tests.",
    defaultModel: "test-model",
    address: "required",
    needsKey: false,
    keyHint: "None needed.",
    maxOutputTokens: true,
    complete: (r, fetchImpl) => openAiChat(r, fetchImpl, { preset: "", jsonMode: false, tokenField: "max_tokens", temperature: true }),
  });
}
