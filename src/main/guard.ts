import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import type { Rect } from "../shared";

export interface GuardEvents {
  /** A window outside the allowlist took the foreground and was sent back. */
  bounced: [exe: string, title: string];
  /** Which allowed apps currently have a window. */
  windows: [exes: string[]];
  /** Whether a dock has a window. A dock is named by its app's executable, plus "#n" for a further window of the same app. */
  docked: [dock: string, ok: boolean];
  /** A docked window had gone from view (hidden, minimised, no longer on top) and was brought back. */
  redock: [dock: string, why: string];
  /** The foreground went to the focus window, an allowed app or a system window. `dock` names the dock that holds the window, if one does. */
  fg: [kind: "home" | "app" | "system", exe: string, dock: string];
  /** A dock's window was taken off show with its tab; `ok` is false if it is somehow still on screen. */
  hidden: [dock: string, ok: boolean];
  /** Ctrl+Alt+arrow, pressed anywhere while locked. */
  nav: [dir: "left" | "right" | "up" | "down"];
  /** Ctrl+Alt+Enter, pressed anywhere while locked. */
  fit: [];
  /** Ctrl+Alt+Space, pressed anywhere while locked: show or hide the chat. */
  chat: [];
  /** The guard process started or stopped. */
  mode: [mode: "live" | "dry" | "off"];
  /** The guard is waiting for the operating system to let it work (macOS: Accessibility). */
  permission: [what: string];
  /** Something the guard could not do. */
  error: [what: string];
}

/**
 * The focus-guard helper process (guard/Guard.cs on Windows, guard/Guard.swift on macOS): key
 * blocking, foreground policy, docking. It undoes everything when its stdin closes, so the lock
 * can never outlive this app. If it dies while a session is locked it is started again and brought
 * back to the same state.
 */
export class Guard extends EventEmitter<GuardEvents> {
  mode: "live" | "dry" | "off" = "off";
  private child: ChildProcessWithoutNullStreams | null = null;
  private lockedHome: string | null = null;
  private allowed: string[] = [];
  private running: string[] = [];
  private stopping = false;
  private restarts = 0;

  constructor(
    private exe: string,
    private dry: boolean,
  ) {
    super();
  }

  start(): void {
    if (this.child || this.stopping) return;
    if (!existsSync(this.exe)) {
      this.setMode("off");
      return;
    }
    const child = spawn(this.exe, this.dry ? ["--dry"] : [], { windowsHide: true });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.onLine(line));
    child.on("error", () => this.onExit(child));
    child.on("exit", () => this.onExit(child));
    // Restore the state a crashed guard was holding.
    if (this.allowed.length) this.write("allow", ...this.allowed);
    if (this.lockedHome) this.write("lock", this.lockedHome);
  }

  stop(): void {
    this.stopping = true;
    this.child?.stdin.end();
    this.child = null;
  }

  /** Begin enforcing. `home` names the focus window to the guard: its window handle on Windows, its process id on macOS. */
  lock(home: string): void {
    this.lockedHome = home;
    this.write("lock", home);
  }

  unlock(): void {
    this.lockedHome = null;
    this.allowed = [];
    this.write("unlock");
    this.write("allow");
  }

  allow(exes: string[]): void {
    this.allowed = [...exes];
    this.write("allow", ...exes);
  }

  /** Keep an allowed app's window on show above the focus window and inside the given screen rectangle (its pane, in the guard's own units: see Tabs.screenRect). Within it the window keeps the size and place the user gives it. Several apps can be docked at once. */
  dock(dock: string, r: Rect, activate: boolean): void {
    this.write("dock", dock, String(Math.round(r.x)), String(Math.round(r.y)), String(Math.round(r.width)), String(Math.round(r.height)), activate ? "1" : "0");
  }

  /** Once: size a docked app's window to cover the given screen rectangle. */
  fit(dock: string, r: Rect): void {
    this.write("fit", dock, String(Math.round(r.x)), String(Math.round(r.y)), String(Math.round(r.width)), String(Math.round(r.height)));
  }

  /** Take a dock's window off show without forgetting which window it is; docking it again brings the same one back. */
  hide(dock: string): void {
    this.write("hide", dock);
  }

  /** Ask a dock's window to close, as its close button would. */
  close(dock: string): void {
    this.write("close", dock);
  }

  /** Ask every window of an allowed app to close. */
  closeApp(exe: string): void {
    this.write("closeapp", exe);
  }

  /** Release one dock's window, or all of them. */
  undock(dock?: string): void {
    if (dock) this.write("undock", dock);
    else this.write("undock");
  }

  home(): void {
    this.write("home");
  }

  hasWindow(exe: string): boolean {
    return this.running.includes(exe);
  }

  /** Ask which allowed apps have windows right now; resolves with the fresh list (or the last known one if the guard is off). */
  probe(): Promise<string[]> {
    if (!this.child) return Promise.resolve(this.running);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("windows", done);
        resolve(this.running);
      }, 2000);
      const done = (exes: string[]) => {
        clearTimeout(timer);
        resolve(exes);
      };
      this.once("windows", done);
      this.write("probe");
    });
  }

  private write(...fields: string[]): void {
    if (!this.child?.stdin.writable) return;
    this.child.stdin.write(fields.map((f) => f.replace(/[\t\r\n]/g, " ")).join("\t") + "\n");
  }

  private onLine(line: string): void {
    const [kind, ...rest] = line.split("\t");
    switch (kind) {
      case "ready":
        this.restarts = 0;
        this.setMode(rest[0] === "dry" ? "dry" : "live");
        break;
      case "bounced":
        this.emit("bounced", rest[0] ?? "unknown", rest[1] ?? "");
        break;
      case "windows":
        this.running = rest.filter(Boolean);
        this.emit("windows", this.running);
        break;
      case "docked":
        this.emit("docked", rest[0] ?? "", rest[1] === "1");
        break;
      case "hidden":
        this.emit("hidden", rest[0] ?? "", rest[1] === "1");
        break;
      case "redock":
        this.emit("redock", rest[0] ?? "", rest[1] ?? "");
        break;
      case "fg":
        if (rest[0] === "home" || rest[0] === "app" || rest[0] === "system") this.emit("fg", rest[0], rest[1] ?? "", rest[2] ?? "");
        break;
      case "nav":
        if (rest[0] === "left" || rest[0] === "right" || rest[0] === "up" || rest[0] === "down") this.emit("nav", rest[0]);
        break;
      case "fit":
        this.emit("fit");
        break;
      case "chat":
        this.emit("chat");
        break;
      case "permission":
        this.emit("permission", rest[0] ?? "");
        break;
      case "error":
        this.emit("error", rest.join(" "));
        break;
    }
  }

  private onExit(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) return;
    this.child = null;
    this.running = [];
    this.setMode("off");
    if (this.stopping) return;
    // Back off so a guard that cannot start does not spin.
    const delay = Math.min(10_000, 500 * 2 ** this.restarts++);
    setTimeout(() => this.start(), delay);
  }

  private setMode(mode: "live" | "dry" | "off"): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.emit("mode", mode);
  }
}
