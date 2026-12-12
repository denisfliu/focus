import { execFile, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { rank, type AppHost, type AppLookup, type AppRef } from "./appref";

/** macOS: programs are app bundles in the Applications folders, known to the guard by bundle identifier. */

interface Bundle {
  name: string;
  file: string;
}

function roots(): string[] {
  return ["/Applications", "/System/Applications", "/System/Library/CoreServices/Applications", path.join(homedir(), "Applications")];
}

function bundles(): Bundle[] {
  const found: Bundle[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      // By name, not by kind: Safari's place in /Applications is a link into a system volume.
      if (e.name.endsWith(".app")) found.push({ name: e.name.slice(0, -4), file: full });
      else if (e.isDirectory() && depth < 2 && !e.name.startsWith(".")) walk(full, depth + 1);
    }
  };
  for (const root of roots()) walk(root, 0);
  return found;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, maxBuffer: 8 << 20 }, (err, stdout) => resolve(err ? "" : (stdout ?? "")));
  });
}

const ids = new Map<string, Promise<string | null>>();

/** A bundle's identifier, in lower case, from its Info.plist; null if it cannot be read. */
function bundleId(app: string): Promise<string | null> {
  let id = ids.get(app);
  if (!id) {
    id = run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(app, "Contents", "Info.plist")]).then((out) => out.trim().toLowerCase() || null);
    ids.set(app, id);
  }
  return id;
}

const isId = (s: string) => /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i.test(s);

/** The installed bundle with an identifier: Spotlight knows at once, and the Applications folders are read through if it does not. */
async function byId(id: string): Promise<Bundle | null> {
  const hit = (await run("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == "${id}"c`])).split("\n").find((l) => l.endsWith(".app"));
  if (hit && (await bundleId(hit)) === id) return { name: path.basename(hit, ".app"), file: hit };
  const all = bundles();
  const found = await Promise.all(all.map((b) => bundleId(b.file)));
  return all[found.indexOf(id)] ?? null;
}

const ref = (b: Bundle, id: string): AppRef => ({ name: b.name, exe: id, launch: b.file, path: b.file });

/**
 * Find a program by the name a person would use ("Anki", "Preview"), by bundle identifier
 * ("net.ankiweb.dtop"), or by the full path of its app bundle.
 */
async function findApp(query: string): Promise<AppLookup> {
  const q = query.trim();
  if (q.startsWith("/") || q.startsWith("~/")) {
    const file = (q.startsWith("~/") ? path.join(homedir(), q.slice(2)) : q).replace(/\/+$/, "");
    const name = path.basename(file, ".app");
    // Taken at its word; a bundle that cannot be read is known by its name instead.
    return { ok: true, app: ref({ name, file }, (await bundleId(file)) ?? name.toLowerCase()) };
  }
  const all = bundles();
  for (const name of rank(all.map((b) => b.name), q.replace(/\.app$/i, ""))) {
    const b = all.find((x) => x.name === name)!;
    const id = await bundleId(b.file);
    if (id) return { ok: true, app: ref(b, id) };
  }
  if (isId(q)) {
    const id = q.toLowerCase();
    const b = await byId(id);
    // Allowed either way: a program nothing here can start may still be running already.
    return { ok: true, app: b ? ref(b, id) : { name: q, exe: id, launch: null, path: null } };
  }
  return { ok: false, error: `No installed program matches "${q}". Give the name as it appears in the Applications folder, or a bundle identifier such as net.ankiweb.dtop.` };
}

export const mac: AppHost = {
  findApp,
  start(launch) {
    spawn("/usr/bin/open", ["-a", launch], { detached: true, stdio: "ignore" }).unref();
  },
  open(appPath, file, flags) {
    // A running program is handed flags only through a new copy of itself, which passes them on to the first and exits.
    const args = flags?.length ? ["-n", "-a", appPath, "--args", ...flags, file] : ["-a", appPath, file];
    spawn("/usr/bin/open", args, { detached: true, stdio: "ignore" }).unref();
  },
  // Document apps here give each file a window of its own without being asked; browsers and editors need telling.
  newWindow: {
    "com.apple.preview": [],
    "com.apple.textedit": [],
    "com.google.chrome": ["--new-window"],
    "com.microsoft.edgemac": ["--new-window"],
    "com.microsoft.vscode": ["--new-window"],
  },
};
