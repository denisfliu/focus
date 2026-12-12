import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AppHost, AppLookup, AppRef } from "./appref";
import { mac } from "./apps-mac";
import { windows } from "./apps-win";
import { log } from "./log";

export type { AppLookup, AppRef } from "./appref";

const host: AppHost = process.platform === "darwin" ? mac : windows;

/**
 * Find a program by the name a person would use ("Anki"), by the name the guard knows it by (an
 * executable name on Windows, a bundle identifier on macOS), or by full path.
 */
export function findApp(query: string): Promise<AppLookup> {
  return host.findApp(query);
}

const lastLaunch = new Map<string, number>();
/** A program is given this long to show a window before it may be started again. */
const RELAUNCH_MS = 60_000;

/**
 * Start a program, at most once a minute whoever asks. Starting a second copy while the first is
 * still opening makes programs like Anki fight over their own files and take minutes to appear.
 */
export function launch(app: AppRef): boolean {
  if (!app.launch) return false;
  const last = lastLaunch.get(app.exe) ?? 0;
  if (Date.now() - last < RELAUNCH_MS) return false;
  lastLaunch.set(app.exe, Date.now());
  log("launch", app.exe);
  if (process.env.FOCUS_TEST === "1") return true;
  host.start(app.launch);
  return true;
}

export function canOpenInNewWindow(app: AppRef): boolean {
  return !!app.path && app.exe in host.newWindow;
}

/** Open a file in a program, starting the program if need be. */
export function openWith(app: AppRef, file: string, newWindow: boolean): void {
  if (!app.path) throw new Error(`${app.name} cannot be handed a file to open.`);
  // This start counts as the app's launch, so nothing starts a second, empty copy beside it.
  lastLaunch.set(app.exe, Date.now());
  log("open", app.exe, path.basename(file), newWindow ? "new window" : "");
  if (process.env.FOCUS_TEST === "1") return;
  host.open(app.path, file, newWindow ? (host.newWindow[app.exe] ?? []) : null);
}

/**
 * Find files by name in the folders people keep documents in (Downloads, Documents, Desktop and
 * their OneDrive twins). Every word of the query must appear in the name; newest first.
 */
export function findFiles(query: string, limit = 20): string[] {
  const words = query.toLowerCase().split(/[\s_\-.]+/).filter(Boolean);
  if (!words.length) return [];
  const home = homedir();
  // Tests point this at a folder of their own.
  const roots = process.env.FOCUS_FILE_ROOTS?.split(";") ?? ["Downloads", "Documents", "Desktop"].flatMap((d) => [path.join(home, d), path.join(home, "OneDrive", d)]);
  const found: { file: string; at: number }[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.length >= 2000) return;
      const full = path.join(dir, e.name);
      const name = e.name.toLowerCase();
      if (e.isDirectory()) {
        if (depth < 3 && !name.startsWith(".") && name !== "node_modules") walk(full, depth + 1);
      } else if (words.every((w) => name.includes(w))) {
        try {
          found.push({ file: full, at: statSync(full).mtimeMs });
        } catch {
          // Gone between listing and looking.
        }
      }
    }
  };
  for (const root of roots) walk(root, 0);
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
    .map((f) => f.file);
}
