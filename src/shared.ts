/** Types and channel names shared by the main process, the preload script and the window. */

/** Something a pane can show: a web page, or an allowed app's window. */
export interface ItemInfo {
  id: string;
  kind: "web" | "app";
  title: string;
  /** Address shown for a web page; empty for an app. */
  url: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** An app whose program has a window open. Always true for web pages. */
  running: boolean;
}

/** A tab: one arrangement of panes. */
export interface SetupInfo {
  id: string;
  title: string;
}

export interface UiState {
  locked: boolean;
  goal: string;
  startedAt: number;
  /** Short progress text such as "43 due", when the goal can be measured. */
  progress: string | null;
  /** The tabs, each a setup of panes, and the one on show. */
  setups: SetupInfo[];
  setup: string;
  /** Every open page and allowed app window, whichever tab it is in. */
  items: ItemInfo[];
  /** What the focused pane shows. */
  active: string | null;
  /** How the tab on show divides the work area, and which pane has the focus. */
  layout: LayoutNode;
  pane: string;
  sites: string[];
  /** The setups saved in earlier sessions, each with a line saying what it holds. */
  saved: { name: string; detail: string }[];
  /** live: keys and windows are enforced. dry: the guard only reports. off: the guard is missing, so only the window is locked. */
  guard: "live" | "dry" | "off";
}

export type ChatEvent =
  | { t: "user"; text: string }
  | { t: "partial"; text: string }
  | { t: "assistant"; text: string }
  /** Something the app did, shown as a quiet line: a lock, an allowed site, a blocked window. */
  | { t: "note"; text: string; tone?: "good" | "warn" }
  | { t: "busy"; busy: boolean }
  | { t: "error"; text: string };

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SplitDir = "row" | "column";

export interface PaneNode {
  kind: "pane";
  id: string;
  /** The page or app shown here; null while the pane is empty and offers a choice. */
  item: string | null;
}

export interface SplitNode {
  kind: "split";
  id: string;
  /** row: a left of b. column: a above b. */
  dir: SplitDir;
  /** The share of the space that goes to a, between 0 and 1. */
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
}

/** The work area as a tree of splits whose leaves are panes, as in a terminal with split panes. */
export type LayoutNode = PaneNode | SplitNode;

export type TabCommand =
  /** Show a tab (a setup of panes). */
  | { t: "select"; id: string }
  | { t: "close"; id: string }
  /** A new tab with one empty pane. */
  | { t: "new" }
  /** Open an address in a tab of its own (a link clicked in the chat). */
  | { t: "open"; url: string }
  /** Load an address in a pane (the focused one by default); an empty pane gets a page. */
  | { t: "go"; url: string; pane?: string }
  /** Put an allowed app in an empty pane. */
  | { t: "show"; id: string; pane: string }
  | { t: "back" }
  | { t: "forward" }
  | { t: "reload" }
  /** Split the focused pane; the new pane starts empty. */
  | { t: "split"; dir: SplitDir }
  | { t: "closePane" }
  /** Keep the tab on show under a name. */
  | { t: "save"; name: string }
  /** Open a saved setup. One that needs more than the lockdown allows is put to Claude instead. */
  | { t: "setup"; name: string }
  | { t: "fit" }
  /** Give a pane the focus and the keyboard. */
  | { t: "pane"; id: string }
  /** A divider was dragged. */
  | { t: "ratio"; id: string; ratio: number };

/** Where the main process asks the window to put the cursor; "toggleChat" shows or hides the chat panel. */
export type UiFocus = "chat" | "address" | "toggleChat";

export interface FocusApi {
  send(text: string): void;
  stop(): void;
  /** The user has started writing a message. */
  typing(): void;
  tab(cmd: TabCommand): void;
  /** Where each pane is, in the window's own coordinates. */
  layout(rects: Record<string, Rect>): void;
  ready(): void;
  onState(fn: (s: UiState) => void): void;
  onChat(fn: (e: ChatEvent) => void): void;
  onFocus(fn: (where: UiFocus) => void): void;
}
