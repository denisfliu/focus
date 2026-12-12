import { readFileSync, writeFileSync } from "node:fs";
import type { SplitDir } from "../shared";

/** What a pane of a saved setup held. */
export type SavedPane =
  | { kind: "web"; url: string }
  /** An app by its Start Menu name and executable, with where the executable was if that was known; `file` is what its window had open, `own` marks a further window of an app that already has a pane. */
  | { kind: "app"; name: string; exe: string; path?: string; file?: string; own?: boolean }
  | { kind: "empty" };

export type SavedNode = SavedPane | { kind: "split"; dir: SplitDir; ratio: number; a: SavedNode; b: SavedNode };

/** A tab's arrangement kept under a name, to be opened again in a later session. */
export interface SavedSetup {
  name: string;
  /** The goal of the session it was saved in, as a hint for the next. */
  goal: string;
  savedAt: number;
  /** The sites that session allowed, sign-in hosts included, so its pages load again. */
  sites: string[];
  layout: SavedNode;
}

export function savedPanes(node: SavedNode): SavedPane[] {
  return node.kind === "split" ? [...savedPanes(node.a), ...savedPanes(node.b)] : [node];
}

/** One line saying what a setup holds, for Claude and for tooltips. */
export function describeSetup(s: SavedSetup): string {
  const parts = savedPanes(s.layout).flatMap((p) => {
    if (p.kind === "web") return [URL.canParse(p.url) ? new URL(p.url).host : p.url];
    if (p.kind === "app") return [p.file ? `${p.name} with ${p.file.split(/[\\/]/).pop()}` : p.name];
    return [];
  });
  return parts.join(" | ") || "empty";
}

/** The saved setups, in a JSON file. Names are compared without regard to case. */
export class Setups {
  constructor(private file: string) {}

  list(): SavedSetup[] {
    try {
      const all: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      return Array.isArray(all) ? (all as SavedSetup[]) : [];
    } catch {
      // No file yet, or one that cannot be read: there are no saved setups.
      return [];
    }
  }

  get(name: string): SavedSetup | undefined {
    return this.list().find((s) => same(s.name, name));
  }

  /** Save a setup, replacing one of the same name. */
  put(setup: SavedSetup): void {
    writeFileSync(this.file, JSON.stringify([...this.list().filter((s) => !same(s.name, setup.name)), setup], null, 2));
  }

  /** True if there was one to remove. */
  remove(name: string): boolean {
    const all = this.list();
    const rest = all.filter((s) => !same(s.name, name));
    if (rest.length !== all.length) writeFileSync(this.file, JSON.stringify(rest, null, 2));
    return rest.length !== all.length;
  }
}

function same(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
