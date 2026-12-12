import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { quit } from "./quit";

/**
 * Drives the real app in test mode: the window stays parked and inactive, the guard only reports,
 * and "/tool name {json}" in the chat box calls a tool directly. Pages come from a local server,
 * reached under two host names (localhost = allowed, 127.0.0.1 = not).
 */
const MAC = process.platform === "darwin";
/** The key that makes a letter a command. */
const MOD = MAC ? "meta" : "control";
/**
 * Programs as each system names them: `ask` is what a tool is given, `name` what the tab shows,
 * `exe` what the guard knows it by. Nothing is started in test mode. On Windows a program given
 * by path is taken at its word; on macOS the path must be a real bundle for its identifier to be
 * read, so the stand-ins are apps every Mac has.
 */
interface Prog {
  ask: string;
  name: string;
  exe: string;
}
/** Known only by the guard's name for it: not installed, so nothing can start it or hand it a file. */
const GHOST: Prog = MAC ? { ask: "xyz.definitely-not-running", name: "xyz.definitely-not-running", exe: "xyz.definitely-not-running" } : { ask: "definitely-not-running-xyz.exe", name: "definitely-not-running-xyz", exe: "definitely-not-running-xyz.exe" };
/** Can give a file a window of its own. */
const VIEWER: Prog = MAC ? { ask: "/System/Applications/Preview.app", name: "Preview", exe: "com.apple.preview" } : { ask: "C:\\nowhere\\SumatraPDF.exe", name: "sumatrapdf", exe: "sumatrapdf.exe" };
/** Cannot. */
const PLAIN: Prog = MAC ? { ask: "/System/Applications/Calculator.app", name: "Calculator", exe: "com.apple.calculator" } : { ask: "C:\\nowhere\\plainviewer.exe", name: "plainviewer", exe: "plainviewer.exe" };
const OTHER: Prog = MAC ? { ask: "/System/Applications/Chess.app", name: "Chess", exe: "com.apple.chess" } : { ask: "C:\\nowhere\\FakeViewer.exe", name: "fakeviewer", exe: "fakeviewer.exe" };

let server: Server;
let port: number;
let app: ElectronApplication;
let win: Page;
let data: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<title>Page ${req.url}</title><h1>${req.url}</h1><a id="out" href="http://127.0.0.1:${port}/outside">out</a><a id="in" href="/second">in</a>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
test.afterAll(() => void server.close());

test.beforeEach(async () => {
  data = mkdtempSync(path.join(tmpdir(), "focus-test-"));
  app = await electron.launch({ args: ["."], env: { ...process.env, FOCUS_TEST: "1", FOCUS_DATA: data, FOCUS_FILE_ROOTS: data } });
  win = await app.firstWindow();
  await expect(win.locator(".hello")).toBeVisible();
});
test.afterEach(async () => {
  await quit(app);
});

const say = async (text: string) => {
  await win.locator("#input").fill(text);
  await win.locator("#input").press("Enter");
};
const tool = (name: string, args: object) => say(`/tool ${name} ${JSON.stringify(args)}`);
/** The address of every open page, on show or not. */
const pageUrl = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL()).filter((u) => !u.endsWith("index.html")));

test("idle shows only the chat", async () => {
  await expect(win.locator("body")).toHaveClass("idle");
  await expect(win.locator("#work")).toBeHidden();
  await expect(win.locator("#input")).toHaveAttribute("placeholder", "I want to...");
});

test("lockdown opens tabs, holds pages to the allowed sites, and ends through the tool", async () => {
  await tool("start_lockdown", { goal: "Read the page", tabs: [`http://localhost:${port}/first`] });
  await expect(win.locator("body")).toHaveClass("locked");
  await expect(win.locator("#goal")).toHaveText("Read the page");
  await expect(win.locator(".tab.active .name")).toHaveText("Page /first");
  await expect(win.locator("#addr")).toHaveValue(`http://localhost:${port}/first`);
  await expect(win.locator("#timer")).toHaveText(/^\d+:\d\d$/);

  // A site outside the rules shows the blocked page, typed or clicked.
  await win.locator("#addr").fill(`http://127.0.0.1:${port}/outside`);
  await win.locator("#addr").press("Enter");
  await expect(win.locator(".tab.active .name")).toHaveText("Blocked");
  await expect.poll(async () => (await pageUrl()).some((u) => u.includes("blocked.html"))).toBe(true);

  // Allowing the site loads the page the tab was waiting on.
  await tool("allow_site", { site: `127.0.0.1` });
  await expect(win.locator(".tab.active .name")).toHaveText("Page /outside");
  await expect(win.locator(".msg.note", { hasText: "Allowed 127.0.0.1" })).toBeVisible();

  // open_tab refuses what is not allowed and opens what is.
  await tool("open_tab", { url: "https://example.com" });
  await expect(win.locator(".msg.error").last()).toContainText("outside the allowed sites");
  await tool("open_tab", { url: `http://localhost:${port}/second` });
  await expect(win.locator(".tab")).toHaveCount(2);
  await expect(win.locator(".tab.active .name")).toHaveText("Page /second");

  // Closing the window is refused while locked.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect(win.locator(".msg.note.warn")).toHaveText("Locked. Ask to leave.");

  await tool("end_lockdown", { outcome: "conceded", note: "test" });
  await expect(win.locator("body")).toHaveClass("idle");
  await expect(win.locator(".msg.note", { hasText: "Unlocked after 0 min" })).toBeVisible();
  const history = readFileSync(path.join(data, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(history).toMatchObject([{ goal: "Read the page", outcome: "conceded", note: "test" }]);
});

test("tabs: new, switch, close", async () => {
  await tool("start_lockdown", { goal: "Tabs", sites: ["localhost"], tabs: [`http://localhost:${port}/a`] });
  await expect(win.locator(".tab")).toHaveCount(1);
  // A new tab is one empty pane that offers the allowed sites, with the cursor in the address bar.
  await win.locator("#newtab").click();
  await expect(win.locator(".tab")).toHaveCount(2);
  await expect(win.locator(".tab.active .name")).toHaveText("New tab");
  await expect(win.locator(".pane .pick")).toHaveText(["localhost"]);
  await expect(win.locator("#addr")).toBeFocused();
  await expect.poll(async () => (await views()).length).toBe(0);
  await win.locator("#addr").fill(`http://localhost:${port}/b`);
  await win.locator("#addr").press("Enter");
  await expect(win.locator(".tab.active .name")).toHaveText("Page /b");
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/b"]);

  await win.locator(".tab").first().click();
  await expect(win.locator(".tab.active .name")).toHaveText("Page /a");
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);
  await shortcut("Tab", "control");
  await expect(win.locator(".tab.active .name")).toHaveText("Page /b");

  // Closing a tab closes its pages; the last tab leaves an empty one behind.
  await win.locator(".tab.active .x").click();
  await expect(win.locator(".tab .name")).toHaveText(["Page /a"]);
  await shortcut("W", MOD);
  await expect(win.locator(".tab .name")).toHaveText(["New tab"]);
  expect(await pageUrl()).toEqual([]);
});

test("bad requests are refused with a reason and do not lock", async () => {
  await tool("start_lockdown", { goal: "x", apps: ["No Such Program 12345"] });
  await expect(win.locator(".msg.error")).toContainText("No installed program matches");
  await tool("start_lockdown", { goal: "x", sites: ["not a site"] });
  await expect(win.locator(".msg.error").last()).toContainText("Not a site");
  await tool("end_lockdown", { outcome: "completed" });
  await expect(win.locator(".msg.error").last()).toContainText("No lockdown is running");
  await expect(win.locator("body")).toHaveClass("idle");
});

test("an allowed app becomes a tab", async () => {
  await tool("start_lockdown", { goal: "Apps", apps: [GHOST.ask] });
  await expect(win.locator("body")).toHaveClass("locked");
  await expect(win.locator(".tab .name")).toHaveText([GHOST.name]);
  await expect(win.locator(".pane")).toHaveText(`Starting ${GHOST.name}`);
  await expect(win.locator("#navbar")).toBeHidden();
  // With no address bar, the pane the app is docked over still fills the work area below the tabs.
  const [pane, bar, work] = await Promise.all(["#content .pane", "#tabbar", "#work"].map(async (s) => (await win.locator(s).boundingBox())!));
  expect(Math.round(pane!.y)).toBe(Math.round(bar!.y + bar!.height));
  expect(Math.round(pane!.y + pane!.height)).toBe(Math.round(work!.y + work!.height));
  // App windows keep their own size until asked: the button or Ctrl+Alt+Enter fits them to their panes.
  const fits = () => readFileSync(path.join(data, "focus.log"), "utf8").split("\n").filter((l) => l.includes(`fit ${GHOST.exe}`)).length;
  await win.locator("#fit").click();
  await expect.poll(fits).toBe(1);
  await shortcut("Enter", "control", "alt");
  await expect.poll(fits).toBe(2);

  // Taken out of its pane the app stays allowed, and the empty pane offers it back.
  await win.locator("#closepane").click();
  await expect(win.locator(".tab .name")).toHaveText(["New tab"]);
  await expect(win.locator("#fit")).toBeHidden();
  await win.locator(".pane .pick", { hasText: GHOST.name }).click();
  await expect(win.locator(".pane")).toHaveText(`Starting ${GHOST.name}`);
  await expect(win.locator(".tab")).toHaveCount(1);
});

test("a session cut short by killing the app is recorded", async () => {
  await tool("start_lockdown", { goal: "Killed one", sites: ["localhost"] });
  await expect(win.locator("body")).toHaveClass("locked");
  await quit(app);
  app = await electron.launch({ args: ["."], env: { ...process.env, FOCUS_TEST: "1", FOCUS_DATA: data } });
  win = await app.firstWindow();
  await expect(win.locator("body")).toHaveClass("idle");
  const history = readFileSync(path.join(data, "history.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(history).toMatchObject([{ goal: "Killed one", outcome: "killed" }]);
});

/** The pages laid over the panes, left to right then top to bottom, with the path each shows. */
const views = async () => {
  const all = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.contentView.children.map((v) => ({ ...v.getBounds(), url: (v as unknown as { webContents: { getURL(): string } }).webContents.getURL() })),
  );
  return all.map((v) => ({ ...v, page: URL.canParse(v.url) ? new URL(v.url).pathname : "loading" })).sort((a, b) => a.x - b.x || a.y - b.y);
};
/** A shortcut as the window receives it from the keyboard (keys sent through the test driver skip that path). */
const shortcut = (keyCode: string, ...modifiers: ("control" | "alt" | "shift" | "meta")[]) =>
  app.evaluate(({ BrowserWindow }, k) => BrowserWindow.getAllWindows()[0]!.webContents.sendInputEvent({ type: "keyDown", keyCode: k.keyCode, modifiers: k.modifiers }), { keyCode, modifiers });
/** The panes on screen, in the same order as views(). */
const paneBoxes = async () => {
  const all = await win.locator(".pane").evaluateAll((els) => els.map((el) => ({ ...el.getBoundingClientRect().toJSON(), focused: el.classList.contains("focused") })));
  return all.map((b) => ({ x: Math.round(b.x), y: Math.round(b.y), right: Math.round(b.x + b.width), bottom: Math.round(b.y + b.height), focused: b.focused as boolean })).sort((a, b) => a.x - b.x || a.y - b.y);
};
/** Type an address into the address bar, which acts on the focused pane. */
const go = async (pathname: string) => {
  await win.locator("#addr").fill(`http://localhost:${port}${pathname}`);
  await win.locator("#addr").press("Enter");
};
const addrPath = async () => {
  const v = await win.locator("#addr").inputValue();
  return URL.canParse(v) ? new URL(v).pathname : v;
};

test("panes: split, focus, resize, close", async () => {
  await tool("start_lockdown", { goal: "Panes", sites: ["localhost"], tabs: [`http://localhost:${port}/a`, `http://localhost:${port}/b`] });
  // Each starting page has a tab of its own; only the first is on screen.
  await expect(win.locator(".tab .name")).toHaveText(["Page /a", "Page /b"]);
  await expect(win.locator(".pane")).toHaveCount(1);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);
  // One pane needs no frame.
  await expect(win.locator(".pane")).toHaveCSS("border-top-width", "0px");

  // Split right: an empty pane beside the page, focused, filled from the address bar. The tab is named for both.
  await win.locator("#splitr").click();
  await expect(win.locator(".pane")).toHaveCount(2);
  await expect(win.locator("#addr")).toBeFocused();
  await go("/c");
  await expect(win.locator(".tab.active .name")).toHaveText("Page /a · Page /c");
  await expect(win.locator(".tab")).toHaveCount(2);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a", "/c"]);
  await expect
    .poll(async () => {
      const [a, c] = await views();
      const [pa, pc] = await paneBoxes();
      // Each page sits inside its own pane, and the two do not overlap.
      return a!.x >= pa!.x && a!.x + a!.width <= pa!.right && c!.x >= pc!.x && c!.x + c!.width <= pc!.right && a!.x + a!.width <= c!.x;
    })
    .toBe(true);
  // The focused pane's frame is lit; the other's is not.
  expect((await paneBoxes()).map((p) => p.focused)).toEqual([false, true]);
  const frame = (focused: boolean) => win.locator(focused ? ".pane.focused" : ".pane:not(.focused)").evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(await frame(true)).toBe("rgb(76, 155, 245)");
  expect(await frame(false)).not.toBe(await frame(true));

  // Clicking the chat leaves every pane showing.
  await win.locator("#input").click();
  expect((await views()).map((v) => v.page)).toEqual(["/a", "/c"]);

  // Dragging the edge between the panes resizes both sides.
  const before = (await views())[0]!.width;
  const d = (await win.locator(".split.row > .divider").boundingBox())!;
  expect(d.width).toBeGreaterThanOrEqual(8);
  await win.mouse.move(d.x + d.width / 2, d.y + d.height / 2);
  await win.mouse.down();
  await win.mouse.move(d.x - 150, d.y + d.height / 2, { steps: 4 });
  await win.mouse.up();
  await expect.poll(async () => before - (await views())[0]!.width).toBeGreaterThan(120);
  // The new sizes hold when the window is next redrawn, and when the tab is left and come back to.
  await tool("update_lockdown", { goal: "Panes 2" });
  await expect(win.locator("#goal")).toHaveText("Panes 2");
  expect(before - (await views())[0]!.width).toBeGreaterThan(120);
  await shortcut("Tab", "control");
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/b"]);
  await shortcut("Tab", "control");
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a", "/c"]);
  expect(before - (await views())[0]!.width).toBeGreaterThan(120);
  expect((await paneBoxes()).map((p) => p.focused)).toEqual([false, true]);

  // Split down puts a third pane under the focused one.
  await win.locator("#splitd").click();
  await expect(win.locator(".pane")).toHaveCount(3);
  await go("/d");
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a", "/c", "/d"]);
  await expect.poll(async () => { const v = await views(); return v[2]!.y >= v[1]!.y + v[1]!.height; }).toBe(true);

  // Ctrl+Alt+arrows move between panes by where they are on screen.
  await shortcut("Left", "control", "alt");
  await expect.poll(addrPath).toBe("/a");
  await shortcut("Right", "control", "alt");
  await expect.poll(addrPath).toBe("/c");
  await shortcut("Down", "control", "alt");
  await expect.poll(addrPath).toBe("/d");

  // Closing a pane closes its page.
  await shortcut("W", MOD, "shift");
  await expect(win.locator(".pane")).toHaveCount(2);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a", "/c"]);
  expect((await pageUrl()).filter((u) => u.endsWith("/d"))).toEqual([]);
  await expect(win.locator(".tab.active .name")).toHaveText("Page /a · Page /c");
});

test("the chat can be put away and brought back", async () => {
  await tool("start_lockdown", { goal: "Quiet", tabs: [`http://localhost:${port}/a`] });
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);
  const width = async () => (await views())[0]!.width;
  const before = await width();
  await expect(win.locator("#mini")).toBeHidden();

  // Away: the work takes the whole window, and the time moves up beside the button.
  await win.locator("#chattoggle").click();
  await expect(win.locator("body")).toHaveClass("locked nochat");
  await expect(win.locator("#chat")).toBeHidden();
  await expect.poll(async () => (await width()) - before).toBeGreaterThan(300);
  await expect(win.locator("#mini")).toHaveText(/^\d+:\d\d$/);

  // Something said meanwhile marks the button.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send("chat", { t: "note", text: "While you were away" }));
  await expect(win.locator("#chattoggle")).toHaveClass(/unread/);

  // Back by the shortcut, with the cursor in the chat box and the work area its old size.
  await shortcut("Space", "control", "alt");
  await expect(win.locator("body")).toHaveClass("locked");
  await expect(win.locator("#input")).toBeFocused();
  await expect(win.locator("#chattoggle")).not.toHaveClass(/unread/);
  await expect(win.locator(".msg.note", { hasText: "While you were away" })).toBeVisible();
  await expect.poll(width).toBe(before);

  // Trying to close the window while the chat is away brings it back with the reason.
  await shortcut("Space", "control", "alt");
  await expect(win.locator("#chat")).toBeHidden();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect(win.locator(".msg.note.warn")).toBeVisible();

  // A session that ends leaves the chat showing for the next one.
  await win.locator("#chattoggle").click();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send("focus", "chat"));
  await tool("end_lockdown", { outcome: "completed" });
  await expect(win.locator("body")).toHaveClass("idle");
  await expect(win.locator("#chat")).toBeVisible();
});

test("Claude can open things side by side or in tabs of their own", async () => {
  await tool("start_lockdown", { goal: "Beside", apps: [GHOST.ask], tabs: [`http://localhost:${port}/a`], side_by_side: true });
  await expect(win.locator(".tab .name")).toHaveText([`Page /a · ${GHOST.name}`]);
  await expect(win.locator(".pane")).toHaveCount(2);
  await expect(win.locator(".pane", { hasText: `Starting ${GHOST.name}` })).toBeVisible();
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);

  await tool("open_tab", { url: `http://localhost:${port}/b`, split: "down" });
  await expect(win.locator(".pane")).toHaveCount(3);
  await expect.poll(addrPath).toBe("/b");
  await expect(win.locator(".tab")).toHaveCount(1);

  // Without split, a page gets a tab of its own.
  await tool("open_tab", { url: `http://localhost:${port}/c` });
  await expect(win.locator(".tab.active .name")).toHaveText("Page /c");
  await expect(win.locator(".tab")).toHaveCount(2);
  await expect(win.locator(".pane")).toHaveCount(1);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/c"]);

  // An app can have a pane in more than one tab: split brings it in beside the page.
  await tool("allow_app", { app: GHOST.ask, split: "right" });
  await expect(win.locator(".tab.active .name")).toHaveText(`Page /c · ${GHOST.name}`);
  await expect(win.locator(".pane")).toHaveCount(2);
  // Asked for with no split from a tab that lacks it, the tab that has it comes up.
  await win.locator("#newtab").click();
  await expect(win.locator(".tab")).toHaveCount(3);
  await tool("allow_app", { app: GHOST.ask });
  await expect(win.locator(".tab.active .name")).toHaveText(`Page /a · ${GHOST.name} · Page /b`);
  await expect(win.locator(".pane")).toHaveCount(3);

  // Ending the session puts the work area back to one tab of one pane for the next.
  await tool("end_lockdown", { outcome: "completed" });
  await tool("start_lockdown", { goal: "Again", tabs: [`http://localhost:${port}/a`] });
  await expect(win.locator(".tab .name")).toHaveText(["Page /a"]);
  await expect(win.locator(".pane")).toHaveCount(1);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);
});

test("files open in a program, and a second one beside the first in a pane of its own", async () => {
  const sumatra = VIEWER.ask;
  const [notes, slides] = ["hw4 notes.pdf", "HW4_Lecture_Pack.pdf"].map((n) => path.join(data, n));
  writeFileSync(notes!, "");
  writeFileSync(slides!, "");
  const opened = () => readFileSync(path.join(data, "focus.log"), "utf8").split("\n").filter((l) => / open /.test(l)).map((l) => l.split(" open ")[1]!.trim());

  await tool("start_lockdown", { goal: "Homework" });
  await tool("find_files", { name: "hw4 lecture" });
  await expect(win.locator(".msg.claude").last()).toHaveText(slides!);

  await tool("open_file", { file: "HW4_Lecture_Pack.pdf", app: sumatra });
  await expect(win.locator(".msg.error").last()).toContainText("full path");
  await tool("open_file", { file: slides, app: GHOST.ask });
  await expect(win.locator(".msg.error").last()).toContainText("cannot be handed a file");

  // The first file brings the program in; the second, split, gets its own window and a pane beside the first.
  await tool("open_file", { file: slides, app: sumatra });
  await expect(win.locator(".tab .name")).toHaveText([VIEWER.name]);
  await expect(win.locator(".pane")).toHaveCount(1);
  await tool("open_file", { file: notes, app: sumatra, split: "right" });
  await expect(win.locator(".pane")).toHaveCount(2);
  await expect(win.locator(".tab .name")).toHaveText([`${VIEWER.name} · hw4 notes.pdf`]);
  // "Starting" shows only while the program has no window, which depends on what this machine is running.
  await expect(win.locator(".pane.focused")).toHaveText(/hw4 notes\.pdf$/);
  expect(opened()).toEqual([`${VIEWER.exe} HW4_Lecture_Pack.pdf`, `${VIEWER.exe} hw4 notes.pdf new window`]);

  // A program that cannot open a second window says so and keeps to the one it has.
  await tool("open_file", { file: slides, app: PLAIN.ask });
  await tool("open_file", { file: notes, app: PLAIN.ask, split: "down" });
  await expect(win.locator(".msg.claude").last()).toContainText("existing window");
  await expect(win.locator(".tab .name")).toHaveText([`${VIEWER.name} · hw4 notes.pdf`, PLAIN.name]);
  await expect(win.locator(".pane")).toHaveCount(1);

  // What the session opened, it closes: the second window when its pane goes...
  const closed = () => readFileSync(path.join(data, "focus.log"), "utf8").split("\n").filter((l) => / close /.test(l)).map((l) => l.split(" close ")[1]!.trim());
  await win.locator(".tab").first().click();
  await expect(win.locator(".pane.focused")).toHaveText(/hw4 notes\.pdf$/);
  await shortcut("W", MOD, "shift");
  await expect(win.locator(".tab .name")).toHaveText([VIEWER.name, PLAIN.name]);
  expect(closed()).toEqual([`${VIEWER.exe}#2`]);
  // ...and at the end of the session, every program it started. (Whether the first program counts depends on whether this machine has it open already.)
  await tool("end_lockdown", { outcome: "completed" });
  await expect(win.locator("body")).toHaveClass("idle");
  expect(closed()).toContain(`app ${PLAIN.exe}`);
});

test("a tab can be saved as a setup and opened again in a later session", async () => {
  const sumatra = OTHER.ask;
  const slides = path.join(data, "HW4_Lecture_Pack.pdf");
  writeFileSync(slides, "");
  const logged = (what: string) => readFileSync(path.join(data, "focus.log"), "utf8").split("\n").filter((l) => l.includes(what)).length;
  const title = `Page /a · ${GHOST.name} · ${OTHER.name}`;

  await tool("start_lockdown", { goal: "x", setup: "Homework" });
  await expect(win.locator(".msg.error")).toContainText('no saved setup named "Homework"');
  await expect(win.locator("body")).toHaveClass("idle");

  // A page beside an app, with a file open in a second app below it.
  await tool("start_lockdown", { goal: "Homework 4", apps: [GHOST.ask], tabs: [`http://localhost:${port}/a`], side_by_side: true });
  await expect(win.locator("body")).toHaveClass("locked");
  await tool("open_file", { file: slides, app: sumatra, split: "down" });
  await expect(win.locator(".tab .name")).toHaveText([title]);
  await expect(win.locator(".pane")).toHaveCount(3);

  // Saved from the tab bar.
  await win.locator("#save").click();
  await win.locator("#savename").fill("Homework");
  await win.locator("#savename").press("Enter");
  await expect(win.locator(".msg.note", { hasText: "Saved setup: Homework" })).toBeVisible();
  await expect(win.locator("#savename")).toBeHidden();
  const saved = JSON.parse(readFileSync(path.join(data, "setups.json"), "utf8"));
  expect(saved).toMatchObject([{ name: "Homework", goal: "Homework 4", sites: ["localhost"], layout: { kind: "split", dir: "row", a: { kind: "web", url: `http://localhost:${port}/a` } } }]);
  await tool("end_lockdown", { outcome: "completed" });

  // The next time the app is opened, the greeting offers it.
  await quit(app);
  app = await electron.launch({ args: ["."], env: { ...process.env, FOCUS_TEST: "1", FOCUS_DATA: data, FOCUS_FILE_ROOTS: data } });
  win = await app.firstWindow();
  await expect(win.locator(".hello .pick")).toHaveText(["Homework"]);
  await expect(win.locator(".hello .pick")).toHaveAttribute("title", `localhost:${port} | ${GHOST.name} | ${OTHER.name} with HW4_Lecture_Pack.pdf`);

  // Starting with it allows what it needs and lays it out as it was, file included.
  await tool("start_lockdown", { goal: "Homework 4 again", setup: "homework" });
  await expect(win.locator("body")).toHaveClass("locked");
  await expect(win.locator(".tab .name")).toHaveText([title]);
  await expect(win.locator(".pane")).toHaveCount(3);
  await expect.poll(async () => (await views()).map((v) => v.page)).toEqual(["/a"]);
  await expect(win.locator(".pane", { hasText: GHOST.name })).toBeVisible();
  expect(logged(`open ${OTHER.exe} HW4_Lecture_Pack.pdf`)).toBe(2);
  await expect(win.locator(".msg.claude").last()).toContainText(`Sites: localhost. Apps: ${GHOST.name} (${GHOST.exe}), ${OTHER.name} (${OTHER.exe})`);

  // An empty pane offers it too; inside what the lock already allows, it opens without Claude.
  await win.locator("#newtab").click();
  await expect(win.locator("#save")).toBeHidden();
  await win.locator(".pane .pick", { hasText: "Homework" }).click();
  await expect(win.locator(".tab .name")).toHaveText([title, title]);
  await expect(win.locator(".pane")).toHaveCount(3);
  await expect.poll(async () => (await pageUrl()).length).toBe(2);

  await tool("delete_setup", { name: "Homework" });
  await win.locator("#newtab").click();
  await expect(win.locator(".pane .pick", { hasText: "Homework" })).toHaveCount(0);
  await tool("open_setup", { name: "Homework" });
  await expect(win.locator(".msg.error").last()).toContainText("None are saved yet");
});
