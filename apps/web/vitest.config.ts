import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    // Integration tests share one database, so run files one after another.
    fileParallelism: false,
    testTimeout: 20000,
  },
});
