import { app, BrowserWindow, ipcMain, Menu, screen } from "electron";
import path from "node:path";
import type { ChatEvent, Rect, TabCommand } from "../shared";
import { Agent, toolHandlers, type ToolName } from "./agent";
import { Guard } from "./guard";
import { Lockdown } from "./lockdown";
import { log, openLog } from "./log";
import { Tabs } from "./tabs";

const here = import.meta.dirname;
const root = path.join(here, "..");
const uiDir = path.join(here, "ui");

/**
 * Test mode: the window never takes over the screen or the foreground, the guard only reports, and
 * a message of the form "/tool name {json}" calls a tool directly instead of going to Claude.
 */
const TEST = process.env.FOCUS_TEST === "1";
const MAC = process.platform === "darwin";
if (process.env.FOCUS_DATA) app.setPath("userData", process.env.FOCUS_DATA);

// An error nobody caught goes to the log instead of Electron's error box: a modal box in the
// middle of a lockdown helps nobody, and the log is where it can be worked out afterwards.
openLog(path.join(app.getPath("userData"), "focus.log"));
process.on("uncaughtException", (e) => log("error", e.stack ?? String(e)));
process.on("unhandledRejection", (e) => log("error", "unhandled rejection", e instanceof Error ? (e.stack ?? e.message) : String(e)));

if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(main);

/**
 * macOS cannot hold another app's window above this one, so for the length of a lock this window
 * goes one level below ordinary windows instead: every app window the guard has not hidden is then
 * in front of it, whichever has the keyboard. It also shows on every desktop, so none is a way out.
 */
function below(win: BrowserWindow): void {
  win.setAlwaysOnTop(true, "normal", -1);
  win.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
}

function main(): void {
  // macOS routes copy, paste and the like through the menu bar, so it gets the least menu that keeps them working.
  // Nothing in it hides or minimises the window, and Quit goes through the window's close, which a lock refuses.
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([{ label: "Focus", submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }] }, { role: "editMenu" }]) : null);
  log("start");
  const win = new BrowserWindow({
    width: 760,
    height: 720,
    minWidth: 480,
    minHeight: 400,
    show: false,
    backgroundColor: "#181818",
    title: "Focus",
    webPreferences: { preload: path.join(here, "preload.cjs"), sandbox: true, contextIsolation: true },
  });
  const covers: BrowserWindow[] = [];
  /** macOS: where the window was before the lock spread it over the screen. */
  let before: Electron.Rectangle | null = null;
  let quitting = false;

  const emit = (e: ChatEvent) => {
    if (!win.isDestroyed()) win.webContents.send("chat", e);
  };
  const pushState = () => {
    if (!win.isDestroyed()) win.webContents.send("state", lockdown.state());
  };

  const guard = new Guard(path.join(root, "guard", "bin", MAC ? "focus-guard" : "focus-guard.exe"), TEST || process.env.FOCUS_GUARD_DRY === "1");
  const tabs = new Tabs(win, guard, uiDir, {
    changed: pushState,
    blocked: (url) => lockdown.refuse(url),
    focusUi: (where) => {
      // Asked for from inside a docked app, the keyboard is with that app's window until the window here takes it.
      if (!win.isFocused()) {
        guard.home();
        if (MAC && !TEST) app.focus({ steal: true });
      }
      win.webContents.focus();
      win.webContents.send("focus", where);
    },
  });
  const lockdown = new Lockdown(
    app.getPath("userData"),
    tabs,
    guard,
    {
      enter: () => {
        if (!TEST) {
          // Other monitors go dark so the session is the only thing on screen.
          const mine = screen.getDisplayMatching(win.getBounds()).id;
          for (const d of screen.getAllDisplays()) {
            if (d.id === mine) continue;
            const cover = new BrowserWindow({ ...d.bounds, frame: false, backgroundColor: "#000000", skipTaskbar: true, focusable: false, resizable: false, show: false });
            cover.setBounds(d.bounds);
            if (MAC) below(cover);
            cover.showInactive();
            covers.push(cover);
          }
          if (MAC) {
            // No full screen here: a full-screen window has a desktop to itself, where no app's window could join it.
            // Instead the window fills the screen below the menu bar, which the docked apps need for their menus.
            before = win.getBounds();
            below(win);
            win.setWindowButtonVisibility(false);
            win.setFullScreenable(false);
            win.setBounds(screen.getDisplayMatching(before).workArea);
            win.setResizable(false);
            win.setMovable(false);
            app.focus({ steal: true });
          } else win.setFullScreen(true);
          win.focus();
        }
        // The guard knows the window by its handle on Windows, and by the process that owns it on macOS.
        guard.lock(MAC ? String(process.pid) : win.getNativeWindowHandle().readBigUInt64LE(0).toString());
      },
      leave: () => {
        for (const c of covers.splice(0)) c.destroy();
        if (TEST) return;
        if (!MAC) return win.setFullScreen(false);
        win.setAlwaysOnTop(false);
        win.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true });
        win.setResizable(true);
        win.setMovable(true);
        win.setFullScreenable(true);
        win.setWindowButtonVisibility(true);
        if (before) win.setBounds(before);
        before = null;
      },
    },
    { changed: pushState, note: (text, tone) => emit({ t: "note", text, tone }) },
  );
  const agent = new Agent(path.join(app.getPath("userData"), "agent"), lockdown, { emit });
  const handlers = toolHandlers(lockdown);

  guard.on("mode", pushState);
  let asked = false;
  guard.on("permission", () => {
    log("guard", "waiting for permission");
    if (asked) return;
    asked = true;
    emit({ t: "note", tone: "warn", text: "macOS has to allow Focus to hold windows and keys: System Settings > Privacy & Security > Accessibility, and switch on the app that started Focus (Terminal, if you ran npm start). Until then a lock can only hide other apps." });
  });
  // The menu bar and the Dock can change size under a lock; the window keeps to what is left.
  screen.on("display-metrics-changed", () => {
    if (MAC && !TEST && lockdown.locked) win.setBounds(screen.getDisplayMatching(win.getBounds()).workArea);
  });
  guard.start();
  setInterval(() => lockdown.heartbeat(), 60_000);

  ipcMain.on("ready", () => {
    pushState();
    if (!TEST) agent.warm();
  });
  ipcMain.on("chat:send", (_e, text: string) => {
    if (typeof text !== "string" || !text.trim()) return;
    const direct = TEST ? /^\/tool (\w+) (.*)$/s.exec(text) : null;
    if (!direct) return agent.send(text.trim());
    const fn = handlers[direct[1] as ToolName] as ((a: unknown) => Promise<string>) | undefined;
    emit({ t: "user", text });
    Promise.resolve()
      .then(() => {
        if (!fn) throw new Error(`No tool named ${direct[1]}`);
        return fn(JSON.parse(direct[2] ?? "{}"));
      })
      .then(
        (out) => emit({ t: "assistant", text: out }),
        (e: unknown) => emit({ t: "error", text: e instanceof Error ? e.message : String(e) }),
      );
  });
  ipcMain.on("chat:stop", () => agent.stop());
  // Claude is shut down when idle; starting it as the user begins to type hides the startup time.
  ipcMain.on("chat:typing", () => agent.warm());
  ipcMain.on("layout", (_e, rects: Record<string, Rect>) => {
    const whole = (n: number) => (Number.isFinite(n) ? Math.round(n) : 0);
    tabs.setRects(new Map(Object.entries(rects).map(([id, r]) => [id, { x: whole(r.x), y: whole(r.y), width: whole(r.width), height: whole(r.height) }])));
  });
  ipcMain.on("tab", (_e, cmd: TabCommand) => {
    // Tabs exist only inside a lockdown.
    if (!lockdown.locked) return;
    switch (cmd.t) {
      case "select":
        return tabs.select(cmd.id);
      case "close":
        return tabs.close(cmd.id);
      case "new":
        return tabs.newTab();
      case "open":
        return void tabs.openWeb(cmd.url);
      case "go":
        return tabs.go(cmd.url, cmd.pane);
      case "show":
        return tabs.show(cmd.id, cmd.pane);
      case "back":
        return tabs.back();
      case "forward":
        return tabs.forward();
      case "reload":
        return tabs.reload();
      case "split":
        return tabs.split(cmd.dir === "column" ? "column" : "row");
      case "closePane":
        return tabs.closePane();
      case "save":
        try {
          lockdown.saveSetup(String(cmd.name));
        } catch (e) {
          emit({ t: "error", text: e instanceof Error ? e.message : String(e) });
        }
        return;
      case "setup":
        // Within what is already allowed it simply opens; anything more is Claude's call, like every other site and app.
        if (!lockdown.setupWithinLock(String(cmd.name))) return agent.send(`Open my saved setup "${cmd.name}".`);
        return void lockdown.openSetup(String(cmd.name)).catch((e: unknown) => emit({ t: "error", text: e instanceof Error ? e.message : String(e) }));
      case "fit":
        return tabs.fit();
      case "pane":
        return tabs.focusPane(cmd.id);
      case "ratio":
        return tabs.setRatio(cmd.id, cmd.ratio);
    }
  });

  // While locked the window cannot be closed, minimised or taken out of full screen: the way out is to ask.
  win.on("close", (e) => {
    if (lockdown.locked && !quitting) {
      e.preventDefault();
      emit({ t: "note", text: "Locked. Ask to leave.", tone: "warn" });
      win.webContents.send("focus", "chat");
    }
  });
  win.on("minimize", () => {
    if (lockdown.locked) win.restore();
  });
  win.on("leave-full-screen", () => {
    if (lockdown.locked && !TEST && !MAC) win.setFullScreen(true);
  });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const key = input.key.toLowerCase();
    if (lockdown.locked && (key === "f11" || (input.alt && key === "f4"))) return event.preventDefault();
    if (lockdown.locked && tabs.shortcut(input)) event.preventDefault();
  });
  // The window is the app's own page and never navigates anywhere else.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("closed", () => {
    quitting = true;
    agent.close();
    guard.stop();
    app.quit();
  });
  app.on("second-instance", () => {
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  void win.loadFile(path.join(uiDir, "index.html"));
  win.once("ready-to-show", () => {
    if (TEST) {
      // Parked mostly off screen and never activated, so a test run does not disturb whoever is at the machine.
      const area = screen.getPrimaryDisplay().workArea;
      win.setBounds({ x: area.x + area.width - 80, y: area.y + area.height - 80, width: 1200, height: 800 });
      win.showInactive();
    } else win.show();
  });
}
