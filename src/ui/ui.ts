import DOMPurify from "dompurify";
import { marked } from "marked";
import type { ChatEvent, FocusApi, ItemInfo, LayoutNode, Rect, UiState } from "../shared";

const api = (window as unknown as { focusApp: FocusApi }).focusApp;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const tabsEl = $("tabs");
const navbar = $("navbar");
const addr = $<HTMLInputElement>("addr");
const back = $<HTMLButtonElement>("back");
const forward = $<HTMLButtonElement>("forward");
const content = $("content");
const closePane = $<HTMLButtonElement>("closepane");
const fit = $<HTMLButtonElement>("fit");
const split = $("split");
const goal = $("goal");
const timer = $("timer");
const progress = $("progress");
const guardEl = $("guard");
const msgs = $("msgs");
const composer = $<HTMLFormElement>("composer");
const input = $<HTMLTextAreaElement>("input");
const stop = $<HTMLButtonElement>("stop");
const chatToggle = $<HTMLButtonElement>("chattoggle");
const mini = $("mini");
const save = $<HTMLButtonElement>("save");
const saveName = $<HTMLInputElement>("savename");

/** Shortcuts are written the Windows way in the page and here; on a Mac they are shown and read the Mac way. */
const MAC = navigator.platform.startsWith("Mac");
const keys = (text: string) => (MAC ? text.replace(/Ctrl\+Alt\+/g, "Ctrl+Option+").replace(/Ctrl\+(?!Option|Tab)/g, "Cmd+") : text);
const mod = (e: KeyboardEvent) => (MAC ? e.metaKey : e.ctrlKey);
for (const el of document.querySelectorAll<HTMLElement>("[title]")) el.title = keys(el.title);

let state: UiState | null = null;
let busy = false;
/** The chat panel is put away, leaving the whole window to the work area. Only ever true while locked. */
let chatHidden = false;
/** The bubble Claude is currently writing into, or the "thinking" line before any text arrives. */
let live: HTMLElement | null = null;

// ---- state ----

/** What the focused pane shows. */
function activeItem(): ItemInfo | undefined {
  return state?.items.find((t) => t.id === state?.active);
}

/** Rebuild an element's children only when what they are built from has changed, so a redraw never swallows a click in progress. */
function redraw(el: HTMLElement, from: unknown, build: () => (Node | string)[]): void {
  const sig = JSON.stringify(from);
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  el.replaceChildren(...build());
}

function render(s: UiState): void {
  const wasLocked = state?.locked ?? false;
  state = s;
  if (s.locked !== wasLocked) chatHidden = false;
  document.body.className = s.locked ? (chatHidden ? "locked nochat" : "locked") : "idle";
  input.placeholder = s.locked ? "Ask Claude" : "I want to...";
  goal.textContent = s.goal;
  progress.textContent = s.progress ?? "";
  guardEl.textContent = s.locked && s.guard !== "live" ? (s.guard === "dry" ? "guard: test" : "guard off") : "";
  tick();

  redraw(tabsEl, [s.setups, s.setup], () =>
    s.setups.map((t) => {
      const el = document.createElement("button");
      el.className = t.id === s.setup ? "tab active" : "tab";
      el.setAttribute("role", "tab");
      el.dataset.id = t.id;
      el.title = t.title;
      el.appendChild(Object.assign(document.createElement("span"), { className: "name", textContent: t.title }));
      el.appendChild(Object.assign(document.createElement("span"), { className: "x", textContent: "×", title: keys("Close tab (Ctrl+W)") }));
      return el;
    }),
  );

  const item = activeItem();
  // An empty pane keeps the address bar: typing an address is one way to fill it.
  navbar.hidden = item?.kind === "app";
  back.disabled = !item?.canBack;
  forward.disabled = !item?.canForward;
  if (document.activeElement !== addr) addr.value = item?.url ?? "";
  renderPanes(s);

  if (s.locked !== wasLocked) {
    chatToggle.classList.remove("unread");
    saveName.hidden = true;
    input.focus();
  }
  showHello();
  reportLayout();
}

function tick(): void {
  if (!state?.locked) return void (timer.textContent = mini.textContent = "");
  const sec = Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  timer.textContent = h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  // With the chat put away, the time and progress it showed move up beside the button that brings it back.
  mini.textContent = [timer.textContent, state.progress].filter(Boolean).join(" · ");
}
setInterval(tick, 1000);

// ---- panes ----

type Pane = Extract<LayoutNode, { kind: "pane" }>;
const paneEls = new Map<string, HTMLElement>();
const resized = new ResizeObserver(reportLayout);
/** The tree's shape as last drawn; the elements are rebuilt only when it changes. */
let shape = "";
let dragging = false;

function leaves(n: LayoutNode): Pane[] {
  return n.kind === "pane" ? [n] : [...leaves(n.a), ...leaves(n.b)];
}

function shapeOf(n: LayoutNode): string {
  return n.kind === "pane" ? n.id : `${n.dir}:${n.id}(${shapeOf(n.a)},${shapeOf(n.b)})`;
}

function build(n: LayoutNode): HTMLElement {
  const el = document.createElement("div");
  el.dataset.id = n.id;
  if (n.kind === "pane") {
    el.className = "pane";
    paneEls.set(n.id, el);
    resized.observe(el);
  } else {
    el.className = `split ${n.dir}`;
    el.append(build(n.a), Object.assign(document.createElement("div"), { className: "divider" }), build(n.b));
  }
  return el;
}

/** Give each side of every split its share of the space. */
function size(n: LayoutNode, el: HTMLElement): void {
  if (n.kind === "pane") return;
  const a = el.children[0] as HTMLElement;
  const b = el.children[2] as HTMLElement;
  a.style.flex = `${n.ratio} 1 0`;
  b.style.flex = `${1 - n.ratio} 1 0`;
  size(n.a, a);
  size(n.b, b);
}

function renderPanes(s: UiState): void {
  const next = shapeOf(s.layout);
  if (next !== shape) {
    shape = next;
    resized.disconnect();
    paneEls.clear();
    const root = build(s.layout);
    root.style.flex = "1 1 0";
    content.replaceChildren(root);
  }
  // While a divider is being dragged this window is ahead of the main process, not behind it.
  if (!dragging) size(s.layout, content.firstElementChild as HTMLElement);
  const all = leaves(s.layout);
  const here = new Set(all.map((p) => p.item));
  const itemOf = (p: Pane) => s.items.find((t) => t.id === p.item);
  content.classList.toggle("multi", all.length > 1);
  // A tab's only pane can still be emptied, to put something else there.
  closePane.hidden = all.length < 2 && !all[0]?.item;
  fit.hidden = !all.some((p) => itemOf(p)?.kind === "app");
  // An empty tab has nothing to save.
  save.hidden = !all.some((p) => p.item);
  // What an empty pane offers: the saved setups, the allowed apps this tab does not show yet, and the allowed sites.
  const apps = s.items.filter((t) => t.kind === "app" && !here.has(t.id)).map((t) => ({ id: t.id, title: t.title }));
  for (const p of all) {
    const el = paneEls.get(p.id)!;
    const item = itemOf(p);
    el.classList.toggle("focused", p.id === s.pane);
    // Seen only while nothing covers the pane: an app that is still starting, or nothing chosen yet.
    if (item) redraw(el, item.kind === "app" ? [item.title, item.running] : [], () => (item.kind === "app" ? [item.running ? item.title : `Starting ${item.title}`] : []));
    else redraw(el, [s.saved, apps, s.sites], () => [picker(s.saved, apps, s.sites)]);
  }
}

function pick(text: string, data: Record<string, string>, title = ""): HTMLElement {
  const b = Object.assign(document.createElement("button"), { className: "pick", textContent: text, title });
  Object.assign(b.dataset, data);
  return b;
}

function picker(saved: UiState["saved"], apps: { id: string; title: string }[], sites: string[]): HTMLElement {
  const box = Object.assign(document.createElement("div"), { className: "picker" });
  const group = (title: string, picks: HTMLElement[]) => {
    if (!picks.length) return;
    box.appendChild(Object.assign(document.createElement("h2"), { textContent: title }));
    box.appendChild(Object.assign(document.createElement("div"), { className: "picks" })).append(...picks);
  };
  group("Saved setups", saved.map((s) => pick(s.name, { setup: s.name }, s.detail)));
  group("Apps", apps.map((a) => pick(a.title, { item: a.id })));
  group("Sites", sites.map((site) => pick(site, { url: site })));
  if (!box.children.length) box.textContent = "Nothing to show yet. Ask Claude.";
  return box;
}

/** Tell the main process where each pane is, so its page can sit exactly over it. */
function reportLayout(): void {
  const rects: Record<string, Rect> = {};
  if (state?.locked) {
    for (const [id, el] of paneEls) {
      const r = el.getBoundingClientRect();
      rects[id] = { x: r.left + el.clientLeft, y: r.top + el.clientTop, width: el.clientWidth, height: el.clientHeight };
    }
  }
  api.layout(rects);
}

content.addEventListener("pointerdown", (e) => {
  const target = e.target as HTMLElement;
  if (target.classList.contains("divider")) {
    target.setPointerCapture(e.pointerId);
    target.classList.add("dragging");
    dragging = true;
    return;
  }
  const id = target.closest<HTMLElement>(".pane")?.dataset.id;
  if (id) api.tab({ t: "pane", id });
});
content.addEventListener("pointermove", (e) => {
  const divider = e.target as HTMLElement;
  if (!dragging || !divider.hasPointerCapture?.(e.pointerId)) return;
  const split = divider.parentElement!;
  const box = split.getBoundingClientRect();
  const at = split.classList.contains("row") ? (e.clientX - box.left) / box.width : (e.clientY - box.top) / box.height;
  const ratio = Math.min(0.9, Math.max(0.1, at));
  (divider.previousElementSibling as HTMLElement).style.flex = `${ratio} 1 0`;
  (divider.nextElementSibling as HTMLElement).style.flex = `${1 - ratio} 1 0`;
  api.tab({ t: "ratio", id: split.dataset.id!, ratio });
});
const endDrag = (e: PointerEvent) => {
  if (!dragging) return;
  dragging = false;
  (e.target as HTMLElement).classList.remove("dragging");
};
content.addEventListener("pointerup", endDrag);
content.addEventListener("pointercancel", endDrag);
// A choice made in an empty pane.
content.addEventListener("click", (e) => {
  const pick = (e.target as HTMLElement).closest<HTMLElement>(".pick");
  const pane = pick?.closest<HTMLElement>(".pane")?.dataset.id;
  if (!pick || !pane) return;
  if (pick.dataset.setup) api.tab({ t: "setup", name: pick.dataset.setup });
  else if (pick.dataset.item) api.tab({ t: "show", id: pick.dataset.item, pane });
  else if (pick.dataset.url) api.tab({ t: "go", url: pick.dataset.url, pane });
});
$("splitr").addEventListener("click", () => api.tab({ t: "split", dir: "row" }));
$("splitd").addEventListener("click", () => api.tab({ t: "split", dir: "column" }));
closePane.addEventListener("click", () => api.tab({ t: "closePane" }));
fit.addEventListener("click", () => api.tab({ t: "fit" }));

// ---- tabs and navigation ----

tabsEl.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const id = target.closest<HTMLElement>(".tab")?.dataset.id;
  if (!id) return;
  api.tab(target.classList.contains("x") ? { t: "close", id } : { t: "select", id });
});
tabsEl.addEventListener("auxclick", (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>(".tab")?.dataset.id;
  if (id && e.button === 1) api.tab({ t: "close", id });
});
$("newtab").addEventListener("click", () => api.tab({ t: "new" }));
back.addEventListener("click", () => api.tab({ t: "back" }));
forward.addEventListener("click", () => api.tab({ t: "forward" }));
$("reload").addEventListener("click", () => api.tab({ t: "reload" }));
addr.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && addr.value.trim()) {
    api.tab({ t: "go", url: addr.value });
    addr.blur();
  } else if (e.key === "Escape") {
    addr.value = activeItem()?.url ?? "";
    addr.blur();
  }
});
addr.addEventListener("focus", () => addr.select());

// ---- putting the chat away ----

function setChat(hidden: boolean): void {
  chatHidden = hidden && !!state?.locked;
  document.body.classList.toggle("nochat", chatHidden);
  chatToggle.setAttribute("aria-pressed", String(!chatHidden));
  if (chatHidden) {
    // The keyboard goes back to the work.
    input.blur();
    if (state) api.tab({ t: "pane", id: state.pane });
  } else {
    chatToggle.classList.remove("unread");
    msgs.scrollTop = msgs.scrollHeight;
    input.focus();
  }
}
chatToggle.addEventListener("click", () => setChat(!chatHidden));

// ---- saving a setup ----

save.addEventListener("click", () => {
  saveName.hidden = !saveName.hidden;
  if (saveName.hidden) return;
  saveName.value = "";
  saveName.focus();
});
saveName.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== "Escape") return;
  if (e.key === "Enter" && saveName.value.trim()) api.tab({ t: "save", name: saveName.value.trim() });
  saveName.hidden = true;
});

// ---- chat panel width ----

const savedWidth = Number(localStorage.getItem("chatWidth"));
if (savedWidth >= 280) document.documentElement.style.setProperty("--chat-w", `${savedWidth}px`);
split.addEventListener("pointerdown", (e) => {
  split.setPointerCapture(e.pointerId);
  split.classList.add("dragging");
});
split.addEventListener("pointermove", (e) => {
  if (!split.hasPointerCapture(e.pointerId)) return;
  const width = Math.round(Math.min(Math.max(window.innerWidth - e.clientX, 280), window.innerWidth - 320));
  document.documentElement.style.setProperty("--chat-w", `${width}px`);
  localStorage.setItem("chatWidth", String(width));
});
split.addEventListener("pointerup", (e) => {
  split.releasePointerCapture(e.pointerId);
  split.classList.remove("dragging");
});

// ---- chat ----

/** The greeting on an empty idle chat, with the saved setups as ways to start. */
function showHello(): void {
  const old = msgs.querySelector<HTMLElement>(".hello");
  if (state?.locked || msgs.children.length > (old ? 1 : 0)) return void old?.remove();
  const hello = old ?? msgs.appendChild(Object.assign(document.createElement("div"), { className: "hello" }));
  const saved = state?.saved ?? [];
  redraw(hello, saved, () => {
    const picks = Object.assign(document.createElement("div"), { className: "picks" });
    picks.append(...saved.map((s) => pick(s.name, { setup: s.name }, s.detail)));
    return saved.length ? ["What are you working on?", picks] : ["What are you working on?"];
  });
}

function nearBottom(): boolean {
  return msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 60;
}

function add(cls: string, text: string, markdown = false): HTMLElement {
  msgs.querySelector(".hello")?.remove();
  const stick = nearBottom();
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  fill(el, text, markdown);
  // New lines go above the bubble Claude is still writing.
  if (live) msgs.insertBefore(el, live);
  else msgs.appendChild(el);
  if (stick || cls === "user") msgs.scrollTop = msgs.scrollHeight;
  return el;
}

function fill(el: HTMLElement, text: string, markdown: boolean): void {
  if (markdown) el.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }));
  else el.textContent = text;
}

function setBusy(b: boolean): void {
  busy = b;
  stop.hidden = !b;
  if (b && !live) {
    live = add("thinking", "Thinking");
  } else if (!b && live) {
    live.remove();
    live = null;
  }
}

function onChat(e: ChatEvent): void {
  // Something said while the chat is put away shows as a mark on the button that brings it back.
  if (chatHidden && (e.t === "assistant" || e.t === "note" || e.t === "error")) chatToggle.classList.add("unread");
  switch (e.t) {
    case "user":
      add("user", e.text);
      break;
    case "partial": {
      const stick = nearBottom();
      if (!live) live = add("claude", "");
      live.className = "msg claude";
      fill(live, e.text, true);
      if (stick) msgs.scrollTop = msgs.scrollHeight;
      break;
    }
    case "assistant": {
      const stick = nearBottom();
      if (live) {
        live.className = "msg claude";
        fill(live, e.text, true);
        live = null;
      } else add("claude", e.text, true);
      if (stick) msgs.scrollTop = msgs.scrollHeight;
      // More may follow in the same turn (a tool call, then more text).
      if (busy) live = add("thinking", "Thinking");
      break;
    }
    case "note":
      add(`note${e.tone ? " " + e.tone : ""}`, e.text);
      break;
    case "error":
      add("error", e.text);
      break;
    case "busy":
      setBusy(e.busy);
      break;
  }
}

function submit(): void {
  const text = input.value.trim();
  if (!text) return;
  api.send(text);
  input.value = "";
  grow();
}

function grow(): void {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight + 2, 180)}px`;
}

composer.addEventListener("submit", (e) => {
  e.preventDefault();
  submit();
});
input.addEventListener("input", grow);
let lastTyping = 0;
input.addEventListener("input", () => {
  if (Date.now() - lastTyping < 5000) return;
  lastTyping = Date.now();
  api.typing();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  } else if (e.key === "Escape" && busy) api.stop();
});
stop.addEventListener("click", () => api.stop());

// A saved setup picked from the greeting is a request to Claude like any other.
msgs.addEventListener("click", (e) => {
  const name = (e.target as HTMLElement).closest<HTMLElement>(".hello .pick")?.dataset.setup;
  if (name) api.send(`Start my saved setup "${name}".`);
});

// Links in Claude's replies open as tabs (and are held to the allowed sites); outside a lockdown they do nothing.
msgs.addEventListener("click", (e) => {
  const a = (e.target as HTMLElement).closest("a");
  if (!a) return;
  e.preventDefault();
  if (state?.locked) api.tab({ t: "open", url: a.href });
});

document.addEventListener("keydown", (e) => {
  if (mod(e) && e.key.toLowerCase() === "l" && state?.locked) {
    e.preventDefault();
    addr.focus();
  } else if (e.ctrlKey && e.key === "`") {
    e.preventDefault();
    setChat(false);
  }
});

api.onState(render);
api.onChat(onChat);
api.onFocus((where) => {
  if (where === "address") addr.focus();
  else setChat(where === "toggleChat" && !chatHidden);
});
showHello();
grow();
api.ready();
