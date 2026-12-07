import { defineConfig, devices } from "@playwright/test";

// Run through `npm run test:e2e`: scripts/e2e.ts owns the throwaway daemon and passes it to the
// workers in PASEO_E2E_STATE. There is deliberately no globalSetup.
const CI = !!process.env.CI;

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  // Tests share one daemon, commands folder, and settings file.
  workers: 1,
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  timeout: 60_000,
  globalTimeout: CI ? 15 * 60_000 : 0,
  expect: { timeout: 15_000 },
  outputDir: "test-results",
  reporter: CI ? [["github"], ["html", { open: "never" }], ["list"]] : [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
});
