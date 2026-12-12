import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, statSync } from "node:fs";

const common = { bundle: true, sourcemap: true, logLevel: "info" };
mkdirSync("dist/ui", { recursive: true });
await Promise.all([
  build({ ...common, entryPoints: ["src/main/main.ts"], outfile: "dist/main.mjs", platform: "node", format: "esm", external: ["electron", "@anthropic-ai/claude-agent-sdk", "zod"] }),
  build({ ...common, entryPoints: ["src/preload.ts"], outfile: "dist/preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/ui/ui.ts"], outfile: "dist/ui/ui.js", platform: "browser", format: "iife" }),
]);
for (const f of ["index.html", "ui.css", "blocked.html"]) cpSync(`src/ui/${f}`, `dist/ui/${f}`);

// The guard is a small native helper, built with a compiler the system already has.
if (process.platform === "win32") {
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "guard/build.ps1"], { stdio: "inherit" });
} else if (process.platform === "darwin") {
  const src = "guard/Guard.swift";
  const out = "guard/bin/focus-guard";
  // Skipped when up to date, so a build while a session is locked leaves the running guard alone.
  if (!existsSync(out) || statSync(out).mtimeMs < statSync(src).mtimeMs) {
    mkdirSync("guard/bin", { recursive: true });
    try {
      execFileSync("swiftc", ["-O", "-swift-version", "5", "-o", out, src], { stdio: "inherit" });
    } catch (e) {
      throw new Error("The guard could not be built. It needs Apple's command line tools: xcode-select --install", { cause: e });
    }
  }
} else {
  console.warn(`No guard for ${process.platform}: only the Focus window itself will be locked.`);
}
