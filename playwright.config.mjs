import { defineConfig } from "@playwright/test";

if (process.platform !== "linux" && !process.argv.includes("--list")) {
  throw new Error(
    "Run browser journeys on a hosted Linux runner. Use --list locally to inspect the suite without launching a browser.",
  );
}

const target = process.env.BROWSER_TARGET_URL;

export default defineConfig({
  testDir: "./e2e",
  outputDir: "output/playwright/results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [
    ["list"],
    ["json", { outputFile: "output/playwright/results.json" }],
    ["html", { outputFolder: "output/playwright/report", open: "never" }],
  ],
  use: {
    browserName: "chromium",
    baseURL: target || "http://127.0.0.1:3100/us/marriage",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
  },
  projects: [
    { name: "desktop", use: { viewport: { width: 1440, height: 1000 } } },
    {
      name: "mobile",
      use: {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: target
    ? undefined
    : {
        command: "node scripts/stage-standalone.mjs && node .next/standalone/server.js",
        env: { HOSTNAME: "127.0.0.1", PORT: "3100" },
        url: "http://127.0.0.1:3100/us/marriage",
        reuseExistingServer: false,
        timeout: 120_000,
      },
});
