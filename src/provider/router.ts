// Where a request finds the plugin generation that serves it (ARCHITECTURE §3.8).
//
// OpenCode caches one `LanguageModelV3` per location and reuses it after a plugin
// reload, so a model created by a disposed generation would still call the
// `Sessions` it captured — and every turn on it would be refused as shutting
// down. The `model.request` hook of the live generation writes its id, and this
// map is what that id resolves to.
//
// This is a router, not a shared runtime: each generation still owns its children,
// its permissions and its storage. An entry is per location because every location
// activates its own generation, and the id is the only thing two of them share.
//
// Ported from the MIT-licensed opencode-vibe-agent.

import type { Sessions } from "./sessions.ts";

/**
 * On `globalThis`, not in this module: a reload can load a fresh copy of this
 * module for the new generation while the cached model still holds the old copy.
 * A table per copy would leave the old model looking in a table the new
 * generation never registered in ("no live plugin generation backs this request").
 */
const TABLE = Symbol.for("opencode-vibe-acp.generations.v1");
const generations: Map<string, Sessions> = ((globalThis as Record<symbol, unknown>)[TABLE] ??= new Map()) as Map<
  string,
  Sessions
>;

/**
 * Every activation this process still has to end when it goes, and a count of the
 * activations that ever registered.
 *
 * A generation that was disposed stays here while a turn it left running still runs
 * (`Sessions.dispose`), because the process exiting must end that child too: the child
 * is spawned detached, so nothing else in this process owns it. The count is how a
 * disposed generation tells a reload from a shutdown — a reload registers a successor
 * within milliseconds, a shutdown never does.
 */
interface Book {
  running: Set<Sessions>;
  registrations: number;
}

const BOOK = Symbol.for("opencode-vibe-acp.generations.book.v1");
const book: Book = ((globalThis as Record<symbol, unknown>)[BOOK] ??= {
  running: new Set<Sessions>(),
  registrations: 0,
}) as Book;

/** Records the runtime of one activation. A re-registered id belongs to the newest. */
export function register(id: string, sessions: Sessions): void {
  generations.set(id, sessions);
  book.running.add(sessions);
  book.registrations += 1;
}

/** The runtime a request routes to, when a live generation still owns the id. */
export function resolve(id: string | undefined): Sessions | undefined {
  return id === undefined ? undefined : generations.get(id);
}

/**
 * Forgets one generation's runtime. It deletes only when the stored value is that
 * same object, so a stale finalizer can never remove a newer registration. The
 * generation stays in `running` until its last turn ends (`release`), because an
 * exiting process still has to end the child that turn owns.
 */
export function retire(id: string, sessions: Sessions): void {
  if (generations.get(id) === sessions) generations.delete(id);
}

/** Drops a disposed generation once it has no turn left running. */
export function release(sessions: Sessions): void {
  book.running.delete(sessions);
}

/** How many activations ever registered: unchanged means nothing replaced one. */
export function registrations(): number {
  return book.registrations;
}

/** Ends every child this process still owns, now: the process is going away. */
export function endAll(): void {
  for (const sessions of book.running) sessions.endNow();
}
