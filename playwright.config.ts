import { defineConfig, devices } from "@playwright/test";

// Run through `npm run test:e2e`: scripts/e2e.ts owns the throwaway daemon and passes it to the
// workers in PASEO_E2E_STATE. There is deliberately no globalSetup.
const CI = !!process.env.CI;
const LIST = process.argv.includes("--list");
if (!LIST && !process.env.PASEO_E2E_STATE) {
  throw new Error("Run E2E tests with npm run test:e2e");
}

export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.e2e.ts",
  // Tests share one daemon and commands folder. The project cap also holds when --workers/-j is passed,
  // which overrides only the top-level value.
  workers: 1,
  projects: [{ name: "chromium", workers: 1 }],
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  timeout: 60_000,
  globalTimeout: CI ? 15 * 60_000 : 0,
  expect: { timeout: 15_000 },
  reporter: !LIST && CI ? [["github"], ["html", { open: "never" }], ["list"]] : [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    // Passing runs skip trace recording to save CPU/disk; pass `--trace retain-on-failure` locally
    // (or in CI) when investigating a first-attempt flake.
    trace: CI ? "on-first-retry" : "off",
    screenshot: "only-on-failure",
  },
});
