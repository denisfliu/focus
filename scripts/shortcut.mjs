// Adds a "Focus" entry where the system keeps its programs, which opens the app without a terminal:
// the Start Menu on Windows, ~/Applications on macOS (Spotlight and Launchpad find it there).
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");

if (process.platform === "win32") {
  execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "scripts", "shortcut.ps1")], { stdio: "inherit" });
} else if (process.platform === "darwin") {
  const electron = path.join(root, "node_modules", "electron", "dist", "Electron.app");
  if (!existsSync(electron)) throw new Error("Run npm install first.");
  const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  const app = path.join(homedir(), "Applications", "Focus.app");
  mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(
    path.join(app, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Focus</string>
  <key>CFBundleIdentifier</key><string>local.focus.launcher</string>
  <key>CFBundleExecutable</key><string>Focus</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`,
  );
  // Electron is opened as an app in its own right, so the Accessibility permission the guard needs is asked for under its name.
  const script = path.join(app, "Contents", "MacOS", "Focus");
  writeFileSync(script, `#!/bin/sh\nexec /usr/bin/open -n -a ${quote(electron)} --args ${quote(root)}\n`);
  chmodSync(script, 0o755);
  console.log(`Created ${app}`);
} else {
  throw new Error(`No launcher is set up for ${process.platform}.`);
}
