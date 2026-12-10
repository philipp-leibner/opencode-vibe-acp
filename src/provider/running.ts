// Turns that outlive the generation that started them (ARCHITECTURE §3.8).
//
// A generation is often disposed because the host replaced it — a location reboot,
// a plugin reload — not because anything ended. Such a turn keeps running (see
// `Sessions.dispose`), so the replacement generation can be handed the same OpenCode
// session while the old turn is still going. This table is how it waits for that turn
// instead of starting a second child beside it on the same Vibe session.
//
// On `globalThis`, like the router: a reload loads a fresh copy of this module while
// the turn still belongs to the old copy, and a table per copy would let both run.

const TABLE = Symbol.for("opencode-vibe-acp.running.v1");
const queues: Map<string, Promise<void>> = ((globalThis as Record<symbol, unknown>)[TABLE] ??= new Map()) as Map<
  string,
  Promise<void>
>;

/**
 * Runs `work` after every earlier turn of this session, whichever generation runs
 * them. A turn that throws does not hold the next one back.
 */
export function exclusive<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(sessionID) ?? Promise.resolve();
  const mine = previous.then(work, work);
  const tail = mine.then(
    () => undefined,
    () => undefined,
  );
  queues.set(sessionID, tail);
  void tail.finally(() => {
    if (queues.get(sessionID) === tail) queues.delete(sessionID);
  });
  return mine;
}
