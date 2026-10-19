import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each AI provider folder carries its own tests (src/ai/providers/<kind>/*.test.ts).
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    environment: "node",
  },
});
