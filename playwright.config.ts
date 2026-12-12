import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "test",
  testMatch: "*.spec.ts",
  workers: 1,
  timeout: 90_000,
  // Suites tagged @claude talk to the real model; run them on purpose with `npm run test:claude`.
  grepInvert: process.argv.some((a) => a.includes("@claude")) ? undefined : /@claude/,
  reporter: "list",
});
