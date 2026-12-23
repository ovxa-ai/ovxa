import { defineConfig } from "@playwright/test";

const executablePath = process.env["OVXA_CHROMIUM_PATH"];

export default defineConfig({
  testDir: ".",
  outputDir: "../../test-results",
  timeout: 120_000,
  retries: 0,
  workers: 2,
  fullyParallel: true,
  reporter: process.env["CI"]
    ? [["list"], ["html", { open: "never", outputFolder: "../../playwright-report" }]]
    : "list",
  use: {
    baseURL: process.env["OVXA_DASHBOARD_URL"] ?? "http://localhost:3000",
    screenshot: "only-on-failure",
    ...(executablePath && { launchOptions: { executablePath } }),
  },
});
