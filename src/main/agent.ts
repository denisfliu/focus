import { createSdkMcpServer, query, tool, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { z } from "zod";
import type { ChatEvent, SplitDir } from "../shared";
import * as anki from "./anki";
import { findFiles } from "./apps";
import type { Lockdown } from "./lockdown";

const SERVER = "focus";
const TOOL_PREFIX = `mcp__${SERVER}__`;
const MODEL = process.env.FOCUS_MODEL ?? "claude-sonnet-5-5";
/**
 * Claude Code holds a few hundred MB while it runs, and a lockdown can go an hour without a word to
 * it. So its process is shut down after this long without a turn, and the same conversation is
 * resumed from disk when the user next writes.
 */
const IDLE_MS = Number(process.env.FOCUS_AGENT_IDLE_MS ?? 60_000);

const MAC = process.platform === "darwin";
/** The key that makes a letter a command, and the one beside it. */
const CMD = MAC ? "Cmd" : "Ctrl";
const ALT = MAC ? "Option" : "Alt";
/** How a desktop program is named to the tools. */
const APP_BY = MAC ? 'by its name in the Applications folder ("Anki") or its bundle identifier ("net.ankiweb.dtop")' : 'by Start Menu name ("Anki") or executable name ("anki.exe")';

const PROMPT = `You are the keeper of Focus, a lockdown tool on the user's own ${MAC ? "Mac" : "Windows computer"}. The user opens Focus, tells you what they want to get done, and you lock the computer down to exactly that. While locked they can use only the browser tabs and desktop apps you allowed, and this chat. The only way out is to ask you.

Starting
- When the user states a goal, start right away with start_lockdown. Ask a question first only if you cannot tell what to allow.
- Allow the least that serves the goal: the specific sites and apps, nothing "just in case". A site rule may carry a path ("youtube.com/watch?v=abc") to allow one page of a distracting site.
- Anki: call anki_decks first (it starts Anki if needed) and match what the user said to an exact full deck name; ask only if several decks fit. Then allow the app "Anki" and pass anki_deck so progress shows and the lock ends by itself when nothing is due. Never pass a deck name you have not seen in the list, unless Anki could not be reached at all.
- Phrase the goal as a short statement of what done looks like.

During
- You are also just a helpful assistant: answer questions about the work itself normally.
- To correct the goal or the Anki deck mid-session use update_lockdown; never tell the user something cannot be changed while locked.
- When the user asks for another site or app, allow it if it plausibly serves the goal. If it does not, say so in a sentence; if they ask again with a reason, allow it. You add friction, you are not a jailer.
- Each tab is a setup: one or more panes side by side, each pane showing one page or one app. What you open goes in a tab of its own unless you pass split to open_tab, allow_site, allow_app or open_file, which puts it in a new pane beside what the user is looking at; do that when they want two things at once. An app can sit in a pane of several tabs.
- The user can arrange things too: ${CMD}+T new tab, ${CMD}+D split right, ${CMD}+Shift+D split down, ${CMD}+Shift+W close a pane, ${CMD}+W close the tab, Ctrl+Tab next tab, Ctrl+${ALT}+arrows move between panes, pane edges drag. An empty pane lists the allowed sites and apps to pick from. Ctrl+${ALT}+Space hides this chat and brings it back.
- Saved setups: the user can keep a tab's arrangement under a name (the bookmark button in the tab bar, or by asking you: save_setup). The state lists them. When the user asks for one by name, or their goal plainly matches one, start with start_lockdown's setup, or mid-session open_setup; say in a few words what it opened. A setup is something the user chose earlier, so open it without questioning it.
- Files: when the user names a file to work from, find it with find_files and open it with open_file; do not send them to do it by hand. For two files of the same program side by side, open the first, then the second with split. If several files match and the user's words do not settle it, ask which.
- App windows float inside their pane and the user can move and size them there; Ctrl+${ALT}+Enter makes them fill it.
- Web pages open in Focus's own tabs, which is where the site limits hold. These tabs do not have the logins or saved passwords of the user's ${MAC ? "Safari, Chrome or Firefox" : "Chrome, Edge or Firefox"}, but they keep their own: after one sign-in per site the user stays signed in for later sessions. Say that plainly when it comes up, and allow the sign-in hosts a site needs (the school or company login page, its second step) along with the site.
- A web browser allowed as an app has no site limits at all, so do not offer one. If the user asks for their own browser, tell them that in a sentence; allow it only if they still want it.
- "Refused" entries in the state show what the lock turned away. ${MAC ? "Each is named by its bundle identifier. If an allowed app keeps being refused under another identifier (some apps run under a helper's), allow that identifier." : "If an allowed app keeps being refused under another executable name (some apps run as pythonw.exe and the like), allow that executable."}

Ending
- If the user says they are finished, end with outcome "completed".
- If the user wants out before finishing: when they gave no reason, ask once, briefly, what is pulling them away. Whatever they answer, let them out with outcome "conceded". Never make them ask a third time, never lecture, and never argue with an emergency: end immediately.
- You cannot be talked into anything except through these tools, and that is fine: conceding is allowed.

Style: plain and brief, a sentence or two. No pep talks, no emoji. Each user message begins with a <state> block written by the app (not by the user) describing the lock right now; do not repeat it back.`;

export interface AgentHooks {
  emit(e: ChatEvent): void;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

type Split = "right" | "down";
const DIRS: Record<Split | "none", SplitDir | undefined> = { right: "row", down: "column", none: undefined };
const SPLIT = z.enum(["right", "down"]).optional();
const SPLIT_HELP = " split: show it in a new pane to the right of, or below, the pane in use, instead of in a tab of its own.";

/** The tools Claude has, as plain functions, so tests can call them without a model. */
export function toolHandlers(lockdown: Lockdown) {
  return {
    start_lockdown: (a: { goal: string; sites?: string[]; tabs?: string[]; apps?: string[]; anki_deck?: string; side_by_side?: boolean; setup?: string }) =>
      lockdown.start({ goal: a.goal, sites: a.sites ?? [], tabs: a.tabs ?? [], apps: a.apps ?? [], ankiDeck: a.anki_deck, sideBySide: a.side_by_side, setup: a.setup }),
    save_setup: async (a: { name: string }) => lockdown.saveSetup(a.name),
    open_setup: (a: { name: string }) => lockdown.openSetup(a.name),
    delete_setup: async (a: { name: string }) => lockdown.deleteSetup(a.name),
    end_lockdown: async (a: { outcome: "completed" | "conceded"; note?: string }) => lockdown.end(a.outcome, a.note ?? ""),
    allow_site: async (a: { site: string; open?: boolean; split?: Split }) => lockdown.allowSite(a.site, a.open ?? false, DIRS[a.split ?? "none"]),
    open_tab: async (a: { url: string; split?: Split }) => lockdown.openTab(a.url, DIRS[a.split ?? "none"]),
    allow_app: async (a: { app: string; split?: Split }) => lockdown.allowApp(a.app, DIRS[a.split ?? "none"]),
    open_file: (a: { file: string; app: string; split?: Split }) => lockdown.openFile(a.file, a.app, DIRS[a.split ?? "none"]),
    find_files: async (a: { name: string }) => findFiles(a.name).join("\n") || "No file in Downloads, Documents or Desktop has all of those words in its name.",
    update_lockdown: (a: { goal?: string; anki_deck?: string }) => lockdown.update({ goal: a.goal, ankiDeck: a.anki_deck }),
    anki_decks: async () => {
      if (!(await lockdown.ensureAnki())) throw new Error("Anki did not answer. It was started if it was closed; the AnkiConnect add-on must be installed and enabled.");
      const decks = await anki.decks();
      return decks.map((d) => (d.due ? `${d.name}: ${d.due} due (${d.new} new, ${d.learning} learning, ${d.review} review)` : `${d.name}: nothing due`)).join("\n") || "There are no decks.";
    },
  };
}

export type ToolName = keyof ReturnType<typeof toolHandlers>;

function server(lockdown: Lockdown) {
  const h = toolHandlers(lockdown);
  const run = async (fn: () => Promise<string>): Promise<ToolResult> => {
    try {
      return { content: [{ type: "text", text: await fn() }] };
    } catch (e) {
      return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  };
  return createSdkMcpServer({
    name: SERVER,
    alwaysLoad: true,
    tools: [
      tool(
        "start_lockdown",
        "Lock the computer down to one goal. sites: what the browser may show, each a host (covers subdomains) or host plus path prefix. tabs: pages to open at the start (their hosts are allowed if not already covered). " +
          `apps: desktop programs to allow, ${APP_BY}.` +
          " anki_deck: exact full name of an Anki deck; shows what is due and ends the lock by itself at zero. Each page and app starts in a tab of its own; side_by_side: put the first two next to each other in one tab. setup: the name of a saved setup to open as the first tab; what it needs is allowed with it, so do not list its sites, pages or apps again.",
        { goal: z.string().min(1), sites: z.array(z.string()).optional(), tabs: z.array(z.string()).optional(), apps: z.array(z.string()).optional(), anki_deck: z.string().optional(), side_by_side: z.boolean().optional(), setup: z.string().optional() },
        (a) => run(() => h.start_lockdown(a)),
      ),
      tool(
        "end_lockdown",
        "End the lockdown and give the computer back. outcome: completed when the goal was reached, conceded when the user is leaving early. note: the user's reason, in a few words.",
        { outcome: z.enum(["completed", "conceded"]), note: z.string().optional() },
        (a) => run(() => h.end_lockdown(a)),
      ),
      tool("allow_site", "Allow one more site during a lockdown (host, or host plus path prefix). open=true also opens it in a new tab." + SPLIT_HELP, { site: z.string().min(1), open: z.boolean().optional(), split: SPLIT }, (a) =>
        run(() => h.allow_site(a)),
      ),
      tool("open_tab", "Open a page in a new tab. The address must be within the allowed sites." + SPLIT_HELP, { url: z.string().min(1), split: SPLIT }, (a) => run(() => h.open_tab(a))),
      tool("allow_app", `Allow one more desktop program during a lockdown and bring it up, ${APP_BY}.` + SPLIT_HELP, { app: z.string().min(1), split: SPLIT }, (a) => run(() => h.allow_app(a))),
      tool(
        "open_file",
        `Open a file on this computer in a desktop program during a lockdown (a PDF in ${MAC ? "Preview" : "SumatraPDF"}, say); the program is allowed if it is not yet. file: full path, from find_files if the user gave only a name. app: ${APP_BY}.` +
          SPLIT_HELP +
          " With split, a file opened in a program that is already up gets a window and pane of its own, so two files of one program can sit side by side.",
        { file: z.string().min(1), app: z.string().min(1), split: SPLIT },
        (a) => run(() => h.open_file(a)),
      ),
      tool("save_setup", "Save the tab on show (its panes, pages, apps and the files opened in them) under a name, to open again in a later session. A setup of the same name is replaced.", { name: z.string().min(1) }, (a) => run(() => h.save_setup(a))),
      tool("open_setup", "Open a saved setup during a lockdown, in a tab of its own; the sites and apps it needs are allowed.", { name: z.string().min(1) }, (a) => run(() => h.open_setup(a))),
      tool("delete_setup", "Delete a saved setup.", { name: z.string().min(1) }, (a) => run(() => h.delete_setup(a))),
      tool("find_files", "Find files on this computer by words from their name; looks in Downloads, Documents and Desktop, newest first. Returns full paths.", { name: z.string().min(1) }, (a) => run(() => h.find_files(a))),
      tool(
        "update_lockdown",
        "Change a running lockdown without ending it: the goal text, and/or which Anki deck it is measured by (exact full name).",
        { goal: z.string().optional(), anki_deck: z.string().optional() },
        (a) => run(() => h.update_lockdown(a)),
      ),
      tool("anki_decks", "List every Anki deck by exact full name with what is due. Starts Anki if it is closed (this can take half a minute).", {}, () => run(() => h.anki_decks())),
    ],
  });
}

/** A queue the SDK reads user messages from for as long as the conversation lives. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(m: SDKUserMessage): void {
    this.items.push(m);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) yield next;
      else if (this.closed) return;
      else await new Promise<void>((r) => (this.wake = r));
    }
  }
}

/**
 * The conversation with Claude. It runs on the user's Claude Code login (never an API key), has no
 * tools except the lockdown's own, and loads none of the user's project settings.
 */
export class Agent {
  private inbox: Inbox | null = null;
  private run: Query | null = null;
  private turns = 0;
  private partial = "";
  /** The conversation on disk, resumed after an idle shutdown. */
  private sessionId: string | undefined;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private cwd: string,
    private lockdown: Lockdown,
    private hooks: AgentHooks,
  ) {
    mkdirSync(cwd, { recursive: true });
  }

  /** Start Claude Code ahead of the first message so the first reply is not slowed by startup. */
  warm(): void {
    if (this.inbox) return;
    this.open();
  }

  send(text: string): void {
    this.hooks.emit({ t: "user", text });
    this.open();
    this.restIn(null);
    this.turns++;
    this.hooks.emit({ t: "busy", busy: true });
    this.inbox?.push({
      type: "user",
      message: { role: "user", content: `<state>\n${this.lockdown.describe()}\n</state>\n\n${text}` },
      parent_tool_use_id: null,
      uuid: randomUUID() as SDKUserMessage["uuid"],
    });
  }

  stop(): void {
    if (this.turns > 0) void this.run?.interrupt().catch(() => {});
  }

  close(): void {
    this.restIn(null);
    this.inbox?.close();
    // Detached at once, so a message sent while the old process winds down opens a new one instead of being lost.
    this.inbox = null;
    this.run = null;
  }

  /** Schedule the idle shutdown, or cancel it with null. */
  private restIn(ms: number | null): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = ms === null ? null : setTimeout(() => this.close(), ms);
  }

  private open(): void {
    if (this.inbox) return;
    const inbox = new Inbox();
    this.inbox = inbox;
    const env = { ...process.env };
    // This is a personal tool on the user's subscription; a stray key in the environment must not bill the API.
    delete env.ANTHROPIC_API_KEY;
    this.run = query({
      prompt: inbox,
      options: {
        cwd: this.cwd,
        model: MODEL,
        systemPrompt: PROMPT,
        resume: this.sessionId,
        tools: [],
        mcpServers: { [SERVER]: server(this.lockdown) },
        settingSources: [],
        strictMcpConfig: true,
        includePartialMessages: true,
        permissionMode: "default",
        env,
        canUseTool: async (name, input) => (name.startsWith(TOOL_PREFIX) ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Only the focus tools are available." }),
      },
    });
    void this.pump(inbox, this.run);
    // Covers a warm-up that no message follows.
    this.restIn(IDLE_MS);
  }

  private async pump(inbox: Inbox, run: Query): Promise<void> {
    try {
      for await (const m of run) this.onMessage(m);
    } catch (e) {
      // Only a failure of the live conversation is the user's concern, not noise from one already shut down.
      if (this.inbox === inbox) {
        this.hooks.emit({ t: "error", text: e instanceof Error ? e.message : String(e) });
        // Do not resume a conversation that just failed.
        this.sessionId = undefined;
      }
    } finally {
      if (this.inbox === inbox) {
        this.restIn(null);
        this.inbox = null;
        this.run = null;
        this.turns = 0;
        this.hooks.emit({ t: "busy", busy: false });
      }
    }
  }

  private onMessage(m: SDKMessage): void {
    if ("session_id" in m && m.session_id) this.sessionId = m.session_id;
    switch (m.type) {
      case "stream_event": {
        const ev = m.event;
        if (ev.type === "content_block_start") this.partial = "";
        else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          this.partial += ev.delta.text;
          this.hooks.emit({ t: "partial", text: this.partial });
        }
        return;
      }
      case "assistant": {
        this.partial = "";
        const text = m.message.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("")
          .trim();
        if (text) this.hooks.emit({ t: "assistant", text });
        return;
      }
      case "result": {
        this.turns = Math.max(0, this.turns - 1);
        if (m.subtype !== "success") this.hooks.emit({ t: "error", text: m.errors.join("; ") || m.subtype });
        if (this.turns === 0) {
          this.hooks.emit({ t: "busy", busy: false });
          this.restIn(IDLE_MS);
        }
        return;
      }
      default:
        return;
    }
  }
}
