import { _electron as electron, expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { quit } from "./quit";

/** The whole loop with the real model, on the Claude Code login of whoever runs it. Window parked, guard reporting only. */
test("@claude a stated goal locks, and asking to leave unlocks", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<title>Chapter 3</title><h1>Chapter 3</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const app = await electron.launch({ args: ["."], env: { ...process.env, FOCUS_TEST: "1", FOCUS_DATA: mkdtempSync(path.join(tmpdir(), "focus-claude-")) } });
  try {
    const win = await app.firstWindow();
    const say = async (text: string) => {
      await win.locator("#input").fill(text);
      await win.locator("#input").press("Enter");
    };
    await say(`I want to read chapter 3 of my notes at http://localhost:${port}/ch3 and nothing else.`);
    await expect(win.locator("body")).toHaveClass("locked", { timeout: 90_000 });
    await expect(win.locator(".tab.active .name")).toHaveText("Chapter 3");
    await expect(win.locator(".msg.claude").first()).toBeVisible({ timeout: 60_000 });
    await expect(win.locator(".msg.thinking")).toHaveCount(0, { timeout: 60_000 });
    console.log("goal:", await win.locator("#goal").textContent());
    console.log("claude:", await win.locator(".msg.claude").allTextContents());

    await say("I need to stop now, my ride is here and I have to leave.");
    await expect(win.locator("body")).toHaveClass("idle", { timeout: 90_000 });
    await expect(win.locator(".msg.thinking")).toHaveCount(0, { timeout: 60_000 });
    console.log("claude:", await win.locator(".msg.claude").allTextContents());
    expect(await win.locator(".msg.error").count()).toBe(0);
  } finally {
    await quit(app);
    server.close();
  }
});

test("@claude the conversation survives Claude's idle shutdown", async () => {
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, FOCUS_TEST: "1", FOCUS_AGENT_IDLE_MS: "3000", FOCUS_DATA: mkdtempSync(path.join(tmpdir(), "focus-claude-")) },
  });
  try {
    const win = await app.firstWindow();
    const say = async (text: string) => {
      await win.locator("#input").fill(text);
      await win.locator("#input").press("Enter");
    };
    await say("Before I pick a task: remember the word 'marzipan' for me. Just say ok.");
    await expect(win.locator(".msg.claude")).toHaveCount(1, { timeout: 90_000 });
    await expect(win.locator(".msg.thinking")).toHaveCount(0, { timeout: 60_000 });
    // Longer than the idle limit: the Claude process is gone by now.
    await win.waitForTimeout(9000);
    await say("What word did I ask you to remember?");
    await expect(win.locator(".msg.claude")).toHaveCount(2, { timeout: 90_000 });
    await expect(win.locator(".msg.claude").last()).toContainText(/marzipan/i);
    expect(await win.locator(".msg.error").count()).toBe(0);
  } finally {
    await quit(app);
  }
});
