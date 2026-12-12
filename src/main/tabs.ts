import { BrowserWindow, screen, session, WebContentsView, type Session } from "electron";
import path from "node:path";
import type { ItemInfo, LayoutNode, PaneNode, Rect, SetupInfo, SplitDir, UiFocus } from "../shared";
import { launch, type AppRef } from "./apps";
import type { Guard } from "./guard";
import { findSplit, neighbour, panes, splitAt, without, type Direction } from "./layout";
import { log } from "./log";
import type { SavedNode, SavedPane } from "./setups";
import { allows, isInternal, parseRule, ruleText, sameRule, toUrl, type SiteRule } from "./sites";

const PARTITION = "persist:focus";
const MAX_PANES = 6;
const MAC = process.platform === "darwin";
const ARROWS: Record<string, Direction> = { arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down" };

/** A web page. It lives in exactly one pane and goes when that pane does. */
interface Page {
  kind: "web";
  id: string;
  view: WebContentsView;
  /** Whether the view is currently in the window. */
  attached: boolean;
  /** The address that was refused, while the page shows the blocked notice. */
  blockedUrl: string | null;
}

/** An allowed app's window. It stays for the whole session and may have a pane in several tabs, one in each. */
interface AppWin {
  kind: "app";
  /** "a:" and the dock name. */
  id: string;
  app: AppRef;
  /** What the guard knows this window as: the executable, plus "#n" for a further window of the same app. */
  dock: string;
  /** What it is called when it is not simply the app: the file it was opened for. */
  label?: string;
  /** The file last opened in this window through Focus, so a saved setup can open it again. */
  file?: string;
}

type Item = Page | AppWin;

/** A tab: one arrangement of panes, with the pane that tab and navigation commands act on. */
interface Setup {
  id: string;
  root: LayoutNode;
  focused: string;
}

/** Where something new goes: a tab of its own, or a new pane beside the focused one. An empty focused pane takes it either way. */
export type Where = "tab" | SplitDir;

export interface TabHooks {
  changed(): void;
  /** A page outside the allowed sites was refused. */
  blocked(url: string): void;
  /** Put the cursor in the chat box or address bar, or show or hide the chat. */
  focusUi(where: UiFocus): void;
}

/**
 * The lockdown's work area. Each tab is a setup: a tree of split panes, each pane showing one web
 * page (held to the allowed sites) or one allowed app's window floating over it. One tab is on show
 * at a time, and the window tells us where its panes are.
 */
export class Tabs {
  private items: Item[] = [];
  private setups: Setup[] = [];
  /** The tab on show. */
  private cur: Setup;
  private rules: SiteRule[] = [];
  /** Where each pane of the tab on show is, in the window's own coordinates. */
  private rects = new Map<string, Rect>();
  private pageSeq = 0;
  private paneSeq = 0;
  private setupSeq = 0;
  /** The focused pane was given the keyboard before the window had drawn it; hand it over when its place is known. */
  private activateLater = false;
  private ses: Session;
  private dockTimer: NodeJS.Timeout | null = null;
  private dockActivate = false;
  /** Apps nothing here can start, already reported in the log. */
  private unstartable = new Set<string>();
  /** The docks the guard holds a pane for, those of them on show, and those it confirmed have a window. */
  private known = new Set<string>();
  private asked = new Set<string>();
  private docked = new Set<string>();
  /** Apps that had no window until this session started them; their windows are closed when it ends. */
  private started = new Set<string>();

  constructor(
    private win: BrowserWindow,
    private guard: Guard,
    private uiDir: string,
    private hooks: TabHooks,
  ) {
    this.cur = this.addSetup(null);
    this.ses = session.fromPartition(PARTITION);
    // Only page navigations are judged; a page's own images, scripts and frames load freely.
    this.ses.webRequest.onBeforeRequest((details, done) => {
      if (details.resourceType !== "mainFrame" || allows(this.rules, details.url)) return done({});
      done({ cancel: true });
      const page = this.items.find((t): t is Page => t.kind === "web" && t.view.webContents.id === details.webContentsId);
      if (page) setImmediate(() => this.showBlocked(page, details.url));
    });
    this.ses.setPermissionRequestHandler((_wc, permission, done) => done(permission === "clipboard-sanitized-write" || permission === "fullscreen"));
    guard.on("windows", () => this.onWindows());
    guard.on("docked", (exe, ok) => this.onDocked(exe, ok));
    guard.on("redock", (exe, why) => log("redock", exe, why));
    guard.on("hidden", (dock, ok) => log("hidden", dock, ok ? "" : "still on screen"));
    // Clicking into a docked app moves the focus to its pane; a docked window reached some other
    // way (Alt+Tab) while its tab is off show brings that tab up.
    guard.on("fg", (kind, exe, dock) => {
      if (kind !== "app") return;
      const id = `a:${dock || exe}`;
      const here = this.paneOf(id);
      if (here) this.focusPane(here.id, false);
      else if (dock) this.place(id);
    });
    guard.on("nav", (dir) => this.focusDir(dir));
    guard.on("fit", () => this.fit());
    guard.on("chat", () => this.hooks.focusUi("toggleChat"));
    // A guard that was restarted has forgotten what it docked.
    guard.on("mode", () => {
      this.known.clear();
      this.asked.clear();
      this.docked.clear();
      this.apply(false);
    });
  }

  // ---- rules ----

  sites(): string[] {
    return this.rules.map(ruleText);
  }

  /** Returns the rule as stored, or null if the text is not a site. */
  allowSite(text: string): string | null {
    const rule = parseRule(text);
    if (!rule) return null;
    if (!this.rules.some((r) => sameRule(r, rule))) this.rules.push(rule);
    // A page that was showing the blocked notice for this site can now load it.
    for (const t of this.items) {
      if (t.kind === "web" && t.blockedUrl && allows(this.rules, t.blockedUrl)) {
        const url = t.blockedUrl;
        t.blockedUrl = null;
        void t.view.webContents.loadURL(url).catch(() => {});
      }
    }
    this.hooks.changed();
    return ruleText(rule);
  }

  allowed(url: string): boolean {
    return allows(this.rules, url);
  }

  // ---- what the window draws ----

  list(): ItemInfo[] {
    return this.items.map((t) => this.info(t));
  }

  /** The tabs, each named for what its panes show. */
  setupList(): SetupInfo[] {
    return this.setups.map((s) => {
      const names = panes(s.root).flatMap((p) => {
        const item = this.item(p.item);
        return item ? [this.info(item).title] : [];
      });
      return { id: s.id, title: names.join(" · ") || "New tab" };
    });
  }

  setupId(): string {
    return this.cur.id;
  }

  /** What the focused pane shows. */
  activeId(): string | null {
    return this.pane().item;
  }

  layout(): LayoutNode {
    return this.cur.root;
  }

  paneId(): string {
    return this.cur.focused;
  }

  /** The allowed apps, each once however many of its windows are known. */
  apps(): AppRef[] {
    return this.items.flatMap((t) => (t.kind === "app" && t.dock === t.app.exe ? [t.app] : []));
  }

  hasApp(exe: string): boolean {
    return this.items.some((t) => t.id === `a:${exe}`);
  }

  // ---- opening things ----

  /** Open a page and show it; returns its id, or null if the text is not an address. An address outside the allowed sites opens as the blocked notice. */
  openWeb(input: string, where: Where = "tab"): string | null {
    const url = toUrl(input);
    if (!url) return null;
    const id = this.create(url);
    this.place(id, where);
    return id;
  }

  /**
   * Make an app's window known; returns its id. With `own`, a further window of the app (a file
   * opened beside its first window), named by the label. It shows once it is placed in a pane.
   */
  addApp(app: AppRef, own?: { label: string; file: string }): string {
    let dock = app.exe;
    if (own) for (let n = 2; this.items.some((t) => t.id === `a:${dock}`); n++) dock = `${app.exe}#${n}`;
    const id = `a:${dock}`;
    if (!this.items.some((t) => t.id === id)) this.items.push({ kind: "app", id, app, dock, label: own?.label, file: own?.file });
    this.hooks.changed();
    return id;
  }

  /** An app this session is about to start, or has: it was not running, so the session closes it again at the end. */
  markStarted(exe: string): void {
    this.started.add(exe);
  }

  /** Note the file just opened in an app's window. */
  setFile(id: string, file: string): void {
    const item = this.item(id);
    if (item?.kind === "app") item.file = file;
  }

  /** The tab on show as something that can be saved and opened again in a later session. */
  snapshot(): SavedNode {
    const walk = (n: LayoutNode): SavedNode => {
      if (n.kind === "split") return { kind: "split", dir: n.dir, ratio: n.ratio, a: walk(n.a), b: walk(n.b) };
      const item = this.item(n.item);
      if (item?.kind === "app") return { kind: "app", name: item.app.name, exe: item.app.exe, ...(item.app.path ? { path: item.app.path } : {}), ...(item.file ? { file: item.file } : {}), ...(item.dock !== item.app.exe ? { own: true } : {}) };
      const url = item ? (item.blockedUrl ?? item.view.webContents.getURL()) : "";
      return url && !isInternal(url) && toUrl(url) ? { kind: "web", url } : { kind: "empty" };
    };
    return walk(this.cur.root);
  }

  /**
   * Open a saved arrangement: in the tab on show if that is a single empty pane, else in a tab of
   * its own. Pages are opened here; `appItem` gives the item for each app pane (null leaves the pane empty).
   */
  restore(layout: SavedNode, appItem: (pane: Extract<SavedPane, { kind: "app" }>) => string | null): void {
    const used = new Set<string>();
    const build = (n: SavedNode): LayoutNode => {
      if (n.kind === "split") return { kind: "split", id: `s${++this.paneSeq}`, dir: n.dir === "column" ? "column" : "row", ratio: Math.min(0.9, Math.max(0.1, Number(n.ratio) || 0.5)), a: build(n.a), b: build(n.b) };
      let item: string | null = null;
      const url = n.kind === "web" ? toUrl(n.url) : null;
      if (url) item = this.create(url);
      else if (n.kind === "app") {
        // An item shows in one pane of a tab at most.
        const id = appItem(n);
        if (id && this.item(id) && !used.has(id)) item = id;
        if (item) used.add(item);
      }
      return { kind: "pane", id: `p${++this.paneSeq}`, item };
    };
    const root = build(layout);
    const focused = panes(root)[0]!.id;
    if (panes(this.cur.root).length === 1 && !this.pane().item) Object.assign(this.cur, { root, focused });
    else {
      this.cur = { id: `t${++this.setupSeq}`, root, focused };
      this.setups.push(this.cur);
    }
    this.apply(true);
    this.hooks.changed();
  }

  /**
   * Bring something up and give it the keyboard. Already in the tab on show: its pane is focused.
   * An app in another tab, when a tab is what was asked for: that tab comes up. Otherwise it takes
   * the focused pane if that is empty, else a new pane beside it or a tab of its own.
   */
  place(id: string, where: Where = "tab"): void {
    const item = this.item(id);
    if (!item) return;
    const holds = (s: Setup) => panes(s.root).find((p) => p.item === id);
    const here = holds(this.cur);
    const elsewhere = where === "tab" || item.kind === "web" ? this.setups.find(holds) : undefined;
    if (here) this.cur.focused = here.id;
    else if (elsewhere) {
      elsewhere.focused = holds(elsewhere)!.id;
      this.cur = elsewhere;
    } else if (!this.pane().item) this.pane().item = id;
    else if (where !== "tab" && panes(this.cur.root).length < MAX_PANES) this.splitWith(where, id);
    else this.cur = this.addSetup(id);
    this.apply(true);
    this.hooks.changed();
  }

  /** A new tab with one empty pane, starting in the address bar. */
  newTab(): void {
    this.cur = this.addSetup(null);
    this.apply(true);
    this.hooks.changed();
    this.hooks.focusUi("address");
  }

  select(setupId: string): void {
    const setup = this.setups.find((s) => s.id === setupId);
    if (!setup) return;
    this.cur = setup;
    this.apply(true);
    this.hooks.changed();
  }

  step(by: number): void {
    const next = this.setups[(this.setups.indexOf(this.cur) + by + this.setups.length) % this.setups.length];
    if (next && next !== this.cur) this.select(next.id);
  }

  /** Close a tab and the pages in it. Apps stay allowed and can be put in another pane. The last tab is replaced by an empty one. */
  close(setupId: string): void {
    const at = this.setups.findIndex((s) => s.id === setupId);
    const setup = this.setups[at];
    if (!setup) return;
    for (const p of panes(setup.root)) this.empty(p);
    this.setups.splice(at, 1);
    if (!this.setups.length) this.addSetup(null);
    const wasShown = this.cur === setup;
    if (wasShown) this.cur = this.setups[Math.min(at, this.setups.length - 1)]!;
    this.apply(wasShown);
    this.hooks.changed();
  }

  // ---- panes ----

  /** Split the focused pane; the new half starts empty, with the cursor in the address bar. */
  split(dir: SplitDir): void {
    if (panes(this.cur.root).length >= MAX_PANES) return;
    this.splitWith(dir, null);
    this.apply(true);
    this.hooks.changed();
    this.hooks.focusUi("address");
  }

  /**
   * Remove a pane (the focused one by default) and the page in it. A tab's only pane is emptied
   * instead, so something else can be put there; one that is already empty takes its tab with it.
   */
  closePane(id = this.cur.focused): void {
    const all = panes(this.cur.root);
    const at = all.findIndex((p) => p.id === id);
    const pane = all[at];
    if (!pane) return;
    if (all.length === 1) {
      if (!pane.item) return this.setups.length > 1 ? this.close(this.cur.id) : undefined;
      this.empty(pane);
      this.apply(true);
      this.hooks.changed();
      return this.hooks.focusUi("address");
    }
    this.empty(pane);
    this.cur.root = without(this.cur.root, id)!;
    this.rects.delete(id);
    if (this.cur.focused === id) this.cur.focused = (all[at - 1] ?? all[at + 1])!.id;
    this.apply(true);
    this.hooks.changed();
  }

  /** Move the focus to a pane. `activate` also hands it the keyboard; false when it already has it. */
  focusPane(id: string | undefined, activate = true): void {
    if (!id || !panes(this.cur.root).some((p) => p.id === id)) return;
    if (id === this.cur.focused && !activate) return;
    this.cur.focused = id;
    if (activate) this.apply(true);
    this.hooks.changed();
  }

  focusDir(dir: Direction): void {
    const next = neighbour(this.rects, this.cur.focused, dir);
    if (next) this.focusPane(next);
  }

  /** Put an allowed app in an empty pane of the tab on show. */
  show(itemId: string, paneId: string): void {
    const pane = panes(this.cur.root).find((p) => p.id === paneId);
    if (!pane || pane.item || this.item(itemId)?.kind !== "app" || this.paneOf(itemId)) return;
    pane.item = itemId;
    this.cur.focused = pane.id;
    this.apply(true);
    this.hooks.changed();
  }

  /** Size every app window on show to its pane. App windows otherwise keep the size the user gave them. */
  fit(): void {
    for (const [item, rect] of this.shown()) {
      if (item.kind !== "app") continue;
      log("fit", item.dock);
      this.guard.fit(item.dock, this.screenRect(rect));
    }
  }

  /** A divider was dragged. The window has already redrawn itself, so nothing is announced. */
  setRatio(id: string, ratio: number): void {
    const split = findSplit(this.cur.root, id);
    if (split && Number.isFinite(ratio)) split.ratio = Math.min(0.9, Math.max(0.1, ratio));
  }

  // ---- the page in a pane ----

  /** Load an address in a pane (the focused one by default). An empty pane gets a page; a pane with an app is left alone. */
  go(input: string, paneId = this.cur.focused): void {
    const url = toUrl(input);
    const pane = panes(this.cur.root).find((p) => p.id === paneId);
    const item = this.item(pane?.item ?? null);
    if (!url || !pane || item?.kind === "app") return;
    this.cur.focused = pane.id;
    if (item) {
      item.blockedUrl = null;
      void item.view.webContents.loadURL(url).catch(() => {});
    } else pane.item = this.create(url);
    this.apply(true);
    this.hooks.changed();
  }

  back(): void {
    const page = this.page();
    if (!page) return;
    page.blockedUrl = null;
    page.view.webContents.navigationHistory.goBack();
  }

  forward(): void {
    this.page()?.view.webContents.navigationHistory.goForward();
  }

  reload(): void {
    const page = this.page();
    if (!page) return;
    if (page.blockedUrl) this.go(page.blockedUrl);
    else page.view.webContents.reload();
  }

  /**
   * The window's shortcuts, wherever the keyboard is: Ctrl+T/W for tabs, Ctrl+D and Ctrl+Shift+D
   * to split, Ctrl+Shift+W to close a pane (all with Cmd in place of Ctrl on macOS), Ctrl+Tab for
   * the next tab, Ctrl+Alt+arrows to move between panes, Ctrl+Alt+Enter to fit app windows to
   * their panes, Ctrl+Alt+Space to show or hide the chat. True if the key was one of them.
   */
  shortcut(input: Electron.Input): boolean {
    if (input.type !== "keyDown") return false;
    const key = input.key.toLowerCase();
    if (input.control && input.alt) {
      const dir = ARROWS[key];
      if (dir) this.focusDir(dir);
      else if (key === "enter") this.fit();
      else if (key === " ") this.hooks.focusUi("toggleChat");
      else return false;
      return true;
    }
    if (input.control && key === "tab") {
      this.step(input.shift ? -1 : 1);
      return true;
    }
    if (!Tabs.mod(input)) return false;
    if (key === "t") this.newTab();
    else if (key === "w" && input.shift) this.closePane();
    else if (key === "w") this.close(this.cur.id);
    else if (key === "d") this.split(input.shift ? "column" : "row");
    else return false;
    return true;
  }

  /** Whether the key that makes a letter a command is down, alone: Cmd on macOS, Ctrl elsewhere. */
  private static mod(input: Electron.Input): boolean {
    return (MAC ? input.meta && !input.control : input.control && !input.meta) && !input.alt;
  }

  /** The window reports where each pane of the tab on show is, in its own coordinates. */
  setRects(rects: ReadonlyMap<string, Rect>): void {
    const mine = panes(this.cur.root);
    this.rects = new Map([...rects].filter(([id]) => mine.some((p) => p.id === id)));
    this.apply(this.activateLater);
  }

  /**
   * End of session: close every page and every window the session itself opened (apps it started,
   * and the further windows it opened files in), forget the apps and the rules, and leave one empty
   * tab. Apps that were already running are left as they were.
   */
  clear(): void {
    for (const t of this.items) {
      if (t.kind === "web") this.destroy(t);
      else if (t.dock !== t.app.exe && !this.started.has(t.app.exe)) this.closeWindow(t.dock);
    }
    for (const exe of this.started) {
      log("close app", exe);
      this.guard.closeApp(exe);
    }
    this.started.clear();
    // All at once, which also puts back the windows that were minimised while their tab was off show.
    this.guard.undock();
    this.known.clear();
    this.asked.clear();
    this.docked.clear();
    this.items = [];
    this.setups = [];
    this.cur = this.addSetup(null);
    this.rects.clear();
    this.rules = [];
    this.apply(false);
    this.hooks.changed();
  }

  // ---- internals ----

  private item(id: string | null): Item | undefined {
    return id ? this.items.find((t) => t.id === id) : undefined;
  }

  /** The page in the focused pane. */
  private page(): Page | undefined {
    const item = this.item(this.activeId());
    return item?.kind === "web" ? item : undefined;
  }

  private pane(): PaneNode {
    return panes(this.cur.root).find((p) => p.id === this.cur.focused)!;
  }

  /** The pane of the tab on show that holds an item. */
  private paneOf(itemId: string): PaneNode | undefined {
    return panes(this.cur.root).find((p) => p.item === itemId);
  }

  private addSetup(item: string | null): Setup {
    const pane: PaneNode = { kind: "pane", id: `p${++this.paneSeq}`, item };
    const setup: Setup = { id: `t${++this.setupSeq}`, root: pane, focused: pane.id };
    this.setups.push(setup);
    return setup;
  }

  /** Put a new pane beside the focused one, to its right or below, and focus it. */
  private splitWith(dir: SplitDir, item: string | null): void {
    const fresh: PaneNode = { kind: "pane", id: `p${++this.paneSeq}`, item };
    this.cur.root = splitAt(this.cur.root, this.cur.focused, dir, fresh, `s${++this.paneSeq}`);
    this.cur.focused = fresh.id;
  }

  /** Take what a pane shows out of it. A page is closed; an app stays allowed. */
  private empty(pane: PaneNode): void {
    const item = this.item(pane.item);
    pane.item = null;
    if (item?.kind !== "web") return;
    this.items.splice(this.items.indexOf(item), 1);
    this.destroy(item);
  }

  private info(t: Item): ItemInfo {
    if (t.kind === "app") return { id: t.id, kind: "app", title: t.label ?? t.app.name, url: "", loading: false, canBack: false, canForward: false, running: this.guard.hasWindow(t.app.exe) };
    const wc = t.view.webContents;
    const url = t.blockedUrl ?? wc.getURL();
    const internal = isInternal(url);
    return {
      id: t.id,
      kind: "web",
      title: t.blockedUrl ? "Blocked" : wc.getTitle() || (internal ? "" : url) || "Loading",
      url: internal ? "" : url,
      loading: wc.isLoading(),
      canBack: wc.navigationHistory.canGoBack(),
      canForward: wc.navigationHistory.canGoForward(),
      running: true,
    };
  }

  private create(url: string): string {
    const view = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true } });
    const page: Page = { kind: "web", id: `w${++this.pageSeq}`, view, attached: false, blockedUrl: null };
    const wc = view.webContents;
    const changed = () => this.hooks.changed();
    wc.on("page-title-updated", changed);
    wc.on("did-start-loading", changed);
    wc.on("did-stop-loading", changed);
    wc.on("did-navigate", (_e, to) => {
      if (!isInternal(to)) page.blockedUrl = null;
      changed();
    });
    // Single-page sites move between pages without a request; hold those moves to the rules too.
    wc.on("did-navigate-in-page", (_e, to, isMainFrame) => {
      if (isMainFrame && !allows(this.rules, to)) this.showBlocked(page, to);
      else changed();
    });
    wc.setWindowOpenHandler(({ url: to }) => {
      this.openWeb(to);
      return { action: "deny" };
    });
    wc.on("before-input-event", (event, input) => {
      if (this.shortcut(input)) return event.preventDefault();
      if (input.type !== "keyDown" || input.alt) return;
      const key = input.key.toLowerCase();
      if (key === "l" && Tabs.mod(input)) this.hooks.focusUi("address");
      // Ctrl on macOS too, where Cmd+` belongs to the system.
      else if (key === "`" && input.control) this.hooks.focusUi("chat");
      else return;
      event.preventDefault();
    });
    // Clicking into a page moves the focus to its pane.
    wc.on("focus", () => this.focusPane(this.paneOf(page.id)?.id, false));
    this.items.push(page);
    void wc.loadURL(url).catch(() => {});
    return page.id;
  }

  private destroy(page: Page): void {
    this.win.contentView.removeChildView(page.view);
    page.view.webContents.close();
  }

  private showBlocked(page: Page, url: string): void {
    if (page.view.webContents.isDestroyed()) return;
    page.blockedUrl = url;
    this.hooks.blocked(url);
    void page.view.webContents.loadFile(path.join(this.uiDir, "blocked.html"), { query: { u: url } }).catch(() => {});
    this.hooks.changed();
  }

  /** Each item on show with the place of its pane, for panes the window has drawn. */
  private shown(): Map<Item, Rect> {
    const out = new Map<Item, Rect>();
    for (const p of panes(this.cur.root)) {
      const item = this.item(p.item);
      const rect = this.rects.get(p.id);
      if (item && rect && rect.width > 0 && rect.height > 0) out.set(item, rect);
    }
    return out;
  }

  /**
   * Make the screen match the tab on show: pages placed over their panes, app windows docked over
   * theirs, everything else taken away. `activate` also gives the keyboard to the focused pane.
   */
  private apply(activate: boolean): void {
    const shown = this.shown();
    for (const t of this.items) {
      if (t.kind !== "web") continue;
      const rect = shown.get(t);
      if (rect) {
        if (!t.attached) this.win.contentView.addChildView(t.view);
        t.view.setBounds(rect);
      } else if (t.attached) this.win.contentView.removeChildView(t.view);
      t.attached = !!rect;
    }
    const apps = [...shown.keys()].filter((t): t is AppWin => t.kind === "app");
    // A window that leaves the screen with its tab keeps its dock, so the same window returns to it.
    for (const dock of [...this.asked]) {
      if (apps.some((t) => t.dock === dock)) continue;
      this.guard.hide(dock);
      this.asked.delete(dock);
      this.docked.delete(dock);
    }
    const held = (id: string) => this.setups.some((s) => panes(s.root).some((p) => p.item === id));
    // A further window opened for a file is closed when its last pane goes: Focus opened it, so Focus closes it.
    for (const t of [...this.items]) {
      if (t.kind !== "app" || t.dock === t.app.exe || held(t.id)) continue;
      this.closeWindow(t.dock);
      this.items.splice(this.items.indexOf(t), 1);
    }
    // A dock that no pane of any tab holds any more is let go.
    for (const dock of [...this.known]) {
      if (held(`a:${dock}`)) continue;
      this.guard.undock(dock);
      this.known.delete(dock);
    }
    const focused = this.item(this.activeId());
    if (activate) this.activateLater = !!focused && !shown.has(focused);
    if (this.guard.mode === "off") {
      // Nothing can dock a window without the guard; starting the app is the most we can do.
      if (activate && focused?.kind === "app") launch(focused.app);
    } else if (apps.length) {
      // Debounced: the panes change many times while a divider is being dragged.
      this.dockActivate ||= activate;
      if (this.dockTimer) clearTimeout(this.dockTimer);
      this.dockTimer = setTimeout(() => this.dock(), activate ? 0 : 80);
    }
    if (activate && focused?.kind === "web" && shown.has(focused)) focused.view.webContents.focus();
  }

  private dock(): void {
    this.dockTimer = null;
    const activate = this.dockActivate;
    this.dockActivate = false;
    for (const [item, rect] of this.shown()) if (item.kind === "app") this.askDock(item, rect, activate && item.id === this.activeId());
  }

  private closeWindow(dock: string): void {
    log("close", dock);
    this.guard.close(dock);
  }

  private askDock(item: AppWin, rect: Rect, activate: boolean): void {
    this.known.add(item.dock);
    this.asked.add(item.dock);
    this.guard.dock(item.dock, this.screenRect(rect), activate);
  }

  private shownApp(dock: string): [AppWin, Rect] | undefined {
    for (const [item, rect] of this.shown()) if (item.kind === "app" && item.dock === dock) return [item, rect];
    return undefined;
  }

  /**
   * The guard's answer to a dock request. If the app has no window, start it; the guard reports
   * when a window appears (onWindows) and it is docked then, however long the app takes to open.
   */
  private onDocked(dock: string, ok: boolean): void {
    const shown = this.shownApp(dock);
    if (!shown) return;
    if (ok) {
      if (!this.docked.has(dock)) log("docked", dock);
      this.docked.add(dock);
      return;
    }
    this.docked.delete(dock);
    // A dock waiting for a further window of a running app waits for whoever opened the file; only an
    // app with no window at all is started. Layout changes ask many times over; launch() starts it once.
    const app = shown[0].app;
    if (this.guard.hasWindow(app.exe)) return;
    if (launch(app)) this.started.add(app.exe);
    else if (!app.launch && !this.unstartable.has(app.exe)) {
      this.unstartable.add(app.exe);
      log("cannot start", app.exe);
    }
  }

  private onWindows(): void {
    for (const [item, rect] of this.shown()) {
      if (item.kind !== "app") continue;
      if (!this.guard.hasWindow(item.app.exe)) this.docked.delete(item.dock);
      else if (!this.docked.has(item.dock)) this.askDock(item, rect, item.id === this.activeId());
    }
    this.hooks.changed();
  }

  /** A pane's place on screen in what the guard positions windows in: physical pixels on Windows, and the points this window is already measured in on macOS. */
  private screenRect(rect: Rect): Rect {
    const c = this.win.getContentBounds();
    const r = { x: c.x + rect.x, y: c.y + rect.y, width: rect.width, height: rect.height };
    return process.platform === "win32" ? screen.dipToScreenRect(this.win, r) : r;
  }
}
