import assert from "node:assert/strict";
import { test } from "node:test";
import { allows, parseRule, ruleText, toUrl } from "../src/main/sites";
import { findSplit, neighbour, panes, splitAt, without } from "../src/main/layout";

const rules = (...r: string[]) => r.map((x) => parseRule(x)!);

test("a host rule covers the host, www and subdomains, nothing else", () => {
  const r = rules("wikipedia.org");
  assert.ok(allows(r, "https://wikipedia.org/"));
  assert.ok(allows(r, "https://www.wikipedia.org/wiki/X"));
  assert.ok(allows(r, "https://en.wikipedia.org/wiki/X"));
  assert.ok(!allows(r, "https://notwikipedia.org/"));
  assert.ok(!allows(r, "https://wikipedia.org.evil.com/"));
});

test("a path rule allows one page of a site", () => {
  const r = rules("https://www.youtube.com/watch?v=abc");
  assert.equal(ruleText(r[0]!), "youtube.com/watch?v=abc");
  assert.ok(allows(r, "https://www.youtube.com/watch?v=abc&t=10"));
  assert.ok(!allows(r, "https://www.youtube.com/watch?v=zzz"));
  assert.ok(!allows(r, "https://www.youtube.com/"));
});

test("rules are normalised from what people type", () => {
  assert.deepEqual(parseRule("HTTPS://WWW.Example.com/"), { host: "example.com", path: "" });
  assert.deepEqual(parseRule("*.example.com"), { host: "example.com", path: "" });
  assert.deepEqual(parseRule("localhost:3000/app"), { host: "localhost", path: "/app" });
  assert.equal(parseRule("wikipedia"), null);
  assert.equal(parseRule(""), null);
});

test("internal pages pass, other schemes do not", () => {
  assert.ok(allows([], "file:///C:/x/blocked.html?u=1"));
  assert.ok(allows([], "about:blank"));
  assert.ok(!allows(rules("example.com"), "ftp://example.com/"));
  assert.ok(!allows(rules("example.com"), "javascript:alert(1)"));
  assert.ok(!allows([], "https://example.com/"));
});

test("typed addresses become https URLs", () => {
  assert.equal(toUrl("example.com/a"), "https://example.com/a");
  assert.equal(toUrl("http://example.com"), "http://example.com/");
  assert.equal(toUrl("two words"), null);
  assert.equal(toUrl("file:///c:/x"), null);
});

test("layout: split, remove and reading order", () => {
  const p1 = { kind: "pane" as const, id: "p1", item: "a" };
  const p2 = { kind: "pane" as const, id: "p2", item: "b" };
  const p3 = { kind: "pane" as const, id: "p3", item: null };
  let root = splitAt(p1, "p1", "row", p2, "s1");
  root = splitAt(root, "p1", "column", p3, "s2");
  assert.deepEqual(panes(root).map((p) => p.id), ["p1", "p3", "p2"]);
  // Pane nodes keep their identity, so a held pane still belongs to the tree.
  assert.equal(panes(root)[0], p1);
  assert.equal(findSplit(root, "s2")?.dir, "column");
  const rest = without(root, "p1")!;
  assert.deepEqual(panes(rest).map((p) => p.id), ["p3", "p2"]);
  assert.equal(findSplit(rest, "s2"), null);
  assert.equal(without(p1, "p1"), null);
});

test("layout: the neighbour in a direction is the closest pane sharing an edge", () => {
  // Left column split in two, one tall pane on the right.
  const rects = new Map([
    ["top", { x: 0, y: 0, width: 400, height: 300 }],
    ["bottom", { x: 0, y: 305, width: 400, height: 295 }],
    ["right", { x: 405, y: 0, width: 400, height: 600 }],
  ]);
  assert.equal(neighbour(rects, "top", "right"), "right");
  assert.equal(neighbour(rects, "top", "down"), "bottom");
  assert.equal(neighbour(rects, "bottom", "up"), "top");
  assert.equal(neighbour(rects, "right", "left"), "top");
  assert.equal(neighbour(rects, "top", "left"), null);
  assert.equal(neighbour(rects, "bottom", "down"), null);
});
