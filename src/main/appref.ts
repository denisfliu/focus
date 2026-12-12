/** A desktop program a session may use. */
export interface AppRef {
  /** Display name, e.g. "Anki". */
  name: string;
  /**
   * What the guard knows the program by, in lower case: its executable file name on Windows
   * ("anki.exe"), its bundle identifier on macOS ("net.ankiweb.dtop").
   */
  exe: string;
  /** What to open to start it: a shortcut, the executable, a "shell:AppsFolder\..." name, or an app bundle. Null when nothing is known that starts it. */
  launch: string | null;
  /** The program itself (executable or app bundle), when it can be handed a file to open. Windows Store apps cannot. */
  path: string | null;
}

export type AppLookup = { ok: true; app: AppRef } | { ok: false; error: string };

/** How one operating system finds and starts programs. */
export interface AppHost {
  /** Find a program by the name a person would use, by the name the guard knows it by, or by full path. */
  findApp(query: string): Promise<AppLookup>;
  /** Start a program that has something to launch. */
  start(launch: string): void;
  /** Open a file in a program; `flags` are what makes it use a window of its own, when that was asked for. */
  open(appPath: string, file: string, flags: string[] | null): void;
  /** Flags that make a program open a file in a window of its own instead of a tab of the one it has, by `exe`. */
  newWindow: Record<string, string[]>;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Rank program names against what was asked for: exact, then prefix, then substring. Uninstallers and the like are dropped. */
export function rank(names: readonly string[], query: string): string[] {
  const q = norm(query);
  if (!q) return [];
  const score = (name: string) => {
    const n = norm(name);
    if (/uninstall|readme|help|website|license/i.test(name)) return 0;
    if (n === q) return 3;
    if (n.startsWith(q)) return 2;
    if (n.includes(q)) return 1;
    return 0;
  };
  return names
    .map((name) => ({ name, s: score(name) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.name.length - b.name.length)
    .map((x) => x.name);
}
