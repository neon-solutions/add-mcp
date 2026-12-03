// Loaded first: points HOME and every agent home variable at a temp directory
// before any worker starts, so mutants that turn project installs into global
// ones cannot reach the real configs. The setup file fences each worker's writes.
import "./tests/home-sandbox.mjs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*oracle*.test.ts"],
    setupFiles: ["tests/home-sandbox.mjs"],
  },
});
