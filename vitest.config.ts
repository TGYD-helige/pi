import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Embedded Mem0 reads this at import time, including in test subprocesses.
    env: { MEM0_TELEMETRY: "false" },
    exclude: [...configDefaults.exclude, "packages/*/dist/**"],
  },
});
