// The session registry and the turn runner (ARCHITECTURE §3).
//
// One `vibe-acp` child per OpenCode session, spawned lazily; one persistent ACP
// session inside it, whose mapping `opencodeSessionId → {vibeSessionId, seen}` is
// persisted so a plugin restart reopens it with `session/load`. Every ask Vibe
// makes reaches OpenCode through the public Effect assertion, so a fence or abort
// interrupts a pending approval.
//
// What this object starts it also ends, through one retirement: `session.deleted`,
// dispose, a lineage restart, a fence that cannot keep the child, and a child that
// exits on its own all terminate that child's tree, and the next turn joins the
// retirement before it respawns. A process this plugin did not start is never
// signalled.
//
// Ported from the MIT-licensed opencode-vibe-agent, adapted to this plugin's
// hand-rolled ACP client (one child per session, not the shared pool the `vibe`
// tool uses).

import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { LanguageModelV3Prompt, LanguageModelV3Usage } from "@ai-sdk/provider";
import { Effect, Fiber } from "effect";

import { AcpClient } from "../acp-client.ts";
import {
  type AcpConfigOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpSessionNewResult,
  returnsCompactionSummary,
  supportsImageInput,
} from "../protocol.ts";
import {
  CLIENT_INFO,
  STORAGE_MIRROR,
  STORAGE_SESSION,
  UTILITY_SETTING,
  parseMode,
  type ApprovalMode,
  type SessionKind,
} from "./config.ts";
import { sanitize } from "./redact.ts";
import {
  EMPTY_USAGE,
  carryCounters,
  contextFromUpdate,
  countsFromResponse,
  countsFromUpdate,
  finishReason,
  lastCallUsage,
  sameCounts,
  type Counts,
  type TurnEvent,
} from "./convert.ts";
import {
  MAX_IMAGES_PER_PROMPT,
  NOTICE,
  compactionCommand,
  compactionFallback,
  compactionRequest,
  conformSummary,
  content,
  followUp,
  seedEndsWith,
  transcript,
  type ImageBlock,
} from "./prompt.ts";
import { answer, decide, map, type AnnouncedCall, type Assert, type AssertRequest, type Check, type Outcome } from "./permission.ts";
import { TOOL_PREFIX, type McpHandler, type McpResult, type McpServerSpec } from "./mcp-server.ts";
import { run as runTool, type Offered } from "./tool-bridge.ts";
import { exclusive } from "./running.ts";
import { registrations, release } from "./router.ts";
import { events as childEvents, isChildId, progress as childProgress, readChild } from "./subagents.ts";
import { AllowanceRefused, decideAllowance, requireIdentity, type AccountAnswer, type IdentityAnswer } from "./gate.ts";
import { readLimits, type Limits } from "./limits.ts";
import { isPreview, previewSource } from "./titles.ts";

/** What the chat shows when a steering message ended a running turn before it spoke. */
const STEERED_NOTICE = "Paused to read your message.\n\n";

/** One request the plugin admits and runs. */
export interface RunInput {
  sessionID: string;
  agent: string;
  kind: SessionKind;
  model: string;
  thinking?: string;
  mode?: ApprovalMode;
  prompt: LanguageModelV3Prompt;
  signal: AbortSignal;
  emit: (event: TurnEvent) => void;
}

/** Public plugin storage, as the host exposes it. */
export interface SessionStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/** The session directory OpenCode reports, or a refusal. */
export type DirectorySource = (sessionID: string) => Promise<string>;

export interface Launcher {
  readonly binary: string | undefined;
  readonly args?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /** The one budget the child's teardown shares; a test may lower it to exercise the unconfirmed path. */
  readonly teardownMs?: number;
  /** Teardown seam: withholds the child's exit until the holder releases it (tests only). */
  readonly holdChildExit?: (release: () => void) => void;
  /**
   * The child's default deadline for a control request (tests only). A prompt never
   * uses it: a turn runs until it ends, the user stops it, or the child dies.
   */
  readonly requestTimeoutMs?: number;
}

/** OpenCode's own tools, offered to Vibe over MCP (`tool-bridge.ts`). */
export interface Bridge {
  /** Opens one session's route; the handler is that session's. */
  open(handler: McpHandler): Promise<{ readonly token: string; readonly spec: McpServerSpec }>;
  close(token: string): void;
  /** The tools offered right now, by OpenCode tool id. */
  tools(): Promise<ReadonlyMap<string, Offered>>;
  /**
   * The assistant message a provider tool call was recorded under, once the host
   * announced it; `undefined` when it does not arrive within `timeoutMs`.
   */
  messageOf(sessionID: string, callID: string, timeoutMs: number): Promise<string | undefined>;
}

/** Creates the OpenCode child sessions that mirror Vibe's subagents (`subagents.ts`). */
export interface Children {
  /** Creates the child session and returns its id. */
  create(input: {
    readonly parentSessionID: string;
    readonly directory: string;
    readonly title: string;
    readonly model: string;
    readonly agent: string;
  }): Promise<string>;
  /** Sends the child its task, which starts its (mirrored) turn. */
  prompt(sessionID: string, text: string): Promise<void>;
}

export interface SessionOptions {
  readonly launcher: Launcher;
  /** Mirrors Vibe's subagents as child sessions; absent, they stay a tool call. */
  readonly children?: Children;
  /** How often a mirror reads its subagent's session store (tests lower it). */
  readonly mirrorPollMs?: number;
  /** How long a mirror waits on a subagent whose store does not move (tests lower it). */
  readonly mirrorIdleMs?: number;
  /** Hands OpenCode's own tools to Vibe; absent, Vibe has only its own. */
  readonly bridge?: Bridge;
  /** Receives the titles Vibe announces for a session (`titles.ts`); absent, they are dropped. */
  readonly titles?: (sessionID: string, title: string) => void;
  readonly store: SessionStore;
  /** The public Effect assertion, `ctx.permission.assert`. */
  readonly assert: Assert;
  /** `ctx.session.get`'s location, read once per session (ARCHITECTURE §3.1). */
  readonly directory: DirectorySource;
  /** Decision trace: used by tests and by the packaged gates, never for secrets. */
  readonly note?: (event: string, data?: Record<string, unknown>) => void;
  /** Bounded wait for `session/cancel` to settle its prompt (§3.5). */
  readonly cancelSettleMs?: number;
  /**
   * How long a disposed generation waits for a successor before ending what it left
   * running: a reload registers one within milliseconds, a shutdown never does.
   */
  readonly orphanGraceMs?: number;
  /**
   * The per-model vision facts (ARCHITECTURE §3.2). When absent, the catalogue
   * Vibe itself fetched is read, the same source discovery reads: a model whose
   * entry says `vision: false` must not receive image blocks even though the
   * runtime advertises that it takes them.
   */
  readonly limits?: Limits;
}

/** How many sent prompts are kept to recognise Vibe's preview of one. */
const SENT_PROMPTS_KEPT = 4;
/** How long `session/cancel` gets before the tree is retired. */
const CANCEL_SETTLE_MS = 5_000;

/** How long a disposed generation waits for a successor before it ends its children. */
const ORPHAN_GRACE_MS = 15_000;

/** How often a prompt refused for a still-running turn is re-sent after the cancel. */
const ORPHAN_RETRY_MS = 200;

/**
 * The updates Vibe emits only after it has taken a prompt (§3.1). Anything absent
 * here is bookkeeping it sends on its own schedule, so none of it says the prompt
 * arrived.
 */
const ACCEPTANCE = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** What storage keeps for one OpenCode session (§3.1). No user text is stored. */
export interface Seen {
  readonly count: number;
  readonly hash: string;
}

/** One ACP call announced in the stream; the permission request carries only its id. */
interface Call extends AnnouncedCall {
  consumed: boolean;
  settled: boolean;
  /** The name the call is shown under: a bridged tool's own OpenCode id. */
  display: string;
  /** A bridged call whose permission ask the host already granted. */
  approved?: boolean;
  /** A bridged call an MCP request already took, so a second request cannot. */
  claimed?: boolean;
}

/** One native `/compact` call or missing-mapping transcript fallback. */
interface CompactionState {
  /** True only for the one-turn transcript summary used when no mapping exists. */
  readonly recovering: boolean;
  /** OpenCode's summary instruction, passed on to Vibe. */
  readonly instructions?: string;
  /** The headings of which OpenCode requires at least one in the summary. */
  readonly headings: ReadonlyArray<string>;
  /** Set when recovery starts or the prompt is dispatched, so every outcome resynchronises. */
  attempted: boolean;
  callId?: string;
  summary?: string;
  error?: string;
}

/** What one in-flight turn holds. */
interface Live {
  readonly sessionID: string;
  readonly agent: string;
  /** The Vibe model this turn runs, which a mirrored subagent session is shown on. */
  readonly model: string;
  /** Present only for a compaction request. */
  readonly compaction?: CompactionState;
  readonly emit: (event: TurnEvent) => void;
  readonly fenced: { value: boolean };
  readonly finished: { value: boolean };
  /** Set when the turn starts closing: every later ask is cancelled, never asserted. */
  readonly closing: { value: boolean };
  /** Every call of this turn, by ACP call id: announced, consumed and settled. */
  readonly calls: Map<string, Call>;
  readonly fibers: Set<Fiber.Fiber<void, unknown>>;
  /** Set once this turn's prompt was sent; later usage updates are its own. */
  delivered: boolean;
  /** The count this turn's prompt delivers, which is what an acknowledgement records. */
  seen?: Seen;
  /** Set once Vibe showed it took this prompt: evidence, or a successful response. */
  accepted?: boolean;
  /** The accepted-message count this prompt leaves behind, when the count is known. */
  messages?: number;
  /** The marker this turn wrote, kept so an unsettled turn blocks the next one here too. */
  marker?: { readonly inflight: Seen; readonly prior?: Seen; readonly messages?: number };
  /** Set by the first notification after the prompt: Vibe took the request. */
  acknowledged?: boolean;
  /** The durable write that acknowledgement issued, joined before the turn records. */
  ack?: Promise<void>;
  /** The prompt this turn waits on, so a cancel can be raced against it. */
  pending?: Promise<unknown>;
  /** The turn's one join: every terminal path awaits this exact promise. */
  join?: Promise<void>;
  /** The turn's one stop: a second fence awaits it instead of returning early. */
  stop?: Promise<void>;
  /** The last cumulative counters seen while this turn's prompt was in flight. */
  usage?: Counts;
  /** The snapshot immediately before `usage`, so the final call's prompt is a delta. */
  before?: Counts;
  /** Vibe's measurement of its newest model call (`usage_update.used`), if any. */
  context?: number;
  /** Set while the prompt request is in flight, so only its own updates count. */
  prompting?: boolean;
  /** Set when a steering message asked this turn to end, so the next step starts at once. */
  steered?: boolean;
  /** Set once this turn's soft cancel was sent, so a steer never cancels twice. */
  steerSent?: boolean;
  /** Set once any agent text arrived, so a steered turn that said nothing can say why. */
  texted?: boolean;
  /**
   * Resolves when a cancelled turn abandons its prompt: a retired child may never
   * answer it, so the turn must not wait for a reply that cannot come (§3.5).
   */
  readonly abandoned: Promise<void>;
  readonly abandon: () => void;
}

interface Entry {
  readonly sessionID: string;
  /** The session directory; the child's cwd and the resource base. */
  cwd: string;
  child?: AcpClient;
  /** The retirement of the child this entry last owned, joined before a respawn. */
  closing?: Promise<void>;
  /**
   * A retirement whose tree could not be confirmed gone (§3.5). Nothing new starts
   * beside it: the next turn retries the teardown and refuses while it still cannot
   * be proven.
   */
  unconfirmed?: { readonly client: AcpClient; readonly note: string };
  /** The persistent ACP session, reopened with `session/load` after a restart. */
  vibeSessionId?: string;
  /** True only when storage returned no row; malformed rows never qualify for fallback. */
  mappingMissing?: boolean;
  /** The starts of the prompts sent to Vibe, newest last: Vibe's previews of them are not titles. */
  sentPrompts?: string[];
  /** The throwaway fallback session whose late titles must never be relayed. */
  fallbackSessionId?: string;
  seen?: Seen;
  /** Cumulative counters as of `session/new` or `session/load` (ARCHITECTURE §3.6). */
  baseline?: Counts;
  /** The model whose gate passed on this ACP session. */
  checkedModel?: string;
  /**
   * Why the session may not be resumed at all (§3.1): a request reached Vibe and
   * whether it ran was never recorded.
   */
  stale?: string;
  /** How many user messages this Vibe session has accepted (§3.1). */
  messages?: number;
  /**
   * A row whose in-flight marker outlived its turn, kept instead of refused
   * outright: the reopened session's replay decides whether those messages arrived.
   */
  unverified?: { readonly inflight: Seen; readonly prior?: Seen; readonly messages?: number };
  /** The user messages a `session/load` replay carried, in arrival order. */
  replayed?: string[];
  /** The `messageId` `replayed` ends with, so that message's chunks concatenate. */
  replayId?: string;
  /** Set while a `session/load` replay is arriving, so its updates are dropped. */
  loading: boolean;
  /** The config options in force: present while the session is open in this child. */
  options?: ReadonlyArray<AcpConfigOption>;
  /** The runtime's own `promptCapabilities.image`, read from `initialize` (§3.2). */
  image: boolean;
  /** The version the running child reported in `initialize`. */
  version?: string;
  /**
   * What this child's session wrote itself, so a matching value can be trusted as
   * ownership rather than inheritance (§3.2).
   */
  pinned?: { readonly model: string; readonly thinking?: string };
  live?: Live;
  /** This session's route to the tool bridge, opened with its first Vibe session. */
  route?: Promise<{ readonly token: string; readonly spec: McpServerSpec } | undefined>;
}

/** What one turn sends: the seed of a new session, or the inputs not yet delivered. */
interface Plan {
  readonly seedSession: boolean;
  readonly restart: boolean;
  readonly seed: string;
  /** Every user message of this request, which becomes the new `seen`. */
  readonly all: ReadonlyArray<string>;
  /** The images those messages carry, parallel to `all`. */
  readonly images: ReadonlyArray<ReadonlyArray<ImageBlock>>;
  /** The lineage key of each of those messages, parallel to `all`. */
  readonly keys: ReadonlyArray<string>;
}

/**
 * Why an OpenCode session is refused for good (§3.1): a request reached Vibe and
 * whether it ran was never recorded, so no prompt may be sent on that session again.
 */
const CANNOT_RESUME =
  "vibe: this OpenCode session cannot be resumed. Its previous request reached Vibe, but the plugin was " +
  "not able to record that the request was accepted, so whether it ran is unknown. Nothing was sent again: " +
  "start a new OpenCode session and send the message there rather than replaying a prompt that may already " +
  "have taken effect.";

function hash(keys: ReadonlyArray<string>): string {
  return createHash("sha256").update(JSON.stringify(keys)).digest("hex");
}

function seenOf(keys: ReadonlyArray<string>): Seen {
  return { count: keys.length, hash: hash(keys) };
}

function isSeen(value: unknown): value is Seen {
  if (!value || typeof value !== "object") return false;
  const seen = value as Record<string, unknown>;
  return (
    typeof seen.count === "number" && Number.isInteger(seen.count) && seen.count >= 0 && typeof seen.hash === "string"
  );
}

/** Whether a stored value is an accepted-message count. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * The lineage rule of §3.4 as data: the request extends what was delivered when the
 * first `seen.count` user-message keys hash to `seen.hash` and at least that many are
 * present. Anything else — an edit, a revert, a fork, a provider switch, a host
 * compaction, or the same text carrying a different image — is a restart.
 */
function extendsDelivered(seen: Seen | undefined, keys: ReadonlyArray<string>): boolean {
  if (seen === undefined) return false;
  if (keys.length < seen.count) return false;
  return hash(keys.slice(0, seen.count)) === seen.hash;
}

/** Why a request was refused before it could act; every one is a fail-closed path. */
export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Refused";
  }
}

/** The one refusal of a turn the fence already stopped. */
function cancelled(): Refused {
  return new Refused("vibe: the request was cancelled");
}

export class Sessions {
  private readonly entries = new Map<string, Entry>();
  /** The Vibe subagents a child session was already started for, by child id. */
  private readonly mirrored = new Set<string>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly pending = new Set<Promise<void>>();
  /** Sessions that were deleted: nothing may spawn for them again. */
  private readonly closed = new Set<string>();
  private disposed = false;
  /** The turns this generation disposed of while they still ran; see `dispose`. */
  private readonly orphans = new Set<Promise<void>>();
  /** Bridge closers that wait for those turns (index.ts's MCP server). */
  private readonly bridgeClosers: Array<() => Promise<void>> = [];
  private readonly options: SessionOptions;
  /** The per-model vision facts, read once when no `limits` were given. */
  private cachedLimits?: Limits;

  constructor(options: SessionOptions) {
    this.options = options;
  }

  private note(event: string, data?: Record<string, unknown>): void {
    this.options.note?.(event, data);
  }

  /**
   * Whether the selected model's catalogue entry says it takes image input (§3.2).
   * The per-model source: ACP answers image support once for the whole runtime,
   * so only the catalogue is per-model. `undefined` means the catalogue does not
   * say, and the runtime's own answer stands rather than a restriction being
   * invented. The catalogue is read from Vibe's own file, the same source
   * discovery reads, and cached, so a turn never re-reads it.
   */
  private modelVision(modelID: string): boolean | undefined {
    const limits = this.options.limits ?? (this.cachedLimits ??= readLimits({}));
    return limits.vision(modelID);
  }

  /** Runs one request; utility kinds other than native compaction are refused (§3.3). */
  async run(input: RunInput): Promise<void> {
    if (input.kind !== "primary" && input.kind !== "compaction") {
      throw new Refused(
        `vibe: a ${input.kind} request is not served by Vibe. Vibe keeps its own title, and a ` +
          `second Vibe session is still an agent session. Point ${UTILITY_SETTING[input.kind]} in your OpenCode ` +
          "configuration; nothing was sent to Vibe.",
      );
    }
    this.launchable(input.sessionID);
    this.note(input.kind === "compaction" ? "compaction.queued" : "turn.queued", { sessionID: input.sessionID });
    // A generation that replaced this one may still be running a turn of this session
    // (`dispose` leaves it running); the new turn waits for it instead of starting a
    // second child on the same Vibe session.
    return exclusive(input.sessionID, () => this.serialised(input.sessionID, () => this.turn(input)));
  }

  /** `session.deleted` and every other external stop. Idempotent. */
  async stop(sessionID: string, reason: string): Promise<void> {
    this.closed.add(sessionID);
    const entry = this.entries.get(sessionID);
    if (!entry) return;
    if (entry.live) await this.fence(entry.live, reason);
    await this.retire(entry, "graceful");
    await this.unroute(entry);
    if (this.entries.get(sessionID) === entry) this.entries.delete(sessionID);
  }

  /**
   * Ends the live turn early because a steering message is waiting for it.
   *
   * A Vibe turn is a whole agent run, while OpenCode delivers steering input only
   * before the agent's next model call; without this, a message sent mid-run would
   * wait for the run (a build, a test suite) and read as ignored. The turn is
   * cancelled softly, not fenced: the child keeps the session, only this prompt is
   * cancelled, and what it already delivered stays recorded. The cancelled turn
   * ends as a normal stop, so the next step begins at once with the steering text.
   *
   * Returns whether a live turn took the request; a turn still preparing sends its
   * cancel once it has prompted (see `start`).
   */
  steer(sessionID: string): boolean {
    const entry = this.entries.get(sessionID);
    const live = entry?.live;
    if (entry === undefined || live === undefined || live.steered === true) return false;
    if (live.fenced.value || live.closing.value || live.finished.value) return false;
    live.steered = true;
    if (live.prompting === true) this.cancelSteer(entry, live, entry.vibeSessionId);
    return true;
  }

  /** The one soft cancel a steered turn sends; `sessionId` is its ACP session. */
  private cancelSteer(entry: Entry, live: Live, sessionId: string | undefined): void {
    if (live.steerSent === true || sessionId === undefined) return;
    live.steerSent = true;
    this.note("turn.steered", { sessionID: live.sessionID });
    entry.child?.cancel(sessionId);
  }

  /**
   * Stops this generation: no new request is admitted, and every idle child is retired.
   *
   * A turn in flight is not this generation's to end. A generation is usually disposed
   * because the host replaced it — a location reboot, a plugin reload — while the
   * user's request still stands; fencing it there would end a whole agent run with a
   * "cancelled" stop, which reads to the user as an interrupted answer. So the turn
   * keeps its child and its bridge route until it settles, and `settled` retires and
   * unroutes it then. `closeBridge` is what keeps the tool bridge open for it, and
   * `orphanSettled` is how a caller waits for it.
   *
   * A shutdown is not a reload, and this cannot tell them apart on its own: `expire`
   * ends what was left when no successor activation registers, and `endNow` is what the
   * process exit hook calls. Between the two, a child is never left running with nobody
   * watching.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const entries = [...this.entries.values()];
    const idle = entries.filter((entry) => entry.live === undefined);
    for (const entry of idle) this.forget(entry);
    await Promise.all(idle.map((entry) => this.retire(entry, "graceful")));
    await Promise.all(idle.map((entry) => this.unroute(entry)));
    // Whatever is still running — a live turn, or one admitted just before this call
    // that has not reached its child yet — joins itself in `settled`.
    for (const tracked of this.pending) {
      this.orphans.add(
        tracked.then(
          () => undefined,
          () => undefined,
        ),
      );
    }
    this.expire();
    await this.closeBridgeIfSettled();
  }

  /**
   * Ends every child this generation owns, now, and leaves the turns to settle on their
   * own failure. Called by the process exit hook (`router.endAll`): a child spawned
   * detached outlives its parent, so nothing else would ever end it.
   */
  endNow(): void {
    for (const entry of this.entries.values()) {
      entry.child?.terminate();
      entry.unconfirmed?.client.terminate();
    }
  }

  /**
   * Ends what a disposal left running when nothing replaces this generation.
   *
   * A reload registers its successor within milliseconds and this never fires. A host
   * that quits, or tears a location down for good, registers nothing: the turn's stream
   * is gone with it, so the child is ended instead of editing the repository with
   * nobody watching. `registrations` counts activations, so a successor that arrives
   * even once — including one that has already been disposed in turn — counts as a
   * reload and leaves this generation's turns to finish.
   */
  private expire(): void {
    const grace = this.options.orphanGraceMs ?? ORPHAN_GRACE_MS;
    if (grace <= 0) return;
    const mark = registrations();
    const timer = setTimeout(() => {
      if (registrations() !== mark) return;
      this.note("orphans.ended", { reason: "no activation replaced this one" });
      this.endNow();
    }, grace);
    timer.unref?.();
  }

  /** Resolves when every turn this generation left running has ended. */
  async orphanSettled(): Promise<void> {
    await Promise.allSettled([...this.orphans]);
    this.orphans.clear();
  }

  /**
   * Closes this generation's tool bridge now, or when its last running turn ends: that
   * turn's tool calls still reach the host through it after the generation was replaced.
   */
  async closeBridge(close: () => Promise<void>): Promise<void> {
    this.bridgeClosers.push(close);
    await this.closeBridgeIfSettled();
  }

  private async closeBridgeIfSettled(): Promise<void> {
    if (!this.disposed) return;
    // A turn admitted before the disposal may not have reached its child yet, and one
    // in flight still calls through the bridge: neither is over while `pending` holds it.
    if ([...this.entries.values()].some((entry) => entry.live !== undefined)) return;
    if (this.pending.size > 0) return;
    const closers = this.bridgeClosers.splice(0);
    await Promise.allSettled(closers.map((close) => close()));
    // Nothing of this generation is running any more: an exiting process need not end it.
    release(this);
  }

  /**
   * The end of a disposed generation's turn: retire the child it kept alive and close
   * the route it kept open, then the bridge itself if this was the last turn.
   */
  private async settled(entry: Entry): Promise<void> {
    if (!this.disposed || entry.live !== undefined) return;
    this.forget(entry);
    await this.retire(entry, "graceful");
    await this.unroute(entry);
    await this.closeBridgeIfSettled();
  }

  /** Drops the registry's hold on an entry, unless a newer turn already replaced it. */
  private forget(entry: Entry): void {
    if (this.entries.get(entry.sessionID) === entry) this.entries.delete(entry.sessionID);
  }

  /** Whether this plugin instance may still start a child for a session. */
  private launchable(sessionID: string): void {
    if (this.disposed) throw new Refused("vibe: the plugin is shutting down");
    if (this.closed.has(sessionID)) throw new Refused("vibe: the session was deleted, so this request is refused");
  }

  /** A per-session queue, so two prompts of one session never interleave (§3.1). */
  private serialised(sessionID: string, work: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tracked = next.finally(() => {
      if (this.queues.get(sessionID) === tracked) this.queues.delete(sessionID);
    });
    this.queues.set(sessionID, tracked);
    this.pending.add(tracked);
    void tracked
      .finally(() => {
        this.pending.delete(tracked);
        // The last turn of a disposed generation ends here, after its own `settled`
        // already asked to close the bridge: ask again now that nothing is pending.
        if (this.pending.size === 0) void this.closeBridgeIfSettled();
      })
      .catch(() => {});
    return tracked;
  }

  // --------------------------------------------------------------------- turn

  private async turn(input: RunInput): Promise<void> {
    const sessionID = input.sessionID;
    const compacting = input.kind === "compaction";
    this.launchable(sessionID);
    // A session that mirrors a Vibe subagent never reaches Vibe: its turn is the
    // subagent's transcript, read from Vibe's store.
    const mirror = await this.mirrorRow(sessionID);
    if (mirror !== undefined) {
      if (compacting) {
        throw new Refused("vibe: a mirrored subagent session has no Vibe history of its own to compact");
      }
      return this.mirrorTurn(input, mirror);
    }
    const cwd = await this.options.directory(sessionID);
    if (!isAbsolute(cwd) || !isDirectory(cwd)) {
      throw new Refused(`vibe: the session directory ${cwd} is not an existing local directory, so the request is refused`);
    }
    const entry = this.entry(sessionID, cwd);
    const request = compacting ? compactionRequest(input.prompt) : undefined;
    const rendered = transcript(request?.history ?? input.prompt);
    await this.restore(entry);
    // A row left behind by a host that died mid-request is checked against the
    // reopened session's replay, never resumed blindly.
    if (entry.unverified !== undefined && !extendsDelivered(entry.unverified.inflight, rendered.keys)) {
      entry.stale = CANNOT_RESUME;
    }
    if (entry.stale !== undefined) throw new Refused(entry.stale);
    // Checked after the restore, so a request aborted while the mapping was being
    // read never spawns a child and never leaves one to join.
    if (input.signal.aborted) {
      input.emit({ type: "finish", reason: "stop", raw: "aborted before start" });
      return;
    }
    const unverified = entry.unverified !== undefined;
    if (compacting && unverified) {
      throw new Refused(
        "vibe: the saved Vibe session has an unconfirmed prompt, so compaction is refused. " +
          "Send the next message first to reconcile it.",
      );
    }
    const recovering = compacting && entry.mappingMissing === true && entry.vibeSessionId === undefined;
    if (recovering && rendered.users.length === 0) {
      throw new Refused("vibe: there is no OpenCode conversation to compact yet");
    }
    if (compacting && !recovering && entry.vibeSessionId === undefined) {
      throw new Refused("vibe: there is no Vibe conversation to compact yet");
    }
    const restart = !compacting && !unverified && entry.vibeSessionId !== undefined && !extendsDelivered(entry.seen, rendered.keys);
    const seedSession = !compacting && !unverified && (entry.vibeSessionId === undefined || restart);
    if (!compacting && !unverified && !seedSession && (await this.onlyMirrorResults(sessionID, rendered.plain.slice(entry.seen?.count ?? 0)))) {
      // OpenCode hands a finished child's answer back to its parent as a new message.
      // For a mirror, that answer is the subagent's report, which Vibe already
      // received itself: it is recorded as delivered and nothing is sent.
      const stored = await this.persist(entry, seenOf(rendered.keys), entry.messages);
      this.note("subagent.absorbed", { sessionID });
      input.emit({ type: "usage", usage: EMPTY_USAGE });
      input.emit({ type: "finish", reason: "stop", raw: "subagent result" });
      if (stored !== undefined) throw stored;
      return;
    }
    const plan: Plan = {
      seedSession,
      restart,
      seed: rendered.seed,
      all: rendered.users,
      images: rendered.userImages,
      keys: rendered.keys,
    };

    let abandon = () => {};
    const abandoned = new Promise<void>((resolve) => {
      abandon = resolve;
    });
    const live: Live = {
      sessionID,
      agent: input.agent,
      model: input.model,
      ...(request === undefined
        ? {}
        : {
            compaction: {
              attempted: recovering,
              recovering,
              headings: request.headings,
              ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
            },
          }),
      abandoned,
      abandon,
      emit: input.emit,
      fenced: { value: false },
      finished: { value: false },
      closing: { value: false },
      calls: new Map(),
      fibers: new Set(),
      delivered: false,
    };
    entry.live = live;
    try {
      await this.start(entry, live, input, plan);
    } finally {
      if (entry.live === live) entry.live = undefined;
      // A generation disposed while this turn ran keeps its child and route until now.
      await this.settled(entry);
    }
  }

  private entry(sessionID: string, cwd: string): Entry {
    const existing = this.entries.get(sessionID);
    if (existing) {
      existing.cwd = cwd;
      return existing;
    }
    const created: Entry = { sessionID, cwd, loading: false, image: false };
    this.entries.set(sessionID, created);
    return created;
  }

  /** Reads the persisted mapping once per entry (ARCHITECTURE §3.1). */
  private async restore(entry: Entry): Promise<void> {
    if (entry.vibeSessionId !== undefined) return;
    let value: unknown;
    try {
      value = await this.options.store.get(STORAGE_SESSION + entry.sessionID);
    } catch (error) {
      // A read that THROWS is not "no mapping": it is unreadable evidence
      // (corrupt storage, an I/O error), and seeding a fresh Vibe session on top
      // of it would re-run the user's whole conversation. Only a genuine absent
      // key (a `null`/`undefined` return) means "no mapping yet", which is the
      // happy path the caller seeds.
      throw new Refused(
        `vibe: the saved Vibe session mapping could not be read (${sanitize(error, 200)}), so nothing was sent: ` +
          "starting a fresh Vibe session might re-run a request that already took effect. Check the plugin's " +
          "storage and retry once it is readable.",
      );
    }
    entry.mappingMissing = value === null || value === undefined;
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (typeof record.vibeSessionId !== "string" || record.vibeSessionId.length === 0) return;
    if (isSeen(record.inflight)) {
      const marker = record.inflight as { readonly messages?: unknown };
      entry.vibeSessionId = record.vibeSessionId;
      entry.unverified = {
        inflight: record.inflight,
        ...(isSeen(record.seen) ? { prior: record.seen } : {}),
        ...(isCount(marker.messages) ? { messages: marker.messages } : {}),
      };
      return;
    }
    entry.vibeSessionId = record.vibeSessionId;
    if (isSeen(record.seen)) entry.seen = record.seen;
    if (isCount(record.messages)) entry.messages = record.messages;
  }

  /**
   * Records the delivered count as soon as Vibe shows it took the prompt (§3.1): its
   * first notification that can only follow an accepted prompt is that evidence, so
   * a host that dies later leaves a resumable row instead of a marker nothing can settle.
   */
  private acknowledge(entry: Entry, live: Live | undefined): void {
    if (live === undefined || live.accepted !== true || live.closing.value || live.acknowledged === true) return;
    live.acknowledged = true;
    const seen = live.seen;
    const vibeSessionId = entry.vibeSessionId;
    if (seen === undefined || vibeSessionId === undefined) return;
    if (live.messages !== undefined) entry.messages = live.messages;
    entry.unverified = undefined;
    live.ack = this.options.store
      .set(STORAGE_SESSION + entry.sessionID, {
        vibeSessionId,
        seen,
        ...(live.messages === undefined ? {} : { messages: live.messages }),
      })
      .catch(() => {});
  }

  /**
   * Collects the user messages of a `session/load` replay (§3.1). Vibe replays what
   * it emitted, one journal entry under one `messageId`, so consecutive chunks that
   * share an id are one message.
   */
  private replay(entry: Entry, update: Record<string, unknown> & { sessionUpdate?: string }): void {
    if (update.sessionUpdate !== "user_message_chunk") return;
    const text = contentOf(update);
    if (text === undefined) return;
    const id = typeof update.messageId === "string" ? update.messageId : undefined;
    const replayed = (entry.replayed ??= []);
    const last = replayed[replayed.length - 1];
    if (last !== undefined && entry.replayId === id) {
      replayed[replayed.length - 1] = last + text;
      return;
    }
    replayed.push(text);
    entry.replayId = id;
  }

  /**
   * Reconciles a row whose in-flight marker outlived its turn (§3.1), on the replay
   * the reopened session just carried.
   */
  private async confirm(entry: Entry, users: ReadonlyArray<string>): Promise<void> {
    const unverified = entry.unverified;
    if (unverified === undefined) return;
    const { inflight, prior } = unverified;
    const last = entry.replayed?.[entry.replayed.length - 1];
    const seeded = users[inflight.count - 1];
    const expected = prior === undefined ? seeded : followUp(users.slice(prior.count, inflight.count));
    const proven =
      last !== undefined &&
      expected !== undefined &&
      unverified.messages !== undefined &&
      (entry.replayed?.length ?? 0) === unverified.messages + 1 &&
      (prior === undefined ? seedEndsWith(last, expected) : last === expected);
    if (!proven) {
      throw new Refused(
        "vibe: the saved Vibe session was reopened, but its replay does not contain the message the previous " +
          "request sent, so that request cannot be confirmed. A compacted or trimmed replay cannot prove the " +
          "message never arrived, so nothing was sent: start a new OpenCode session to continue.",
      );
    }
    entry.seen = inflight;
    entry.unverified = undefined;
    // `keepMarker`: a failed write must not invalidate the durable marker, because
    // the marker is the only recovery evidence and the in-memory rollback below
    // restores it for this process. The normal delivery path, by contrast, invalidates
    // a write that could be stale, and keeps that behaviour.
    const stored = await this.persist(entry, inflight, unverified.messages + 1, { keepMarker: true });
    if (stored !== undefined) {
      // The recovery could not be recorded, so this session is still unproven: the
      // turn must not run on it, and this process keeps reading it as unsettled
      // instead of continuing on a count storage never took. The marker is kept:
      // it is the very evidence the next request will be reconciled against.
      entry.seen = undefined;
      entry.unverified = unverified;
      entry.messages = unverified.messages;
      throw new Refused(
        `vibe: this request was not sent: the saved Vibe session was recovered but that recovery could not be ` +
          `recorded (${stored.message.replace(/^vibe: /, "")}), so what the session holds is still unproven. ` +
          "Send the message again once storage is available.",
      );
    }
  }

  /** Records the messages this turn is about to send, before it sends them (§3.1). */
  private async mark(entry: Entry, delivering: Seen): Promise<void> {
    if (entry.vibeSessionId === undefined) return;
    const key = STORAGE_SESSION + entry.sessionID;
    const row: Record<string, unknown> = {
      vibeSessionId: entry.vibeSessionId,
      ...(entry.seen === undefined ? {} : { seen: entry.seen }),
      ...(entry.messages === undefined ? {} : { messages: entry.messages }),
      inflight: { ...delivering, ...(entry.messages === undefined ? {} : { messages: entry.messages }) },
    };
    try {
      await this.options.store.set(key, row);
    } catch (error) {
      throw new Refused(
        `vibe: the request could not be recorded before it was sent (${sanitize(error, 200)}), so nothing was sent ` +
          "to Vibe. Send the message again once storage is available.",
      );
    }
  }

  /** Takes back a marker written for a prompt that was never sent (§3.1). */
  private async unmark(entry: Entry): Promise<void> {
    if (entry.vibeSessionId === undefined) return;
    const key = STORAGE_SESSION + entry.sessionID;
    try {
      await this.options.store.set(key, {
        vibeSessionId: entry.vibeSessionId,
        ...(entry.seen === undefined ? {} : { seen: entry.seen }),
        ...(entry.messages === undefined ? {} : { messages: entry.messages }),
      });
    } catch {
      // The marker stays, and the session stays refused.
    }
  }

  /**
   * Stores the delivered count and hash (§3.1). The in-memory value moves even when
   * the write fails. By default a failed write invalidates the stored row, because
   * a partial write could be stale; `keepMarker` keeps it, for the one caller whose
   * rollback restores the row in memory and whose row is the recovery marker itself,
   * the only evidence a later restart has.
   */
  private async persist(
    entry: Entry,
    seen: Seen,
    messages?: number,
    options: { readonly keepMarker?: boolean } = {},
  ): Promise<Error | undefined> {
    if (entry.vibeSessionId === undefined) return undefined;
    entry.seen = seen;
    entry.unverified = undefined;
    if (messages !== undefined) entry.messages = messages;
    const key = STORAGE_SESSION + entry.sessionID;
    try {
      await this.options.store.set(key, {
        vibeSessionId: entry.vibeSessionId,
        seen,
        ...(messages === undefined ? {} : { messages }),
      });
      return undefined;
    } catch (error) {
      if (options.keepMarker === true) {
        // The row stays: it is the recovery evidence, and the caller rolls the
        // in-memory state back to it. Invalidating it here would lose the marker
        // on a restart and re-seed the user's conversation.
        return new Error(
          `vibe: the session recovery could not be stored (${sanitize(error, 300)}), so the next request ` +
            "reconciles the saved session again",
          { cause: error },
        );
      }
      try {
        await this.options.store.remove(key);
      } catch (removal) {
        entry.stale = CANNOT_RESUME;
        return new Error(
          `vibe: the session mapping could not be stored (${sanitize(error, 200)}) or invalidated ` +
            `(${sanitize(removal, 200)}), so automatic resume is unsafe: start a fresh OpenCode session to continue`,
          { cause: error },
        );
      }
      return new Error(
        `vibe: the session mapping was not stored (${sanitize(error, 300)}), so the next plugin restart starts a ` +
          "fresh Vibe session instead of resuming this one",
        { cause: error },
      );
    }
  }

  private async start(entry: Entry, live: Live, input: RunInput, plan: Plan): Promise<void> {
    const compacting = input.kind === "compaction";
    const effectiveInput = live.compaction?.recovering === true ? { ...input, mode: "ask" as const } : input;
    const onAbort = () => {
      void this.fence(live, "aborted");
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    let failure: unknown;
    let response: AcpPromptResult | undefined;
    try {
      if (plan.restart) await this.restart(entry);
      if (live.fenced.value) throw cancelled();
      const client = await this.connection(entry, live);
      if (compacting && !live.compaction!.recovering && !returnsCompactionSummary(entry.version)) {
        throw new Refused(
          `vibe: Vibe ${entry.version ?? "(unknown version)"} does not return its compaction summary, so nothing was ` +
            "compacted. Update it with `uv tool upgrade mistral-vibe` (3.2.2 or newer), then restart OpenCode.",
        );
      }
      const opened = await this.open(client, entry, live);
      if (entry.unverified !== undefined) await this.confirm(entry, plan.all);
      const options = await this.control(client, entry, live, effectiveInput);
      await this.allowance(client, entry, live, effectiveInput.model, options);
      if (live.fenced.value) return;
      this.attested(entry, options, effectiveInput);
      if (plan.restart) live.emit({ type: "text", text: NOTICE });
      const delivered = entry.seen?.count ?? 0;
      const text = compacting
        ? live.compaction!.recovering
          ? compactionFallback(plan.seed, live.compaction!.instructions)
          : compactionCommand(live.compaction!.instructions)
        : plan.seedSession
          ? plan.seed
          : followUp(plan.all.slice(delivered));
      // A prompt may carry images only when the runtime AND the selected model both
      // take them (ARCHITECTURE §3.2): the runtime's `promptCapabilities.image` says
      // nothing about whether *this* model does, so the model's catalogue entry is
      // the per-model answer. A `vision: false` entry is a drop, not a refusal: the
      // text render already names the attachment as a placeholder, so nothing is
      // lost from the conversation, and the ACP prompt never disagrees with the
      // model OpenCode registered as text-only.
      const modelTakesImages = this.modelVision(effectiveInput.model) !== false;
      const images = compacting || !entry.image || !modelTakesImages
        ? []
        : plan.images.slice(delivered).flat().slice(0, MAX_IMAGES_PER_PROMPT);
      if (text.length === 0) {
        throw new Refused(
          "vibe: this request adds no user message to the conversation, so nothing was sent to Vibe. If the " +
            "previous turn ended with an unknown outcome, send the message again rather than retrying it.",
        );
      }
      if (!compacting) {
        const delivering = seenOf(plan.keys);
        live.seen = delivering;
        live.messages = entry.messages === undefined ? undefined : entry.messages + 1;
        live.marker = {
          inflight: { ...delivering, ...(entry.messages === undefined ? {} : { messages: entry.messages }) },
          ...(entry.seen === undefined ? {} : { prior: entry.seen }),
          ...(entry.messages === undefined ? {} : { messages: entry.messages }),
        };
        await this.mark(entry, delivering);
        try {
          if (live.fenced.value) throw cancelled();
          this.attested(entry, options, effectiveInput);
        } catch (error) {
          await this.unmark(entry);
          throw error;
        }
      }
      if (compacting) live.compaction!.attempted = true;
      live.prompting = true;
      const pending = this.dispatch(client, entry, opened.sessionId, content(text, images), live);
      live.delivered = true;
      // A steer that arrived while this turn was still preparing could not send its
      // cancel yet: there was no prompt to cancel. Now there is one.
      if (live.steered === true) this.cancelSteer(entry, live, opened.sessionId);
      live.pending = pending;
      const settle = pending.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const raced = await Promise.race([
        settle,
        live.abandoned.then(() => ({ ok: false as const, error: cancelled() })),
      ]);
      if (raced.ok) {
        response = raced.value;
        live.accepted = true;
        if (compacting) {
          const state = live.compaction!;
          if (state.error !== undefined) {
            throw new Refused(`vibe: Vibe compaction failed (${state.error})`);
          }
          if (response.stopReason !== "end_turn") {
            throw new Refused(`vibe: Vibe compaction ended with stop reason ${response.stopReason}`);
          }
          if (state.summary === undefined || state.summary.trim().length === 0) {
            throw new Refused("vibe: Vibe compaction completed without returning a summary");
          }
        }
      } else throw raced.error;
    } catch (error) {
      failure = error;
    } finally {
      live.prompting = false;
      input.signal.removeEventListener("abort", onAbort);
      await this.joinFibers(live);
      if (live.ack) await live.ack;
      const unmarked =
        !compacting && live.delivered && live.accepted !== true && !live.fenced.value && refusedBeforeAdmission(failure);
      if (unmarked) await this.unmark(entry);
      else if (!compacting && live.delivered && live.accepted !== true && live.marker !== undefined) {
        entry.unverified = live.marker;
      }
      const stored = !compacting && live.accepted === true
        ? await this.persist(entry, seenOf(plan.keys), live.messages)
        : undefined;
      const cumulative = countsFromResponse(response?.usage) ?? live.usage;
      const usage = lastCallUsage(cumulative, live.before, live.context, entry.baseline) ?? EMPTY_USAGE;
      entry.baseline = carryCounters(cumulative, entry.baseline);
      if (live.stop) await live.stop;
      if (compacting && live.compaction?.attempted === true) {
        // OpenCode and Vibe now hold different windows, whatever the command's
        // outcome. Drop the mapping before the summary finishes so the next primary
        // turn seeds from OpenCode's checkpoint (or its original history on failure).
        try {
          await this.restart(entry);
        } catch (error) {
          failure ??= error;
        }
      }
      if (live.fenced.value) this.stopped(live, "cancelled", usage);
      else if (failure !== undefined || stored !== undefined) this.stopped(live, "failed", usage);
      else if (response !== undefined) {
        if (compacting) {
          const { summary, headings } = live.compaction!;
          if (summary !== undefined) input.emit({ type: "text", text: conformSummary(summary, headings) });
        }
        this.finish(live, usage, response);
      }
      failure ??= stored;
    }
    this.note(compacting ? "compaction.ended" : "turn.ended", { sessionID: entry.sessionID, fenced: live.fenced.value });
    if (live.fenced.value) return;
    if (failure !== undefined) throw failure;
  }

  /**
   * Sends this turn's prompt, and recovers the one refusal that would otherwise wedge
   * the session for good (§3.1): a child killed mid-turn leaves Vibe's own turn
   * running, and every later prompt is refused with the stale-turn message. Nothing of
   * such a prompt was admitted, so cancelling the turn nobody is waiting for and
   * sending the identical prompt again is safe. The cancel is sent once; Vibe needs a
   * moment to wind the old turn down, so the prompt is re-sent while Vibe keeps
   * refusing it that way, within the cancel-settle budget.
   *
   * The prompt carries no deadline of its own. A provider turn is a whole agent run
   * (a build, a test suite), and the client's default request deadline would cut it
   * off client-side while Vibe went on working (and kept the session busy for the
   * next turn). What ends a turn is Vibe's answer, the user's stop (which fences it),
   * or the child's exit.
   */
  private async dispatch(
    client: AcpClient,
    entry: Entry,
    sessionId: string,
    prompt: ReadonlyArray<AcpPromptBlock>,
    live: Live,
  ): Promise<AcpPromptResult> {
    const sent = (entry.sentPrompts ??= []);
    sent.push(previewSource(prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n")));
    if (sent.length > SENT_PROMPTS_KEPT) sent.splice(0, sent.length - SENT_PROMPTS_KEPT);
    const send = () => client.promptBlocks(sessionId, [...prompt], { timeoutMs: 0 });
    try {
      return await send();
    } catch (error) {
      if (live.fenced.value || !turnStillRunning(error)) throw error;
      this.note("turn.orphaned", { sessionID: entry.sessionID });
      client.cancel(sessionId);
      const deadline = Date.now() + (this.options.cancelSettleMs ?? CANCEL_SETTLE_MS);
      let last: unknown = error;
      for (;;) {
        if (live.fenced.value) throw last;
        try {
          return await send();
        } catch (retry) {
          last = retry;
          if (live.fenced.value || !turnStillRunning(retry) || Date.now() >= deadline) throw retry;
        }
        await new Promise((resolve) => setTimeout(resolve, ORPHAN_RETRY_MS));
      }
    }
  }

  // -------------------------------------------------------------- connection

  /** Spawns the child on first use and keeps it for later turns (§3.1). */
  private async connection(entry: Entry, live: Live): Promise<AcpClient> {
    if (entry.closing) await entry.closing;
    await this.reap(entry);
    if (live.fenced.value) throw cancelled();
    const existing = entry.child;
    if (existing) return existing;
    const launcher = this.options.launcher;
    if (!launcher.binary) {
      throw new Refused(
        "vibe: no `vibe-acp` was found. Set the plugin option `binary` to its absolute path, or install the " +
          "official Vibe runtime so it is on PATH.",
      );
    }
    // Only a deleted session refuses here: a turn that was admitted before this
    // generation was disposed is allowed to finish its setup, so a reload landing on
    // `restore` or `session.get` does not kill the request it found in progress.
    if (this.closed.has(entry.sessionID)) throw new Refused("vibe: the session is closed");
    // Detached, so the child is its own process-group leader and the group kill
    // ends its whole tree, not just the root. On Windows it is not detached: the
    // Job Object (or the single process, where that is all we have) is the unit.
    const client = new AcpClient({
      command: launcher.binary,
      args: [...(launcher.args ?? [])],
      cwd: entry.cwd,
      env: launcher.env,
      ...(launcher.teardownMs === undefined ? {} : { teardownMs: launcher.teardownMs }),
      ...(launcher.holdChildExit === undefined ? {} : { holdChildExit: launcher.holdChildExit }),
      ...(launcher.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: launcher.requestTimeoutMs }),
      detached: true,
      onSessionUpdate: (sessionId, update) => this.update(entry, sessionId, update as unknown as Record<string, unknown>),
      onPermissionRequest: (request) => this.permission(entry, request),
      onExit: () => this.exited(entry, client),
    });
    entry.child = client;
    this.note("child.started", { sessionID: entry.sessionID });
    try {
      const init = await client.initialize(CLIENT_INFO, { timeoutMs: 60_000 });
      entry.image = supportsImageInput(init);
      entry.version = init.agentInfo?.version;
    } catch (error) {
      await this.retire(entry, "immediate");
      throw error;
    }
    return client;
  }

  /**
   * Opens the ACP session: `session/new` for a session this plugin has not seen,
   * `session/load` for one it has (ARCHITECTURE §3.1).
   */
  private async open(client: AcpClient, entry: Entry, live: Live): Promise<AcpSessionNewResult> {
    if (entry.options !== undefined && entry.vibeSessionId !== undefined && entry.unverified === undefined) {
      this.note("session.reused", { sessionID: entry.sessionID });
      return { sessionId: entry.vibeSessionId, configOptions: [...(entry.options ?? [])] };
    }
    const servers = await this.servers(entry);
    if (entry.vibeSessionId === undefined) {
      const created = await client.newSession(entry.cwd, {}, servers);
      entry.vibeSessionId = created.sessionId;
      if (live.compaction?.recovering === true) entry.fallbackSessionId = created.sessionId;
      entry.baseline = { input: 0, cached: 0, output: 0 };
      entry.messages = 0;
      entry.options = created.configOptions ?? [];
      this.note("session.created", { sessionID: entry.sessionID });
      return created;
    }
    const sessionId = entry.vibeSessionId;
    entry.loading = true;
    entry.replayed = [];
    entry.replayId = undefined;
    entry.pinned = undefined;
    try {
      const loaded = await client.loadSession(sessionId, entry.cwd, {}, servers);
      entry.options = loaded.configOptions ?? [];
      if (entry.messages === undefined) entry.messages = entry.replayed?.length;
      this.note("session.loaded", { sessionID: entry.sessionID });
      // A session is loaded only into a child that never ran a turn of it, so any
      // turn Vibe still runs for it is one a previous child left behind: killing a
      // child does not end its turn when Vibe hosts the session in a shared
      // `vibe-app-server` (the desktop app's), and Vibe 3.2.2 makes the next prompt
      // wait for that turn, silently, instead of refusing it (live: a 90 s tool call
      // held the next prompt for 94 s). A cancel here ends it; on an idle session
      // Vibe ignores it, and it cannot touch the prompt sent after it.
      client.cancel(sessionId);
      this.note("session.orphan_cancelled", { sessionID: entry.sessionID });
      return { ...loaded, sessionId };
    } catch (error) {
      if (live.fenced.value) throw cancelled();
      throw loadFailure(sessionId, error);
    } finally {
      entry.loading = false;
    }
  }

  /**
   * A lineage change: the stored mapping is dropped and the child that served it is
   * retired, so the seeded session starts on a child that has seen nothing (§3.4).
   */
  private async restart(entry: Entry): Promise<void> {
    this.note("session.restarted", { sessionID: entry.sessionID, reason: "lineage" });
    entry.vibeSessionId = undefined;
    entry.seen = undefined;
    entry.messages = undefined;
    try {
      await this.options.store.remove(STORAGE_SESSION + entry.sessionID);
    } catch (error) {
      throw new Error(
        `vibe: the dropped session mapping could not be removed (${sanitize(error, 300)}), so the next turn would ` +
          "reopen the old Vibe session",
        { cause: error },
      );
    }
    await this.retire(entry, "graceful");
  }

  // ------------------------------------------------------------------ controls

  /**
   * model, then thinking, then mode, each checked against the answer Vibe returns
   * and the whole snapshot verified afterwards (§3.2).
   */
  private async control(
    client: AcpClient,
    entry: Entry,
    live: Live,
    input: RunInput,
  ): Promise<ReadonlyArray<AcpConfigOption>> {
    try {
      let current = entry.options ?? [];
      const pinned = entry.pinned;
      current = await this.select(client, entry, live, current, "model", input.model, pinned?.model === input.model);
      if (input.thinking !== undefined) {
        current = await this.select(
          client,
          entry,
          live,
          current,
          "thinking",
          input.thinking,
          pinned?.model === input.model && pinned.thinking === input.thinking,
        );
      }
      current = await this.select(client, entry, live, current, "mode", parseMode(input.mode), true);
      this.verify(current, input);
      return current;
    } catch (error) {
      entry.options = undefined;
      await this.retire(entry, "immediate");
      throw error;
    }
  }

  /** The whole effective snapshot, checked against what the turn asked for (§3.2). */
  private attested(entry: Entry, options: ReadonlyArray<AcpConfigOption>, input: RunInput): void {
    const latest = entry.options ?? options;
    if (option(latest, "model")?.currentValue !== option(options, "model")?.currentValue) {
      entry.checkedModel = undefined;
    }
    try {
      this.verify(latest, input);
    } catch (error) {
      entry.options = undefined;
      entry.pinned = undefined;
      throw error;
    }
    if (entry.checkedModel === undefined) {
      throw new Refused(
        "vibe: Vibe switched the active model while the account was being checked, so nothing was sent. Send the " +
          "message again; the next turn re-applies the chosen model and re-checks the account.",
      );
    }
  }

  private verify(options: ReadonlyArray<AcpConfigOption>, input: RunInput): void {
    const wanted: Array<readonly [string, string]> = [
      ["model", input.model],
      ["mode", parseMode(input.mode)],
    ];
    if (input.thinking !== undefined) wanted.push(["thinking", input.thinking]);
    for (const [configId, value] of wanted) {
      const effective = option(options, configId)?.currentValue;
      if (effective === value) continue;
      throw new Refused(
        `vibe: Vibe's final settings report the effective ${configId} option as ` +
          `${typeof effective === "string" ? `"${effective}"` : "unknown"} instead of "${value}", so the request is ` +
          "refused rather than run on a setting the user did not choose.",
      );
    }
  }

  /**
   * Writes one option and requires the answer to confirm it. `settled` says a matching
   * value needs no write: true for the mode, which is the session's own, and for a
   * model or level this session already wrote.
   */
  private async select(
    client: AcpClient,
    entry: Entry,
    live: Live,
    options: ReadonlyArray<AcpConfigOption>,
    configId: string,
    value: string,
    settled: boolean,
  ): Promise<ReadonlyArray<AcpConfigOption>> {
    if (settled && option(options, configId)?.currentValue === value) return options;
    if (live.fenced.value) throw cancelled();
    let response: ReadonlyArray<AcpConfigOption> | null | undefined;
    try {
      response = await client.setConfigOption(entry.vibeSessionId ?? "", configId, value);
    } catch (error) {
      if (live.fenced.value) throw cancelled();
      throw new Refused(`vibe: Vibe rejected the ${configId} option "${value}", so the request is refused (${sanitize(error, 300)})`);
    }
    const next = response ?? undefined;
    const effective = next === undefined ? undefined : option(next, configId)?.currentValue;
    if (next === undefined || effective !== value) {
      throw new Refused(
        `vibe: Vibe reports the effective ${configId} option as ` +
          `${typeof effective === "string" ? `"${effective}"` : "unknown"} after selecting "${value}", so the request ` +
          "is refused rather than run on a setting the user did not choose.",
      );
    }
    entry.options = next;
    this.own(entry, configId, value, options, next);
    return next;
  }

  /** What a confirmed write leaves this session owning (§3.2). */
  private own(
    entry: Entry,
    configId: string,
    value: string,
    before: ReadonlyArray<AcpConfigOption>,
    after: ReadonlyArray<AcpConfigOption>,
  ): void {
    if (configId === "model") {
      entry.pinned = { model: value };
      return;
    }
    if (configId !== "thinking") return;
    const active = option(after, "model")?.currentValue;
    const previous = option(before, "model")?.currentValue;
    entry.pinned = typeof active === "string" && active === previous ? { model: active, thinking: value } : undefined;
  }

  /**
   * The gate: the two whoami extensions before the first prompt of each Vibe session
   * and after any effective model change. It runs after the model selection, so the
   * account answer describes the session's active model.
   */
  private async allowance(
    client: AcpClient,
    entry: Entry,
    live: Live,
    model: string,
    options: ReadonlyArray<AcpConfigOption>,
  ): Promise<void> {
    const effective = option(options, "model")?.currentValue;
    const key = typeof effective === "string" && effective.length > 0 ? effective : model;
    if (entry.checkedModel === key) return;
    const sessionId = entry.vibeSessionId ?? "";
    try {
      requireIdentity((await client.readIdentity(sessionId)) as IdentityAnswer);
      decideAllowance((await client.readAccount(sessionId)) as AccountAnswer);
    } catch (error) {
      if (live.fenced.value) throw cancelled();
      if (error instanceof Refused || error instanceof AllowanceRefused) throw error;
      throw new Refused(`vibe: the credential check failed, so the request is refused (${sanitize(error, 400)})`);
    }
    entry.checkedModel = key;
  }

  // -------------------------------------------------------------------- stream

  private update(entry: Entry, sessionId: string, update: Record<string, unknown>): void {
    if (entry.vibeSessionId !== undefined && sessionId !== entry.vibeSessionId) return;
    const live = entry.live;
    const kind = update.sessionUpdate;
    if (live?.delivered === true && typeof kind === "string" && ACCEPTANCE.has(kind)) live.accepted = true;
    this.acknowledge(entry, live);
    if (update.sessionUpdate === "usage_update") {
      const counts = countsFromUpdate(update);
      if (counts === undefined) return;
      if (live?.delivered === true) {
        if (live.prompting) {
          const next = carryCounters(counts, live.usage ?? entry.baseline) ?? counts;
          const seen = live.usage;
          if (seen === undefined) {
            live.before = entry.baseline;
            live.context = undefined;
          } else if (!sameCounts(seen, next)) {
            live.before = seen;
            live.context = undefined;
          }
          live.usage = next;
          const measured = contextFromUpdate(update);
          if (measured !== undefined) live.context = measured;
        }
        return;
      }
      entry.baseline = carryCounters(counts, entry.baseline);
      return;
    }
    if (entry.loading) {
      this.replay(entry, update as Record<string, unknown> & { sessionUpdate?: string });
      return;
    }
    if (update.sessionUpdate === "session_info_update") {
      // Vibe's own title for the session, on its own schedule (also after a turn). Its
      // preview of the prompt it was sent is not one: that is the plugin's wrapper.
      const title = update.title;
      if (typeof title !== "string") return;
      if (sessionId === entry.fallbackSessionId) return;
      const preview = isPreview(title, entry.sentPrompts ?? []);
      this.note("title.announced", { sessionID: entry.sessionID, preview });
      if (!preview) this.options.titles?.(entry.sessionID, title);
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      const options = update.configOptions;
      if (!Array.isArray(options)) return;
      const current = entry.options;
      if (current === undefined) return;
      const pushed = options as ReadonlyArray<AcpConfigOption>;
      if (sameOptions(pushed, current)) return;
      if (option(pushed, "model")?.currentValue !== option(current, "model")?.currentValue) {
        entry.checkedModel = undefined;
      }
      entry.pinned = undefined;
      entry.options = pushed;
      return;
    }
    if (!live || live.fenced.value) return;
    if (live.compaction?.recovering === true) {
      if (update.sessionUpdate === "agent_message_chunk") {
        const text = contentOf(update);
        if (text) {
          live.texted = true;
          live.compaction.summary = (live.compaction.summary ?? "") + text;
        }
      }
      // Tool output and reasoning are never a fallback summary or a host-visible event.
      return;
    }
    if (live.compaction !== undefined && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
      this.compactionUpdate(live.compaction, update);
      return;
    }
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        return;
      case "agent_message_chunk": {
        const text = contentOf(update);
        if (text) {
          live.texted = true;
          live.emit({ type: "text", text });
        }
        return;
      }
      case "agent_thought_chunk": {
        const text = contentOf(update);
        if (text) live.emit({ type: "reasoning", text });
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        this.track(live, update);
        return;
      }
      default:
        return;
    }
  }

  /** Captures the native compaction call instead of exposing it as an agent tool call. */
  private compactionUpdate(state: CompactionState, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (update.sessionUpdate === "tool_call") {
      if (state.callId === undefined && id !== undefined) state.callId = id;
      return;
    }
    if (update.sessionUpdate !== "tool_call_update" || id === undefined || id !== state.callId) return;
    if (update.status === "completed") {
      // resultText supplies a fallback for an empty tool result; a compaction
      // summary has no such fallback and must be present explicitly.
      if (outputText(update).length > 0) state.summary = resultText(update, false);
      return;
    }
    if (update.status === "failed") state.error = resultText(update, true);
  }

  /**
   * One call's whole life: the `tool-call` part the first time it is announced, the
   * `tool-result` part when it reaches a terminal state, each exactly once.
   */
  private track(live: Live, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (id === undefined) return;
    this.spawned(live, update);
    const tool = toolName(update);
    const rawInput = update.rawInput;
    let call = live.calls.get(id);
    if (!call) {
      if (tool === undefined || rawInput === undefined) return;
      // A bridged call is shown under the OpenCode tool's own name, so clients
      // treat it like that tool (OpenChamber draws its pages and cards by name).
      const display = tool.startsWith(TOOL_PREFIX) ? tool.slice(TOOL_PREFIX.length) : tool;
      call = { id, tool, display, rawInput, consumed: false, settled: false };
      live.calls.set(id, call);
      live.emit({ type: "tool-call", id, tool: display, input: rawInput });
    }
    const status = typeof update.status === "string" ? update.status : undefined;
    if (call.settled || (status !== "completed" && status !== "failed")) return;
    call.settled = true;
    const failure = status === "failed";
    live.emit({
      type: "tool-result",
      id,
      tool: call.display,
      text: resultText(update, failure, call.tool.startsWith(TOOL_PREFIX) ? call.tool : undefined),
      isError: failure,
    });
  }

  /** The finish of one turn: settle open calls as errors, then report per-turn usage. */
  private finish(live: Live, usage: LanguageModelV3Usage, response: AcpPromptResult): void {
    if (live.finished.value) return;
    live.finished.value = true;
    for (const call of live.calls.values()) {
      if (call.settled) continue;
      call.settled = true;
      live.emit({
        type: "tool-result",
        id: call.id,
        tool: call.display,
        text: "The call ended without a result before the turn finished.",
        isError: true,
      });
    }
    // A steered turn that Vibe cancelled before it said anything would otherwise be
    // an empty answer, which some clients show as a model failure. One line explains
    // why it stopped; it is OpenCode's text, never Vibe's, and is not replayed.
    if (live.steerSent === true && live.texted !== true && response.stopReason === "cancelled") {
      live.emit({ type: "text", text: STEERED_NOTICE });
    }
    live.emit({ type: "usage", usage });
    live.emit({ type: "finish", reason: finishReason(response.stopReason), raw: response.stopReason });
  }

  /** The finish of a turn that never answered a prompt. */
  private stopped(live: Live, reason: "cancelled" | "failed", usage: LanguageModelV3Usage): void {
    if (live.finished.value) return;
    live.finished.value = true;
    if (usage !== EMPTY_USAGE) live.emit({ type: "usage", usage });
    live.emit({ type: "finish", reason: reason === "cancelled" ? "stop" : "other", raw: reason });
  }

  // --------------------------------------------------------------- permissions

  /**
   * Whether a failed ask is the host cancelling the request with the generation that
   * asked, rather than a decision by the user or a rule.
   *
   * A generation the host replaced cannot carry an approval: the prompts it showed go
   * with it, and OpenCode refuses the assertion that was still pending through its
   * deny-all fallback (`permission.ts` recognises that answer as `cancelled`). Reading
   * it as a rejection would fence a whole run over a question nobody answered, and the
   * host would then report the call it had already announced as missing its result. A
   * real refusal — the user's, or a rule's — is left alone: its reason reaches the
   * model and the turn ends, exactly as it would have before the reload.
   */
  private abandoned(outcome: Outcome, tool: string, sessionID: string): boolean {
    if (!this.disposed || typeof outcome !== "object" || outcome.cancelled !== true) return false;
    this.note("permission.abandoned", { sessionID, tool, reason: outcome.reason });
    return true;
  }

  /**
   * One ask, relayed to OpenCode's own actions and asserted through the public Effect
   * entry, with the session's effective agent. Anything unmapped or mismatched is
   * answered cancelled; a granted request is `allow_once`. A denial (a `Tool.Error`:
   * a deny rule, or a rejection with feedback) is answered `reject_once`, fences the
   * turn, and surfaces its reason as text so the model reads why it was refused; a
   * plain rejection is answered `reject_once` and stops the step with no reason.
   */
  private async permission(entry: Entry, request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const live = entry.live;
    if (!live || live.closing.value || live.fenced.value) return { outcome: "cancelled" };
    // A fallback transcript is untrusted data; no tool approval reaches the host.
    if (live.compaction?.recovering === true) return { outcome: "cancelled" };
    const offered = this.options.bridge ? await this.options.bridge.tools().catch(() => undefined) : undefined;
    const mapping = map({
      request,
      acpSessionId: entry.vibeSessionId ?? "",
      calls: live.calls,
      location: entry.cwd,
      bridged: (tool) => bridgedCheck(offered, tool),
    });
    const id = request.toolCall?.toolCallId;
    const call = id === undefined ? undefined : live.calls.get(id);
    if (call) call.consumed = true;
    if (mapping.kind === "refuse") {
      this.note("permission.refused", { sessionID: entry.sessionID, reason: mapping.reason });
      return { outcome: "cancelled" };
    }
    const asserts: AssertRequest[] = mapping.checks.map((check) => ({
      sessionID: entry.sessionID,
      agent: live.agent,
      action: check.action,
      resources: [...check.resources],
      metadata: { provider: "vibe", tool: mapping.tool },
    }));
    const outcome = await decide(this.options.assert, asserts, live.fibers);
    if (outcome === "interrupted" || live.fenced.value) return { outcome: "cancelled" };
    if (this.abandoned(outcome, mapping.tool, entry.sessionID)) return { outcome: "cancelled" };
    if (typeof outcome === "object") {
      // A deny rule or a rejection with feedback: it must end the turn carrying
      // its reason, not be a blind `reject_once` the model never reads. Surface
      // the reason as text (like the restart notice) before the fence stops the
      // turn, and fence the same way a plain rejection does.
      const reason =
        outcome.reason.trim().length > 0
          ? outcome.reason
          : `the host's policy refused it for ${mapping.tool}`;
      live.emit({
        type: "text",
        text: `The user rejected Vibe's request to run "${mapping.tool}": ${sanitize(reason, 300)}. This action is denied; the turn is ending.`,
      });
      void this.fence(live, `denied ${mapping.tool}`);
    } else if (outcome === "rejected") {
      // A plain rejection ends the step, with no reason to surface.
      void this.fence(live, `rejected ${mapping.tool}`);
    }
    // The MCP request that follows a granted ask runs without asking again.
    if (outcome === "allowed" && call && bridgedCheck(offered, call.tool) !== undefined) call.approved = true;
    const key = typeof outcome === "object" ? "denied" : outcome;
    this.note("permission.answered", { sessionID: entry.sessionID, tool: mapping.tool, outcome: key });
    const answered = answer(request.options ?? [], outcome);
    return answered === "cancelled" ? { outcome: "cancelled" } : { outcome: "selected", optionId: answered.optionId };
  }

  // ---------------------------------------------------------------- subagents

  /**
   * A Vibe subagent that just started, seen in its `agents.spawn` call: its child
   * session is created once, recorded, and given its task — in that order, because
   * the task starts the child's turn, and that turn must find the record.
   */
  private spawned(live: Live, update: Record<string, unknown>): void {
    const children = this.options.children;
    if (!children) return;
    const meta = update._meta as { effect_kind?: unknown; child_session_id?: unknown; agent?: unknown; task?: unknown } | undefined;
    if (meta?.effect_kind !== "subagent" || !isChildId(meta.child_session_id)) return;
    const child = meta.child_session_id;
    if (this.mirrored.has(child)) return;
    this.mirrored.add(child);
    const entry = this.entries.get(live.sessionID);
    if (!entry) return;
    const input = (update.rawInput ?? {}) as { task?: unknown; agent?: unknown };
    const task = typeof meta.task === "string" ? meta.task : typeof input.task === "string" ? input.task : "";
    const agent = typeof meta.agent === "string" ? meta.agent : typeof input.agent === "string" ? input.agent : "subagent";
    const title = `${agent}: ${task.replace(/\s+/g, " ").trim()}`.slice(0, 100);
    void (async () => {
      const sessionID = await children.create({
        parentSessionID: live.sessionID,
        directory: entry.cwd,
        title,
        model: live.model,
        agent: live.agent,
      });
      await this.options.store.set(STORAGE_MIRROR + sessionID, { child, parent: live.sessionID });
      await children.prompt(sessionID, task || title);
      this.note("subagent.mirrored", { sessionID: live.sessionID, child: sessionID });
    })().catch((error: unknown) => {
      this.note("subagent.unmirrored", { sessionID: live.sessionID, reason: sanitize(error, 200) });
    });
  }

  /**
   * Whether every new user message is OpenCode's hand-back of a mirror child's
   * answer (`<background-result kind="subagent" sessionID="…">`) for a child this
   * session spawned. Anything else — a word from the user beside it — is sent.
   */
  private async onlyMirrorResults(sessionID: string, fresh: ReadonlyArray<string>): Promise<boolean> {
    if (!this.options.children || fresh.length === 0) return false;
    for (const text of fresh) {
      const match = /^<background-result kind="subagent" sessionID="(ses_[A-Za-z0-9_-]+)"[^>]*>[\s\S]*<\/background-result>$/.exec(text.trim());
      if (!match) return false;
      const row = (await this.options.store.get(STORAGE_MIRROR + match[1]).catch(() => undefined)) as
        | { parent?: unknown; child?: unknown }
        | undefined;
      if (!row || !isChildId(row.child) || row.parent !== sessionID) return false;
    }
    return true;
  }

  private async mirrorRow(sessionID: string): Promise<MirrorRow | undefined> {
    if (!this.options.children) return undefined;
    const row = (await this.options.store.get(STORAGE_MIRROR + sessionID).catch(() => undefined)) as
      | { child?: unknown; parent?: unknown; done?: unknown }
      | undefined;
    if (!row || !isChildId(row.child)) return undefined;
    return { child: row.child, parent: typeof row.parent === "string" ? row.parent : "", done: row.done === true };
  }

  /**
   * The turn of a mirror session: the subagent's store is read until it is done (or
   * stops moving, or the user stops the turn), and each new step is streamed as it
   * lands. No prompt is sent and no token is spent: the work is the subagent's.
   */
  private async mirrorTurn(input: RunInput, row: MirrorRow): Promise<void> {
    if (row.done) {
      throw new Refused(
        "vibe: this session shows the work of one of Vibe's subagents, which has finished. It cannot be continued; " +
          "continue in the session that started it.",
      );
    }
    const home = this.options.launcher.env.VIBE_HOME || join(homedir(), ".vibe");
    const poll = this.options.mirrorPollMs ?? MIRROR_POLL_MS;
    const idle = this.options.mirrorIdleMs ?? MIRROR_IDLE_MS;
    const sent = childProgress();
    let generation: string | undefined;
    let moved = Date.now();
    let ending: string | undefined;
    for (;;) {
      if (input.signal.aborted) break;
      const read = readChild(home, row.child);
      if (read.kind === "unreadable") {
        ending = `Vibe's record of this subagent could not be read (${read.reason}), so its steps are not shown here.`;
        break;
      }
      if (read.kind === "snapshot") {
        if (read.snapshot.generation !== generation) {
          generation = read.snapshot.generation;
          moved = Date.now();
        }
        for (const event of childEvents(read.snapshot, sent)) input.emit(event);
        if (read.snapshot.finished) break;
      }
      if (Date.now() - moved > idle) {
        ending = "Vibe's record of this subagent stopped changing before it finished; what it holds so far is shown.";
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, poll));
    }
    if (ending !== undefined) input.emit({ type: "text", text: `\n\n${ending}` });
    await this.options.store
      .set(STORAGE_MIRROR + input.sessionID, { child: row.child, parent: row.parent, done: !input.signal.aborted })
      .catch(() => {});
    input.emit({ type: "usage", usage: EMPTY_USAGE });
    input.emit({ type: "finish", reason: "stop", raw: input.signal.aborted ? "aborted" : "mirrored" });
  }

  // ------------------------------------------------------------------- bridge

  /** The MCP servers a Vibe session is opened with: this session's bridge route. */
  private async servers(entry: Entry): Promise<ReadonlyArray<McpServerSpec>> {
    const bridge = this.options.bridge;
    if (!bridge) return [];
    entry.route ??= bridge.open(this.handler(entry)).catch((error: unknown) => {
      // Without its route the session still runs, with Vibe's own tools only.
      this.note("bridge.unavailable", { sessionID: entry.sessionID, reason: sanitize(error, 200) });
      entry.route = undefined;
      return undefined;
    });
    const route = await entry.route;
    return route ? [route.spec] : [];
  }

  private async unroute(entry: Entry): Promise<void> {
    const route = await entry.route?.catch(() => undefined);
    entry.route = undefined;
    if (route) this.options.bridge?.close(route.token);
  }

  /** What Vibe reaches through this session's route. */
  private handler(entry: Entry): McpHandler {
    return {
      list: async () => {
        const offered = await this.options.bridge?.tools();
        return offered ? [...offered.values()].map((tool) => tool.listing) : [];
      },
      call: (name, args, signal) => this.bridged(entry, name, args, signal),
    };
  }

  /**
   * One MCP call from Vibe: matched to the call Vibe announced for it, asserted
   * unless its ask was already granted, then run as one of the turn's fibers with
   * Vibe's call id and the assistant message the host recorded that call under —
   * which is how OpenChamber ties a page or a card to the part it shows.
   */
  private async bridged(
    entry: Entry,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpResult> {
    const bridge = this.options.bridge;
    const live = entry.live;
    if (!bridge || !live || live.fenced.value || live.closing.value) {
      return { text: "No OpenCode turn is running for this call.", isError: true };
    }
    if (live.compaction?.recovering === true) {
      return { text: "OpenCode tools are unavailable during transcript recovery.", isError: true };
    }
    const offered = (await bridge.tools()).get(name);
    if (!offered) return { text: `OpenCode offers no tool named ${name}.`, isError: true };
    const call = await claim(live, TOOL_PREFIX + name, args, signal);
    if (!call) {
      return { text: `The call to ${name} was not announced in this turn, so it was not run.`, isError: true };
    }
    const messageID = await bridge.messageOf(entry.sessionID, call.id, MESSAGE_WAIT_MS);
    if (messageID === undefined) {
      return { text: `OpenCode did not record the call to ${name}, so it was not run.`, isError: true };
    }
    if (live.fenced.value || signal.aborted) return { text: "The call was cancelled.", isError: true };
    if (call.approved !== true) {
      // No ask came (an approval mode that runs tools without asking): the host's
      // permission is still checked, once, here.
      const request: AssertRequest = {
        sessionID: entry.sessionID,
        agent: live.agent,
        action: offered.action,
        resources: [name],
        metadata: { provider: "vibe", tool: name },
      };
      const outcome = await decide(this.options.assert, [request], live.fibers);
      if (this.abandoned(outcome, name, entry.sessionID)) {
        return { text: "The call was cancelled.", isError: true };
      }
      if (outcome === "interrupted") return { text: "The call was cancelled.", isError: true };
      if (outcome !== "allowed") {
        if (typeof outcome === "object") {
          const reason = outcome.reason.trim().length > 0 ? outcome.reason : `the host's policy refused it for ${name}`;
          live.emit({
            type: "text",
            text: `The user rejected Vibe's request to run "${name}": ${sanitize(reason, 300)}. This action is denied; the turn is ending.`,
          });
          void this.fence(live, `denied ${name}`);
        } else if (outcome === "rejected") {
          void this.fence(live, `rejected ${name}`);
        }
        this.note("bridge.refused", { sessionID: entry.sessionID, tool: name, outcome: typeof outcome === "object" ? "denied" : outcome });
        return { text: `OpenCode did not allow ${name}.`, isError: true };
      }
    }
    if (live.fenced.value || live.closing.value || signal.aborted) return { text: "The call was cancelled.", isError: true };
    const fiber = Effect.runFork(
      runTool(offered, args, {
        sessionID: entry.sessionID,
        agent: live.agent,
        messageID,
        id: call.id,
        progress: () => Effect.void,
      }),
    );
    const owned = fiber as unknown as Fiber.Fiber<void, unknown>;
    live.fibers.add(owned);
    const onAbort = () => {
      void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const exit = await Effect.runPromise(Fiber.await(fiber));
      this.note("bridge.called", { sessionID: entry.sessionID, tool: name, ok: exit._tag === "Success" && !exit.value.isError });
      return exit._tag === "Success" ? exit.value : { text: "The call was cancelled.", isError: true };
    } finally {
      signal.removeEventListener("abort", onAbort);
      live.fibers.delete(owned);
    }
  }

  // ------------------------------------------------------------------ fencing

  /** Interrupts and *joins* every outstanding assertion fiber of this turn. */
  private joinFibers(live: Live): Promise<void> {
    live.closing.value = true;
    live.join ??= (async () => {
      const fibers = [...live.fibers];
      live.fibers.clear();
      await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined)));
    })();
    return live.join;
  }

  /**
   * Stops admission, joins the turn's assertion fibers, sends `session/cancel` and
   * waits for the prompt to settle within a bounded time. The child is kept only when
   * the prompt settled and the tree holds nothing but `vibe-acp`; otherwise the tree
   * is retired and the next turn joins that retirement before it respawns (§3.5).
   */
  private fence(live: Live, reason: string): Promise<void> {
    live.stop ??= this.stopping(live, reason);
    return live.stop;
  }

  private async stopping(live: Live, reason: string): Promise<void> {
    live.fenced.value = true;
    this.note("turn.fenced", { sessionID: live.sessionID, reason });
    await this.joinFibers(live);
    const entry = this.entryOf(live);
    const client = entry?.child;
    if (!entry || !client) return;
    if (entry.vibeSessionId !== undefined) await client.cancel(entry.vibeSessionId);
    // A fence during setup has no prompt to settle: the child is retired rather
    // than waited on, so the session queue cannot stick on a handshake.
    const settled =
      live.pending === undefined ? false : await settles(live.pending, this.options.cancelSettleMs ?? CANCEL_SETTLE_MS);
    // Unlike the reference's Job Object, we cannot enumerate the child's tree on
    // POSIX, so we cannot prove a settled prompt left nothing running beside
    // vibe-acp: a fence therefore always retires the tree, and the next turn
    // respawns and `session/load`s it (§3.5). A settled prompt is noted, because
    // it is the health signal that the agent answered our own cancel.
    this.note("turn.settled", { sessionID: live.sessionID, settled });
    this.note("session.retired", {
      sessionID: entry.sessionID,
      reason: live.pending === undefined ? "setup" : settled ? "no tree proof" : "unsettled",
    });
    await this.retire(entry, "immediate");
    live.abandon();
  }

  /** The entry a live turn belongs to, if the registry still holds it. */
  private entryOf(live: Live): Entry | undefined {
    const entry = this.entries.get(live.sessionID);
    return entry?.live === live ? entry : undefined;
  }

  // --------------------------------------------------------------- retirement

  /** A child that exited on its own is retired like any other: its tree is ended. */
  private exited(entry: Entry, client: AcpClient): void {
    if (entry.child !== client) return;
    this.note("child.exited", { sessionID: entry.sessionID });
    void this.retire(entry, "immediate");
  }

  /**
   * Terminates one child's tree and forgets it, keeping the Vibe session id so the
   * next turn `session/load`s it. Single-flight.
   */
  private retire(entry: Entry, mode: Mode): Promise<void> {
    const client = entry.child;
    if (!client) return entry.closing ?? Promise.resolve();
    entry.child = undefined;
    entry.options = undefined;
    entry.pinned = undefined;
    entry.checkedModel = undefined;
    entry.baseline = undefined;
    const closing = this.closing(entry, client, mode);
    entry.closing = closing;
    void closing.finally(() => {
      if (entry.closing === closing) entry.closing = undefined;
    });
    return closing;
  }

  private async closing(entry: Entry, client: AcpClient, mode: Mode): Promise<void> {
    let note: string;
    try {
      if (mode === "immediate") client.terminate();
      const teardown = await client.close();
      if (teardown.confirmed) {
        entry.unconfirmed = undefined;
        return;
      }
      note = teardown.note ?? "the teardown reported no confirmation";
    } catch {
      note = "the close call threw";
    }
    entry.unconfirmed = { client, note };
    this.note("teardown.unconfirmed", { sessionID: entry.sessionID, note });
  }

  /** Retries a retirement that could not be confirmed before anything new starts. */
  private async reap(entry: Entry): Promise<void> {
    const pending = entry.unconfirmed;
    if (!pending) return;
    const teardown = await pending.client.close().catch(() => undefined);
    if (teardown?.confirmed === true) {
      entry.unconfirmed = undefined;
      this.note("teardown.confirmed", { sessionID: entry.sessionID });
      return;
    }
    throw new Refused(
      `vibe: the previous Vibe child for this OpenCode session could not be confirmed gone (${pending.note}), so no ` +
        "replacement is started beside it. Close whatever it left running and retry; the next attempt retries the " +
        "teardown.",
    );
  }
}

/** How a retirement ends the child: after the stdin grace, or now. */
type Mode = "graceful" | "immediate";

function option(options: ReadonlyArray<AcpConfigOption>, id: string): AcpConfigOption | undefined {
  return options.find((candidate) => candidate.id === id);
}

/** Whether two snapshots hold the same settings, by id and effective value. */
function sameOptions(left: ReadonlyArray<AcpConfigOption>, right: ReadonlyArray<AcpConfigOption>): boolean {
  if (left.length !== right.length) return false;
  return left.every((value) => right.some((other) => other.id === value.id && other.currentValue === value.currentValue));
}

function contentOf(update: Record<string, unknown>): string | undefined {
  const content = update.content as { type?: string; text?: string } | undefined;
  return content?.type === "text" && content.text ? content.text : undefined;
}

/** Vibe announces the tool name in `_meta.tool_name`. */
/** One mirror session's record: the subagent it shows, the session that spawned it. */
interface MirrorRow {
  readonly child: string;
  readonly parent: string;
  readonly done: boolean;
}

/** How often a mirror reads its subagent's store. */
const MIRROR_POLL_MS = 1_000;
/** How long a mirror waits on a store that does not move before it shows what it has. */
const MIRROR_IDLE_MS = 30 * 60 * 1000;

/** How long a bridged call waits for the host to record Vibe's announcement. */
const MESSAGE_WAIT_MS = 5_000;
/** How long an MCP request waits for Vibe's own announcement of the call. */
const CLAIM_WAIT_MS = 3_000;

/** The check for a bridged tool's call, by Vibe's name for it. */
function bridgedCheck(offered: ReadonlyMap<string, Offered> | undefined, tool: string): Check | undefined {
  if (!offered || !tool.startsWith(TOOL_PREFIX)) return undefined;
  const id = tool.slice(TOOL_PREFIX.length);
  const found = offered.get(id);
  return found ? { action: found.action, resources: [id] } : undefined;
}

/**
 * The announced call an MCP request belongs to. Vibe announces a call (with its
 * arguments) before it sends the request, but the MCP request carries no call id,
 * so the call is the oldest unclaimed one of that tool with exactly these arguments.
 */
async function claim(
  live: Live,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Call | undefined> {
  const deadline = Date.now() + CLAIM_WAIT_MS;
  for (;;) {
    for (const call of live.calls.values()) {
      if (call.tool !== tool || call.claimed === true || call.settled) continue;
      if (!sameJson(call.rawInput, args)) continue;
      call.claimed = true;
      return call;
    }
    if (Date.now() >= deadline || signal.aborted || live.fenced.value) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Structural equality of two JSON values, key order ignored. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as unknown[];
    return left.length === other.length && left.every((value, index) => sameJson(value, other[index]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson(a[key], b[key]));
}

function toolName(update: Record<string, unknown>): string | undefined {
  const meta = update._meta as { tool_name?: unknown } | undefined;
  return typeof meta?.tool_name === "string" && meta.tool_name.length > 0 ? meta.tool_name : undefined;
}

/** The text an update carries, without the fallback a terminal tool result needs. */
function outputText(update: Record<string, unknown>, tool?: string): string {
  const parts = (Array.isArray(update.content) ? update.content : [])
    .map((block) => (block as { content?: { text?: unknown } }).content?.text)
    // Vibe appends an MCP tool's own name as a last content block; it is not output.
    .filter((text): text is string => typeof text === "string" && (tool === undefined || text !== tool));
  if (typeof update.rawOutput === "string") parts.push(update.rawOutput);
  if (parts.length === 0) {
    const output = (update.rawOutput as { output?: unknown } | undefined)?.output;
    if (typeof output === "string") parts.push(output);
  }
  return parts.join("\n").trim();
}

/** The text a terminal update carries: its ACP content blocks, then `rawOutput`. */
function resultText(update: Record<string, unknown>, failure: boolean, tool?: string): string {
  const text = outputText(update, tool);
  if (text.length === 0) return failure ? "The call failed." : "The call completed.";
  return text.length > 100_000 ? `${text.slice(0, 100_000)}…` : text;
}

/** A `session/load` failure, named as what the user has to do about it (§3.1). */
function loadFailure(sessionId: string, error: unknown): Refused {
  const text = sanitize(error, 400);
  if (/busy|lease|in use|locked/i.test(text)) {
    return new Refused(
      `vibe: the Vibe session ${sessionId} is owned by another live process (${text}). Close the other Vibe client ` +
        "using this account and session, then retry; a session has one owner at a time.",
    );
  }
  return new Refused(
    `vibe: the saved Vibe session ${sessionId} could not be reopened (${text}). Its log may have been removed or its ` +
      "Vibe home changed. Start a new OpenCode session to begin a fresh Vibe session.",
  );
}

/**
 * The codes that mean no handler ran at all (§3.1): JSON-RPC rejects the request before
 * the method is dispatched. Every other code stays uncertain.
 */
const PRE_ADMISSION = new Set([-32600, -32601, -32602]);

/** Whether Vibe refused the request before anything could run (§3.1). */
function refusedBeforeAdmission(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | undefined)?.code;
  return typeof code === "number" && PRE_ADMISSION.has(code);
}

/**
 * Vibe 3.2.2's own code for a prompt refused because one is still running in the
 * session (`TurnAlreadyRunningError`, "A prompt is already running in this session").
 */
const TURN_ALREADY_RUNNING = -31010;

/**
 * Whether Vibe refused the prompt because it still believes a turn is running — the
 * turn a crashed child cut off (§3.1). Up to 3.2.1 the refusal is an internal error
 * whose message says "A turn is already running"; 3.2.2 raises it with its own code
 * and new wording. Either way Vibe raised before the turn started, so nothing of the
 * prompt was admitted.
 */
function turnStillRunning(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { readonly code?: unknown; readonly message?: unknown };
  if (code === TURN_ALREADY_RUNNING) return true;
  return typeof message === "string" && /a turn is already running/i.test(message);
}

/** Whether a path is an existing directory; the session cwd must be one. */
function isDirectory(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `promise` settles within `ms`, so a cancel can be bounded. */
function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}
