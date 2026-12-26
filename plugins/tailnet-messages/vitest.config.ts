import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    silent: "passed-only",
    include: ["test/*.test.ts", "test/*.test.tsx"],
    exclude: ["node_modules/**", "dist/**"],
  },
});
