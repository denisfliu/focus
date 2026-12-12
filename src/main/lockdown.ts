import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { SplitDir, UiState } from "../shared";
import * as anki from "./anki";
import { canOpenInNewWindow, findApp, launch, openWith, type AppRef } from "./apps";
import type { Guard } from "./guard";
import { log } from "./log";
import { describeSetup, savedPanes, Setups, type SavedSetup } from "./setups";
import { parseRule, toUrl } from "./sites";
import type { Tabs, Where } from "./tabs";

export interface StartSpec {
  goal: string;
  /** Sites the browser may show (host, or host plus path prefix). */
  sites: string[];
  /** Pages to open at the start; their sites are allowed automatically. */
  tabs: string[];
  /** Desktop programs to allow, by name or by what the guard knows them by (see AppRef.exe). */
  apps: string[];
  /** An Anki deck whose due count measures the goal; the lock ends by itself at zero. */
  ankiDeck?: string;
  /** Show the first two tabs next to each other instead of one at a time. */
  sideBySide?: boolean;
  /** A saved setup to open at the start; its sites and apps are allowed. */
  setup?: string;
}

export type Outcome = "completed" | "conceded" | "killed";

export interface PastSession {
  goal: string;
  startedAt: number;
  endedAt: number;
  outcome: Outcome;
  note: string;
}

export interface LockWindow {
  /** Take over the screen and hand the window to the guard. */
  enter(): void;
  leave(): void;
}

export interface LockHooks {
  changed(): void;
  note(text: string, tone?: "good" | "warn"): void;
}

const ANKI_POLL_MS = Number(process.env.FOCUS_ANKI_POLL_MS ?? 15_000);

/**
 * One lockdown at a time: what it is for, what it allows, and how it ends. Everything here is
 * plain state; Claude only calls into it through its tools.
 */
export class Lockdown {
  locked = false;
  goal = "";
  startedAt = 0;
  progress: string | null = null;
  private ankiDeck: string | null = null;
  private ankiTimer: NodeJS.Timeout | null = null;
  /** Recent refusals, so Claude can see what the user ran into. */
  private refused: { at: number; what: string }[] = [];
  private historyFile: string;
  private activeFile: string;
  private setups: Setups;

  constructor(
    dataDir: string,
    private tabs: Tabs,
    private guard: Guard,
    private window: LockWindow,
    private hooks: LockHooks,
  ) {
    mkdirSync(dataDir, { recursive: true });
    this.historyFile = path.join(dataDir, "history.jsonl");
    this.activeFile = path.join(dataDir, "active.json");
    this.setups = new Setups(path.join(dataDir, "setups.json"));
    // A session file left behind means the app was killed while locked: the emergency way out.
    if (existsSync(this.activeFile)) {
      try {
        const a = JSON.parse(readFileSync(this.activeFile, "utf8")) as { goal: string; startedAt: number; seenAt: number };
        this.record({ goal: a.goal, startedAt: a.startedAt, endedAt: a.seenAt, outcome: "killed", note: "The app was closed from outside while locked." });
      } catch {
        // An unreadable marker is not worth failing startup over.
      }
      rmSync(this.activeFile, { force: true });
    }
    guard.on("bounced", (exe, title) => this.refuse(title ? `${exe} (${title})` : exe));
    guard.on("windows", (exes) => log("windows", exes.join(",") || "-"));
    guard.on("mode", (mode) => log("guard", mode));
    guard.on("error", (what) => log("guard error", what));
  }

  state(): UiState {
    return {
      locked: this.locked,
      goal: this.goal,
      startedAt: this.startedAt,
      progress: this.progress,
      setups: this.tabs.setupList(),
      setup: this.tabs.setupId(),
      items: this.tabs.list(),
      active: this.tabs.activeId(),
      layout: this.tabs.layout(),
      pane: this.tabs.paneId(),
      sites: this.tabs.sites(),
      saved: this.setups.list().map((s) => ({ name: s.name, detail: describeSetup(s) })),
      guard: this.guard.mode,
    };
  }

  /** Begin a lockdown. Throws with a message for Claude when the request cannot be carried out as given. */
  async start(spec: StartSpec): Promise<string> {
    if (this.locked) throw new Error("A lockdown is already running. Use allow_site, allow_app or open_tab to change it, or end_lockdown to end it.");
    const goal = spec.goal.trim();
    if (!goal) throw new Error("A goal is required.");

    const apps: AppRef[] = [];
    for (const name of spec.apps) {
      const found = await findApp(name);
      if (!found.ok) throw new Error(found.error);
      if (!apps.some((a) => a.exe === found.app.exe)) apps.push(found.app);
    }
    const setup = spec.setup ? this.saved(spec.setup) : null;
    const setupApps = setup ? await this.setupApps(setup) : null;
    if (this.locked) throw new Error("A lockdown is already running.");
    const report: string[] = [];
    for (const app of apps) {
      const warning = await this.cannotStart(app);
      if (warning) report.push(warning);
    }
    let deck: anki.DeckDue | null = null;
    if (spec.ankiDeck) {
      deck = await this.findDeck(spec.ankiDeck);
      if (!deck) report.push(`Anki could not be reached, so the deck name "${spec.ankiDeck}" is unchecked. If it turns out not to exist the panel will say so; fix it with update_lockdown.`);
      if (this.locked) throw new Error("A lockdown is already running.");
    }
    const badSites = [...spec.sites, ...spec.tabs].filter((s) => !parseRule(s));
    if (badSites.length) throw new Error(`Not a site: ${badSites.join(", ")}`);
    for (const site of spec.sites) this.tabs.allowSite(site);
    // A starting page outside the listed sites brings its whole host with it.
    for (const tab of spec.tabs) {
      const url = toUrl(tab);
      const host = parseRule(tab)?.host;
      if (url && host && !this.tabs.allowed(url)) this.tabs.allowSite(host);
    }

    this.locked = true;
    this.goal = goal;
    this.startedAt = Date.now();
    this.ankiDeck = spec.ankiDeck ?? null;
    this.progress = deck ? dueText(deck) : null;
    this.refused = [];
    this.saveActive();

    this.guard.allow(apps.map((a) => a.exe));
    this.window.enter();
    // Each page and app gets a tab of its own, or the first two share one side by side; the first tab is the one on show.
    // A saved setup comes first, so it takes the first tab.
    if (setup && setupApps) report.push(await this.arrange(setup, setupApps));
    let placed = 0;
    const where = (): Where => (spec.sideBySide && placed++ === 1 ? "row" : "tab");
    for (const url of spec.tabs) this.tabs.openWeb(url, where());
    for (const app of apps) this.tabs.place(this.tabs.addApp(app), where());
    this.tabs.select(this.tabs.setupList()[0]!.id);

    if (this.ankiDeck) this.ankiTimer = setInterval(() => void this.pollAnki(), ANKI_POLL_MS);
    log("lock", { goal, sites: this.tabs.sites(), apps: apps.map((a) => a.exe), ankiDeck: this.ankiDeck, guard: this.guard.mode });
    this.hooks.note(`Locked: ${goal}`, "good");
    this.hooks.changed();

    report.unshift(`Locked. Sites: ${this.tabs.sites().join(", ") || "none"}. Apps: ${this.tabs.apps().map((a) => `${a.name} (${a.exe})`).join(", ") || "none"}.`);
    if (deck) report.push(`${deck.name}: ${dueText(deck)}. The lock ends by itself when this reaches zero.`);
    if (this.guard.mode === "off") report.push("Note: the key and window guard is not running, so only the window itself is locked.");
    return report.join(" ");
  }

  end(outcome: Exclude<Outcome, "killed">, note: string): string {
    if (!this.locked) throw new Error("No lockdown is running.");
    const minutes = Math.round((Date.now() - this.startedAt) / 60_000);
    this.record({ goal: this.goal, startedAt: this.startedAt, endedAt: Date.now(), outcome, note });
    log("unlock", outcome, note);
    rmSync(this.activeFile, { force: true });
    if (this.ankiTimer) clearInterval(this.ankiTimer);
    this.ankiTimer = null;
    this.ankiDeck = null;
    const goal = this.goal;
    this.locked = false;
    this.goal = "";
    this.progress = null;
    this.tabs.clear();
    this.guard.unlock();
    this.window.leave();
    this.hooks.note(`${outcome === "completed" ? "Done" : "Unlocked"} after ${minutes} min: ${goal}`, outcome === "completed" ? "good" : undefined);
    this.hooks.changed();
    return `Unlocked after ${minutes} min (${outcome}).`;
  }

  /** Change what a running lockdown is measured by, without ending it. */
  async update(change: { goal?: string; ankiDeck?: string }): Promise<string> {
    this.mustBeLocked();
    const report: string[] = [];
    if (change.ankiDeck) {
      const deck = await this.findDeck(change.ankiDeck);
      if (!deck) throw new Error("Anki could not be reached, so the deck could not be checked. Anki must be open with the AnkiConnect add-on enabled.");
      this.mustBeLocked();
      this.ankiDeck = deck.name;
      this.progress = dueText(deck);
      if (!this.ankiTimer) this.ankiTimer = setInterval(() => void this.pollAnki(), ANKI_POLL_MS);
      report.push(`Now measuring ${deck.name}: ${dueText(deck)}.`);
    }
    if (change.goal?.trim()) {
      this.goal = change.goal.trim();
      report.push("Goal updated.");
    }
    this.saveActive();
    this.hooks.changed();
    return report.join(" ") || "Nothing changed.";
  }

  /** Start Anki if it is closed and wait for it to answer. False if it never does. */
  async ensureAnki(): Promise<boolean> {
    if (await anki.reachable()) return true;
    const app = await findApp("Anki");
    if (!app.ok) return false;
    launch(app.app);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await anki.reachable()) return true;
    }
    return false;
  }

  /**
   * The named deck with its due counts; null when Anki cannot be reached at all. Throws, naming
   * the likely candidates, when Anki is up and has no deck of that name.
   */
  private async findDeck(name: string): Promise<anki.DeckDue | null> {
    if (!(await this.ensureAnki())) return null;
    const deck = await anki.deckDue(name);
    if (deck) return deck;
    const close = anki.similar(await anki.deckNames(), name);
    throw new Error(`There is no Anki deck named "${name}".` + (close.length ? ` Close names: ${close.join(" | ")}` : " Call anki_decks for the names."));
  }

  allowSite(site: string, open: boolean, split?: SplitDir): string {
    this.mustBeLocked();
    const rule = this.tabs.allowSite(site);
    if (!rule) throw new Error(`Not a site: ${site}`);
    if (open) this.tabs.openWeb(site, split ?? "tab");
    this.hooks.note(`Allowed ${rule}`);
    return `Allowed ${rule}.`;
  }

  openTab(url: string, split?: SplitDir): string {
    this.mustBeLocked();
    const full = toUrl(url);
    if (!full || !this.tabs.allowed(full)) throw new Error("That address is outside the allowed sites. Allow the site first if it serves the goal.");
    this.tabs.openWeb(url, split ?? "tab");
    return "Opened.";
  }

  async allowApp(name: string, split?: SplitDir): Promise<string> {
    this.mustBeLocked();
    const found = await findApp(name);
    if (!found.ok) throw new Error(found.error);
    this.mustBeLocked();
    this.admit(found.app);
    this.tabs.place(`a:${found.app.exe}`, split ?? "tab");
    const warning = await this.cannotStart(found.app);
    return `Allowed ${found.app.name} (${found.app.exe}).` + (warning ? ` ${warning}` : "");
  }

  /** Open a file in a program, allowing the program if it is not yet. With `split`, in a window and pane of its own where the program can do that. */
  async openFile(file: string, appName: string, split?: SplitDir): Promise<string> {
    this.mustBeLocked();
    if (!path.isAbsolute(file)) throw new Error("Give the file's full path. find_files finds it from part of its name.");
    if (!isFile(file)) throw new Error(`There is no file at ${file}. find_files finds it from part of its name.`);
    const found = await findApp(appName);
    if (!found.ok) throw new Error(found.error);
    this.mustBeLocked();
    const app = found.app;
    if (!app.path) throw new Error(`${app.name} cannot be handed a file to open. Allow it with allow_app and have the user open the file from inside it.`);
    const had = this.tabs.hasApp(app.exe);
    this.admit(app);
    await this.noteIfStarting([app]);
    this.mustBeLocked();
    const name = path.basename(file);
    // A window of its own needs the app's first window to be known already, and an app that can open one.
    const own = !!split && had && canOpenInNewWindow(app);
    const id = own ? this.tabs.addApp(app, { label: name, file }) : `a:${app.exe}`;
    openWith(app, file, own);
    this.tabs.setFile(id, file);
    this.tabs.place(id, (own || !had ? split : undefined) ?? "tab");
    if (split && had && !own) return `Opened ${name} in ${app.name}'s existing window; ${app.name} cannot give a file a window of its own here, so it is not in a separate pane.`;
    return `Opened ${name} in ${app.name}${own ? ", in a window and pane of its own" : ""}.`;
  }

  // ---- saved setups ----

  /** Keep the tab on show under a name, to open again in a later session. */
  saveSetup(name: string): string {
    this.mustBeLocked();
    const layout = this.tabs.snapshot();
    if (!name.trim()) throw new Error("A saved setup needs a name.");
    if (savedPanes(layout).every((p) => p.kind === "empty")) throw new Error("The tab on show is empty, so there is nothing to save.");
    const setup: SavedSetup = { name: name.trim(), goal: this.goal, savedAt: Date.now(), sites: this.tabs.sites(), layout };
    this.setups.put(setup);
    log("setup saved", setup.name);
    this.hooks.note(`Saved setup: ${setup.name}`);
    this.hooks.changed();
    return `Saved "${setup.name}": ${describeSetup(setup)}.`;
  }

  deleteSetup(name: string): string {
    const setup = this.saved(name);
    this.setups.remove(setup.name);
    this.hooks.changed();
    return `Deleted the saved setup "${setup.name}".`;
  }

  /** Open a saved setup in a running lockdown, allowing the sites and apps it needs. */
  async openSetup(name: string): Promise<string> {
    this.mustBeLocked();
    const setup = this.saved(name);
    const apps = await this.setupApps(setup);
    this.mustBeLocked();
    return await this.arrange(setup, apps);
  }

  /** Whether a saved setup asks for nothing the running lockdown has not already allowed. */
  setupWithinLock(name: string): boolean {
    const setup = this.setups.get(name);
    if (!this.locked || !setup) return false;
    const sites = this.tabs.sites();
    const pages = savedPanes(setup.layout).every((p) => p.kind !== "web" || this.tabs.allowed(p.url));
    const apps = savedPanes(setup.layout).every((p) => p.kind !== "app" || this.tabs.hasApp(p.exe));
    return pages && apps && setup.sites.every((s) => sites.includes(s));
  }

  private saved(name: string): SavedSetup {
    const setup = this.setups.get(name);
    if (setup) return setup;
    const names = this.setups.list().map((s) => `"${s.name}"`);
    throw new Error(`There is no saved setup named "${name}".` + (names.length ? ` Saved: ${names.join(", ")}.` : " None are saved yet."));
  }

  /** The programs a saved setup uses, found again on this computer, by executable name. */
  private async setupApps(setup: SavedSetup): Promise<Map<string, AppRef>> {
    const apps = new Map<string, AppRef>();
    for (const p of savedPanes(setup.layout)) {
      if (p.kind !== "app" || apps.has(p.exe)) continue;
      // By the name it was saved under if that still leads to the same program, else by where it was, else by its executable alone.
      let found = await findApp(p.name);
      if (!found.ok || found.app.exe !== p.exe) found = await findApp(p.path ?? p.exe);
      if (found.ok) apps.set(p.exe, found.app);
    }
    return apps;
  }

  /** Allow what a saved setup needs and lay it out; returns what to tell Claude. */
  private async arrange(setup: SavedSetup, apps: Map<string, AppRef>): Promise<string> {
    for (const app of apps.values()) this.admit(app);
    await this.noteIfStarting([...apps.values()]);
    this.mustBeLocked();
    for (const site of setup.sites) this.tabs.allowSite(site);
    for (const p of savedPanes(setup.layout)) {
      const host = p.kind === "web" ? parseRule(p.url)?.host : undefined;
      if (p.kind === "web" && host && !this.tabs.allowed(p.url)) this.tabs.allowSite(host);
    }
    const problems: string[] = [];
    this.tabs.restore(setup.layout, (p) => {
      const app = apps.get(p.exe);
      if (!app) return null;
      let file = p.file;
      if (file && !isFile(file)) {
        problems.push(`${file} is no longer there`);
        file = undefined;
      }
      // A further window of an app that already has one: only a file opened in a new window makes it.
      if (p.own && this.tabs.hasApp(app.exe)) {
        if (!file || !canOpenInNewWindow(app)) return null;
        const id = this.tabs.addApp(app, { label: path.basename(file), file });
        openWith(app, file, true);
        return id;
      }
      this.admit(app);
      const id = `a:${app.exe}`;
      if (file && app.path) {
        openWith(app, file, false);
        this.tabs.setFile(id, file);
      }
      return id;
    });
    log("setup opened", setup.name);
    return `Opened the saved setup "${setup.name}": ${describeSetup(setup)}.` + (problems.length ? ` But ${problems.join("; ")}.` : "");
  }

  /**
   * Before opening files in allowed apps: those with no window yet are about to be started by this
   * session, which therefore closes them when it ends. One that is already running is the user's own.
   */
  private async noteIfStarting(apps: AppRef[]): Promise<void> {
    if (this.guard.mode === "off") return;
    const running = await this.guard.probe();
    for (const app of apps) if (!running.includes(app.exe)) this.tabs.markStarted(app.exe);
  }

  /** Make an app part of the session, once. */
  private admit(app: AppRef): void {
    if (this.tabs.hasApp(app.exe)) return;
    this.guard.allow([...this.tabs.apps().map((a) => a.exe), app.exe]);
    this.hooks.note(`Allowed ${app.name}`);
    this.tabs.addApp(app);
  }

  /** What to tell Claude when an allowed app is not running and nothing known starts it; null when all is well. */
  private async cannotStart(app: AppRef): Promise<string | null> {
    if (app.launch || this.guard.mode === "off" || (await this.guard.probe()).includes(app.exe)) return null;
    return `${app.exe} is not running and nothing on this computer says how to start it, so it will not appear. Tell the user, and ask for its name in the ${process.platform === "darwin" ? "Applications folder" : "Start Menu"} or the full path of the program.`;
  }

  refuse(what: string): void {
    if (!this.locked) return;
    // An address is kept without its query: sign-in pages carry tokens there, which belong neither in the log nor in front of Claude.
    if (/^https?:/i.test(what) && URL.canParse(what)) what = new URL(what).origin + new URL(what).pathname;
    log("refused", what);
    this.refused.push({ at: Date.now(), what });
    if (this.refused.length > 20) this.refused.shift();
  }

  /** A few lines describing the present moment, attached to each message Claude receives. */
  describe(): string {
    const saved = this.setups.list().map((s) => `"${s.name}" (${describeSetup(s)})`);
    if (!this.locked) {
      const past = this.history(3);
      const lines = ["No lockdown is running."];
      if (saved.length) lines.push("Saved setups: " + saved.join("; "));
      if (past.length) lines.push("Recent sessions: " + past.map((p) => `"${p.goal}" ${Math.round((p.endedAt - p.startedAt) / 60_000)} min, ${p.outcome}`).join("; "));
      return lines.join("\n");
    }
    const now = Date.now();
    const lines = [
      `Locked for ${Math.round((now - this.startedAt) / 60_000)} min. Goal: ${this.goal}`,
      `Allowed sites: ${this.tabs.sites().join(", ") || "none"}`,
      `Allowed apps: ${this.tabs.apps().map((a) => a.exe).join(", ") || "none"}`,
    ];
    if (saved.length) lines.push("Saved setups: " + saved.join("; "));
    if (this.ankiDeck) lines.push(`Anki deck measured: ${this.ankiDeck}`);
    if (this.progress) lines.push(`Progress: ${this.progress}`);
    const recent = this.refused.filter((r) => now - r.at < 10 * 60_000).slice(-5);
    if (recent.length) lines.push("Refused in the last 10 min: " + recent.map((r) => r.what).join("; "));
    return lines.join("\n");
  }

  history(last: number): PastSession[] {
    try {
      return readFileSync(this.historyFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(-last)
        .map((l) => JSON.parse(l) as PastSession);
    } catch {
      return [];
    }
  }

  /** Called on a timer while locked so a kill is recorded with roughly the right end time. */
  heartbeat(): void {
    if (this.locked) this.saveActive();
  }

  private async pollAnki(): Promise<void> {
    const name = this.ankiDeck;
    if (!name) return;
    let deck: anki.DeckDue | null;
    try {
      deck = await anki.deckDue(name);
    } catch {
      return; // Anki closed or busy; the last known count stays up.
    }
    if (!this.locked || this.ankiDeck !== name) return;
    // A name that does not exist is never read as "nothing due".
    const text = deck ? dueText(deck) : `no deck "${name}"`;
    if (text !== this.progress) {
      this.progress = text;
      this.hooks.changed();
    }
    if (deck?.due === 0) this.end("completed", `Nothing left due in ${name}.`);
  }

  private mustBeLocked(): void {
    if (!this.locked) throw new Error("No lockdown is running. Start one with start_lockdown.");
  }

  private saveActive(): void {
    writeFileSync(this.activeFile, JSON.stringify({ goal: this.goal, startedAt: this.startedAt, seenAt: Date.now() }));
  }

  private record(s: PastSession): void {
    appendFileSync(this.historyFile, JSON.stringify(s) + "\n");
  }
}

function dueText(d: anki.DeckDue): string {
  return `${d.due} due`;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
