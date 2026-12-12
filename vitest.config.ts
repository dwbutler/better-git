import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The tests exercise pure logic; Obsidian's runtime API is a stub.
      // View behavior is covered by manual testing, as in the plugin's
      // upstream repository.
      obsidian: resolve(__dirname, "tests/mocks/obsidian.ts"),
      // `electron` is supplied by the host at runtime and is not a
      // package dependency; the stub carries only the `shell` shape.
      electron: resolve(__dirname, "tests/mocks/electron.ts")
    }
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    environment: "node"
  }
});
