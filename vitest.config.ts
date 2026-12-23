import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": join(import.meta.dirname, "apps/dashboard/src") } },
  test: {
    include: ["apps/*/test/**/*.test.ts", "lab/**/test/**/*.test.ts"],
    exclude: ["**/node_modules/**"],
  },
});
