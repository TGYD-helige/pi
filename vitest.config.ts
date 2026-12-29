import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  // Unit CI builds only pi-shared. Exercise the public authorization entry from source.
  resolve: {
    alias: {
      "@amaster.ai/pi-security/authorization": fileURLToPath(new URL("./packages/pi-security/src/authorization.ts", import.meta.url)),
    },
  },
  test: {
    // Embedded Mem0 reads this at import time, including in test subprocesses.
    env: { MEM0_TELEMETRY: "false" },
    exclude: [...configDefaults.exclude, "packages/*/dist/**"],
  },
});
