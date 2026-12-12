import { shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { rank, type AppHost, type AppLookup, type AppRef } from "./appref";

/** Windows: programs are found through the Start menu and known to the guard by executable name. */

interface Shortcut {
  name: string;
  file: string;
}

function startMenuRoots(): string[] {
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"));
  if (process.env.ProgramData) roots.push(path.join(process.env.ProgramData, "Microsoft", "Windows", "Start Menu", "Programs"));
  return roots;
}

function shortcuts(): Shortcut[] {
  const found: Shortcut[] = [];
  const walk = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < 4) walk(full, depth + 1);
      } else if (e.name.toLowerCase().endsWith(".lnk")) {
        found.push({ name: e.name.slice(0, -4), file: full });
      }
    }
  };
  for (const root of startMenuRoots()) walk(root, 0);
  return found;
}

function targetOf(file: string): string | null {
  try {
    const target = shell.readShortcutLink(file).target;
    return target && target.toLowerCase().endsWith(".exe") ? target : null;
  } catch {
    return null;
  }
}

function powershell(script: string, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, ...env }, windowsHide: true, timeout: 20_000, maxBuffer: 8 << 20 }, (_err, stdout) => resolve(stdout ?? ""));
  });
}

/** An entry of the Start menu's full app list. `id` is the path of an executable, or a Store app's identity ("Family!App"). */
interface StartApp {
  name: string;
  id: string;
}

let startApps: Promise<StartApp[]> | null = null;

/**
 * Every app Windows itself lists under Start, which covers what has no shortcut file: Store apps
 * (Claude) and programs that register themselves without one (SumatraPDF). Read once per run.
 */
function listStartApps(): Promise<StartApp[]> {
  startApps ??= powershell("Get-StartApps | ForEach-Object { $_.Name + \"`t\" + $_.AppID }").then((out) =>
    out
      .split(/\r?\n/)
      .map((l) => l.split("\t"))
      .flatMap(([name, id]) => (name && id ? [{ name, id }] : [])),
  );
  return startApps;
}

/** The executable file name a Store app runs as, from its package manifest. */
async function storeExe(id: string): Promise<string | null> {
  const out = await powershell(
    "$f, $a = $env:FOCUS_APP_ID.Split('!'); $p = Get-AppxPackage | Where-Object PackageFamilyName -eq $f | Select-Object -First 1; " +
      "if ($p) { [xml]$m = Get-Content -LiteralPath (Join-Path $p.InstallLocation 'AppxManifest.xml'); ($m.Package.Applications.Application | Where-Object Id -eq $a).Executable }",
    { FOCUS_APP_ID: id },
  );
  const exe = path.win32.basename(out.trim()).toLowerCase();
  return exe.endsWith(".exe") ? exe : null;
}

const isExePath = (s: string) => /^[a-z]:\\.*\.exe$/i.test(s);

async function fromStartApp(a: StartApp): Promise<AppRef | null> {
  if (isExePath(a.id)) return { name: a.name, exe: path.win32.basename(a.id).toLowerCase(), launch: a.id, path: a.id };
  if (!a.id.includes("!")) return null;
  const exe = await storeExe(a.id);
  return exe ? { name: a.name, exe, launch: `shell:AppsFolder\\${a.id}`, path: null } : null;
}

/** How to start a program known only by its executable name, if anything on the Start menu runs it. */
async function byExe(exe: string): Promise<AppRef | null> {
  for (const sc of shortcuts()) {
    const target = targetOf(sc.file);
    if (target && path.win32.basename(target).toLowerCase() === exe) return { name: sc.name, exe, launch: sc.file, path: target };
  }
  const apps = await listStartApps();
  const direct = apps.find((a) => isExePath(a.id) && path.win32.basename(a.id).toLowerCase() === exe);
  if (direct) return fromStartApp(direct);
  // A Store app is listed under its own name, so try the ones named like the executable.
  for (const name of rank(apps.filter((a) => a.id.includes("!")).map((a) => a.name), exe.slice(0, -4))) {
    const app = await fromStartApp(apps.find((a) => a.name === name)!);
    if (app?.exe === exe) return app;
  }
  return null;
}

/**
 * Find a program by the name a person would use ("Anki", "SumatraPDF"), by executable name
 * ("anki.exe"), or by full path. Names resolve through the Start menu: its shortcut files first,
 * then Windows' own list of apps.
 */
async function findApp(query: string): Promise<AppLookup> {
  const q = query.trim();
  if (/\.exe$/i.test(q)) {
    const exe = path.win32.basename(q).toLowerCase();
    if (/[\\/]/.test(q)) return { ok: true, app: { name: exe.slice(0, -4), exe, launch: q, path: q } };
    // Allowed either way: a program nothing here can start may still be running already.
    return { ok: true, app: (await byExe(exe)) ?? { name: exe.slice(0, -4), exe, launch: null, path: null } };
  }
  const all = shortcuts();
  for (const name of rank(all.map((s) => s.name), q)) {
    const sc = all.find((s) => s.name === name);
    const target = sc && targetOf(sc.file);
    if (sc && target) return { ok: true, app: { name: sc.name, exe: path.win32.basename(target).toLowerCase(), launch: sc.file, path: target } };
  }
  const apps = await listStartApps();
  for (const name of rank(apps.map((a) => a.name), q)) {
    const app = await fromStartApp(apps.find((a) => a.name === name)!);
    if (app) return { ok: true, app };
  }
  return { ok: false, error: `No installed program matches "${q}". Give the name as it appears in the Start Menu, or an executable name such as anki.exe.` };
}

export const windows: AppHost = {
  findApp,
  start(launch) {
    // Store apps have no file to open; Explorer starts them by name.
    if (launch.startsWith("shell:")) spawn("explorer.exe", [launch], { detached: true, stdio: "ignore" }).unref();
    else void shell.openPath(launch);
  },
  open(appPath, file, flags) {
    spawn(appPath, [...(flags ?? []), file], { detached: true, stdio: "ignore" }).unref();
  },
  newWindow: {
    "sumatrapdf.exe": ["-new-window"],
    "chrome.exe": ["--new-window"],
    "msedge.exe": ["--new-window"],
    "code.exe": ["--new-window"],
  },
};
