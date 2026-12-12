import { _electron as electron, expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { quit } from "./quit";

/**
 * Anki progress against a stand-in for AnkiConnect that copies its one dangerous habit: asking
 * for the stats of a deck name that does not exist creates that deck.
 */
test("deck names are verified, can be corrected mid-lock, and zero due ends the lock", async () => {
  const decks = new Map<string, { id: number; due: number }>([
    ["Quizbowl: Ryan's Myth::studied_poetry", { id: 11, due: 3 }],
    ["Quizbowl3::lit::poetry", { id: 12, due: 7 }],
    ["Default", { id: 1, due: 0 }],
  ]);
  const created: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { action, params } = JSON.parse(body) as { action: string; params?: { decks?: string[] } };
      let result: unknown = null;
      if (action === "version") result = 6;
      else if (action === "deckNamesAndIds") result = Object.fromEntries([...decks].map(([n, d]) => [n, d.id]));
      else if (action === "getDeckStats") {
        result = {};
        for (const name of params?.decks ?? []) {
          if (!decks.has(name)) {
            decks.set(name, { id: 1000 + decks.size, due: 0 });
            created.push(name);
          }
          const d = decks.get(name)!;
          (result as Record<string, unknown>)[d.id] = { deck_id: d.id, name: name.split("::").pop(), new_count: 0, learn_count: 0, review_count: d.due };
        }
      }
      res.end(JSON.stringify({ result, error: null }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const app = await electron.launch({
    args: ["."],
    env: { ...process.env, FOCUS_TEST: "1", ANKI_CONNECT_URL: url, FOCUS_ANKI_POLL_MS: "300", FOCUS_DATA: mkdtempSync(path.join(tmpdir(), "focus-anki-")) },
  });
  try {
    const win = await app.firstWindow();
    const tool = async (name: string, args: object) => {
      await win.locator("#input").fill(`/tool ${name} ${JSON.stringify(args)}`);
      await win.locator("#input").press("Enter");
    };
    await expect(win.locator(".hello")).toBeVisible();

    // A name that does not exist is refused with the likely candidates, and nothing is created in Anki.
    await tool("start_lockdown", { goal: "Poetry", anki_deck: "poetry" });
    await expect(win.locator(".msg.error")).toContainText("There is no Anki deck named");
    await expect(win.locator(".msg.error")).toContainText("Quizbowl: Ryan's Myth::studied_poetry");
    await expect(win.locator("body")).toHaveClass("idle");

    await tool("anki_decks", {});
    await expect(win.locator(".msg.claude").last()).toContainText("Quizbowl3::lit::poetry: 7 due");
    await expect(win.locator(".msg.claude").last()).toContainText("Default: nothing due");

    await tool("start_lockdown", { goal: "Poetry", anki_deck: "Quizbowl3::lit::poetry" });
    await expect(win.locator("body")).toHaveClass("locked");
    await expect(win.locator("#progress")).toHaveText("7 due");

    // The deck can be corrected while locked.
    await tool("update_lockdown", { anki_deck: "studied_poetry" });
    await expect(win.locator(".msg.error").last()).toContainText("Quizbowl: Ryan's Myth::studied_poetry");
    await tool("update_lockdown", { anki_deck: "Quizbowl: Ryan's Myth::studied_poetry", goal: "Finish studied_poetry" });
    await expect(win.locator("#progress")).toHaveText("3 due");
    await expect(win.locator("#goal")).toHaveText("Finish studied_poetry");

    // Progress follows Anki; the other deck reaching zero means nothing; this one reaching zero ends the lock.
    decks.get("Quizbowl3::lit::poetry")!.due = 0;
    decks.get("Quizbowl: Ryan's Myth::studied_poetry")!.due = 1;
    await expect(win.locator("#progress")).toHaveText("1 due");
    await expect(win.locator("body")).toHaveClass("locked");
    decks.get("Quizbowl: Ryan's Myth::studied_poetry")!.due = 0;
    await expect(win.locator("body")).toHaveClass("idle");
    await expect(win.locator(".msg.note.good").last()).toContainText("Done after 0 min");

    expect(created).toEqual([]);
  } finally {
    await quit(app);
    server.close();
  }
});
