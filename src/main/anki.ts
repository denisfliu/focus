/** Read-only use of Anki through its AnkiConnect add-on: deck names and how much is due. */
const ENDPOINT = process.env.ANKI_CONNECT_URL ?? "http://127.0.0.1:8765";

async function invoke<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(ENDPOINT, { method: "POST", body: JSON.stringify({ action, version: 6, params }), signal: AbortSignal.timeout(8000) });
  } catch {
    throw new Error("Anki is not reachable. It must be open, with the AnkiConnect add-on enabled.");
  }
  const body = (await res.json()) as { result: T; error: string | null };
  if (body.error) throw new Error(body.error);
  return body.result;
}

export interface DeckDue {
  name: string;
  new: number;
  learning: number;
  review: number;
  due: number;
}

interface DeckStats {
  deck_id: number;
  new_count: number;
  learn_count: number;
  review_count: number;
}

/**
 * What Anki's deck list shows for the named decks (all decks when none are named). AnkiConnect
 * reports stats by deck id with only the last part of the name, so full names are joined back by id.
 */
export async function decks(names?: string[]): Promise<DeckDue[]> {
  const ids = await invoke<Record<string, number>>("deckNamesAndIds");
  // Only names that exist are ever sent on; see deckDue.
  const wanted = (names ?? Object.keys(ids)).filter((n) => Object.hasOwn(ids, n));
  if (wanted.length === 0) return [];
  const stats = await invoke<Record<string, DeckStats>>("getDeckStats", { decks: wanted });
  const nameOf = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
  return Object.values(stats)
    .flatMap((d) => {
      const name = nameOf.get(d.deck_id);
      return name ? [{ name, new: d.new_count, learning: d.learn_count, review: d.review_count, due: d.new_count + d.learn_count + d.review_count }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Due counts for one deck, or null if there is no deck of that name. The name is checked against
 * the deck list first: asking AnkiConnect for the stats of a name that does not exist CREATES an
 * empty deck of that name in the user's collection.
 */
export async function deckDue(name: string): Promise<DeckDue | null> {
  const ids = await invoke<Record<string, number>>("deckNamesAndIds");
  if (!Object.hasOwn(ids, name)) return null;
  return (await decks([name])).find((d) => d.name === name) ?? null;
}

export async function deckNames(): Promise<string[]> {
  return Object.keys(await invoke<Record<string, number>>("deckNamesAndIds")).sort((a, b) => a.localeCompare(b));
}

export async function reachable(): Promise<boolean> {
  try {
    await invoke<number>("version");
    return true;
  } catch {
    return false;
  }
}

/** Deck names that plausibly are what someone meant by a name that does not exist. */
export function similar(names: readonly string[], wanted: string): string[] {
  const words = wanted.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return names.filter((n) => words.some((w) => n.toLowerCase().includes(w))).slice(0, 12);
}
