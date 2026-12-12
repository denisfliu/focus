import { appendFileSync, renameSync, statSync } from "node:fs";

let file: string | null = null;

/** Where the log goes. Until this is called, log() does nothing. */
export function openLog(path: string): void {
  file = path;
  try {
    if (statSync(path).size > 1_000_000) renameSync(path, path + ".old");
  } catch {
    // No log yet.
  }
}

/** One timestamped line in focus.log: what the lock did and when, for working out afterwards what happened on a real run. */
export function log(...parts: unknown[]): void {
  if (!file) return;
  try {
    appendFileSync(file, `${new Date().toISOString()} ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`);
  } catch {
    // Logging must never break the app.
  }
}
