import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";

import { AcpAbortError, AcpError, AcpTimeoutError, type AcpClient } from "./acp-client.ts";
import {
  AGENT_METHODS,
  ALLOW_ONCE_OUTSIDE,
  PermissionDeniedError,
  readUsageMeta,
  supportsSessionClose,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  type AcpUsage,
  VibeAcpError,
} from "./protocol.ts";

export { VibeAcpError };
import { decideAllowance, requireIdentity, AllowanceRefused, type AccountAnswer, type IdentityAnswer } from "./provider/gate.ts";
import type { VibeAgentPool, VibeMode, VibePermission } from "./pool.ts";
import { condenseUpstreamError } from "./provider/redact.ts";

/** How this client answers Vibe's tool-permission requests. */
export const VIBE_PERMISSIONS: readonly VibePermission[] = ["deny", "ask", "approve"];

export const VIBE_MODES: readonly VibeMode[] = ["ask", "accept-edits", "smart-approve", "auto-approve"];

const DEFAULT_TIMEOUT_SECONDS = 900;
const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 3_600;
const TEXT_LIMIT = 60_000;
const THINKING_LIMIT = 12_000;
/** Coalesce progress reports: stage changes go through, steady state at ~1/s. */
const PROGRESS_INTERVAL_MS = 1_000;
/** "No update for N" deadline for the prompt itself. Long compiles and reads
 *  are quiet; 120s of total silence is a hang, not a slow model. */
const SILENCE_MS = 120_000;
/** Control-request budget (session/new, set_config_option). */
const CONTROL_TIMEOUT_MS = 30_000;
/**
 * How long the run waits for the user to answer a permission prompt. The
 * host's assert promise can never settle (closed tab, walked away); while it
 * is pending the agent waits for our answer and the session's hang detector
 * is paused. The deadline cancels just that request — Vibe decides what to do
 * next — and a run abort ends the wait immediately.
 */
const PERMISSION_ASK_DEADLINE_MS = 15 * 60 * 1000;
/**
 * The distinct-title list is bounded: a 3600 s auto-approve turn with many
 * distinct commands must not grow an unbounded array that gets copied into
 * every progress report and echoed into the model-facing result. The true
 * count is kept separately; the list keeps the most recent titles.
 */
const TOOL_CALLS_LIMIT = 200;
/**
 * The permission RESOURCE is bounded higher than the display title: the display
 * is 240 chars (a UI bound), but the resource is the matching key, and two
 * distinct long actions that share a 237-char prefix would otherwise be merged
 * into one resource — so one "always" would pre-approve both. The resource is
 * the trimmed title (whitespace at either end is never part of an action name,
 * and a title that differs only in surrounding whitespace is the same action,
 * so it must map to the same resource), and titles longer than this cap get a
 * random marker appended to the truncated prefix: two distinct over-long titles
 * that share the whole 3997-char prefix must still keep distinct resources
 * (the marker, like every other collision, would otherwise let one "always"
 * pre-approve the other). A 4000 cap is far beyond any realistic Vibe tool
 * title, yet still bounds an agent-controlled string; the marker bounds the
 * rest.
 */
const RESOURCE_TITLE_LIMIT = 4_000;
/**
 * The per-id tool-title map is bounded too: it is looked up only for in-flight
 * permission asks (recent ids), so evicting the oldest keeps it small on a
 * long auto-approve turn with many distinct tools.
 */
const TOOL_TITLES_LIMIT = 1_000;

// Which grants last for this session only. Vibe sends `allow_always` (one
// requirement pattern), `allow_session_exact`, and
// `allow_session_directory_recursive`; the permanent variants
// (`allow_always_permanent`, `allow_permanent_*`) rewrite the user's Vibe
// config and are never selected from an editor dialog. Narrowest first: a
// grant on one path must not silently widen to its directory.
const SESSION_GRANT_IDS = [
  "allow_session_exact",
  "allow_session_directory_recursive",
  "allow_always",
] as const;

/** What the agent is doing right now, for anything that wants to show it. */
export type VibeStage = "starting" | "thinking" | "replying" | "tools" | "done";

export interface VibeProgress {
  stage: VibeStage;
  /** Human-readable status line for the progress channel. */
  status: string;
  text: string;
  toolCalls: string[];
  usage?: AcpUsage;
  /**
   * The model's reasoning so far (bounded tail). Vibe streams it as
   * `agent_thought_chunk`; dropped, a long think has nothing to show and
   * reads as a hang.
   */
  thinking?: string;
  /** Number of reasoning chunks received (survives `thinking` truncation). */
  thoughts: number;
  /** Milliseconds since the agent last sent any update. */
  silentMs: number;
}

export interface VibeRunResult {
  sessionId?: string;
  stopReason: string;
  cancelled: boolean;
  text: string;
  truncated: boolean;
  toolCount: number;
  toolCalls: string[];
  /** Best-effort list of file paths the turn edited or wrote (from edit-kind tool calls). */
  filesTouched: string[];
  mode?: string;
  agent?: { name?: string; version?: string };
  usage?: AcpUsage;
  durationMs: number;
  cwd: string;
}

export interface PermissionAsk {
  /**
   * The action being approved (Vibe's tool title or its option labels),
   * truncated for display. The bridge uses it in the prompt message.
   */
  title: string;
  /**
   * The full action name, bounded at RESOURCE_TITLE_LIMIT, used as the
   * permission RESOURCE. Kept separate from the display title because the
   * resource is the matching key: two distinct long actions that share a
   * 240-char display prefix must NOT be merged into one resource, or a single
   * "always" would pre-approve both. Falls back to `title` if unset.
   */
  resourceTitle?: string;
  /** What the action is, and exactly what the approval covers. */
  message: string;
}

export interface VibeRunOptions {
  pool: VibeAgentPool;
  /** Working directory the Vibe session operates in. */
  cwd: string;
  /** Self-contained task. Vibe cannot see the calling conversation. */
  prompt: string;
  /** Vibe approval policy. Defaults to whatever Vibe's config says (no mutation). */
  mode?: VibeMode;
  /** How ACP permission requests are answered. Default: ask. */
  permission?: VibePermission;
  /**
   * Run the fail-closed allowance gate (identity + account read) before the
   * prompt. Default: on, unless `VIBE_ALLOWANCE_GATE` is set to `0` (the
   * escape hatch for tests, automations, or an agent build without the
   * whoami extension). See src/provider/gate.ts for what it checks.
   */
  gate?: boolean;
  /** Turn budget in seconds. */
  timeoutSeconds?: number;
  /** "No update for N" deadline for the prompt. 120s by default; tests lower it. */
  silenceMs?: number;
  signal?: AbortSignal;
  /** Permission prompt. Required when `permission` is "ask". */
  ask?: (ask: PermissionAsk) => Promise<boolean>;
  onProgress?: (progress: VibeProgress) => void;
}

/**
 * Run one self-contained task through Vibe's own agent loop over ACP.
 *
 * The model calls belong to Vibe, not to the calling OpenCode session: token
 * counts come back in the result for reporting, deliberately not as the
 * session's own usage, so OpenCode never claims tokens it did not buy.
 */
export async function runVibeTask(options: VibeRunOptions): Promise<VibeRunResult> {
  assertDirectory(options.cwd);
  const startedAt = Date.now();
  const permission = options.permission ?? "ask";
  const timeoutMs = clampTimeoutSeconds(options.timeoutSeconds) * 1_000;

  let text = "";
  let textTruncated = false;
  let thinking = "";
  let thoughts = 0;
  let stage: VibeStage = "starting";
  let usage: AcpUsage | undefined;
  const toolCallsSeen = new Set<string>();
  const toolCalls: string[] = [];
  let toolCallCount = 0;
  const filesTouched = new Set<string>();
  const toolTitles = new Map<string, { title: string; kind?: string }>();
  let lastProgressAt = 0;
  let lastStageEmit: VibeStage | undefined;
  let lastUpdateAt = Date.now();

  let client: AcpClient | undefined;
  let sessionId: string | undefined;
  let modeApplied: string | undefined;
  let agent: VibeRunResult["agent"];
  let closeSupported = false;
  let authMethodCount = 0;
  let release: (() => void) | undefined;
  /** Set when the user rejects a permission with a reason; ends the turn. */
  let permissionRejection: string | undefined;

  // The run's own abort, driven by the caller's signal or by a permission
  // rejection with feedback. It reaches the agent as session/cancel, so the
  // turn stops on the Vibe side and stops spending tokens.
  const abortController = new AbortController();
  const onExternalAbort = () => abortController.abort();
  if (options.signal) {
    if (options.signal.aborted) abortController.abort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const onUpdate = (update: AcpSessionUpdate): void => {
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const chunk = sanitize(update.content?.text ?? "");
      if (!chunk) return;
      stage = "replying";
      lastUpdateAt = Date.now();
      if (text.length < TEXT_LIMIT) {
        text += chunk;
        if (text.length > TEXT_LIMIT) {
          text = text.slice(0, TEXT_LIMIT);
          textTruncated = true;
        }
      } else {
        textTruncated = true;
      }
      return;
    }
    if (kind === "agent_thought_chunk") {
      const chunk = sanitize(update.content?.text ?? "");
      if (!chunk) return;
      stage = "thinking";
      lastUpdateAt = Date.now();
      thoughts += 1;
      if (thinking.length < THINKING_LIMIT) {
        thinking += chunk;
        if (thinking.length > THINKING_LIMIT) {
          thinking = thinking.slice(thinking.length - THINKING_LIMIT);
        }
      }
      // Reasoning is often the only thing arriving for seconds at a time early
      // in a turn, so it has to count as progress on its own.
      emitProgress(true);
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const title = sanitize(update.title ?? "").trim();
      if (title && update.toolCallId) {
        const known = toolTitles.get(update.toolCallId);
        toolTitles.set(update.toolCallId, {
          title: known?.title ?? title,
          kind: update.kind ?? known?.kind,
        });
        // Bounded: lookups happen for in-flight asks (recent ids), so evicting
        // the oldest keeps the map small on a pathological 3600 s auto-approve
        // turn with many distinct tools, without losing what the bridge needs.
        if (toolTitles.size > TOOL_TITLES_LIMIT) {
          const oldest = toolTitles.keys().next().value;
          if (oldest !== undefined) toolTitles.delete(oldest);
        }
      }
      stage = "tools";
      lastUpdateAt = Date.now();
      if (title && !toolCallsSeen.has(title)) {
        toolCallsSeen.add(title);
        toolCallCount += 1;
        if (toolCalls.length >= TOOL_CALLS_LIMIT) {
          // Drop the oldest entry; the count above stays true.
          toolCalls.shift();
        }
        toolCalls.push(title);
        const path = pathFromTitle(update.kind, title);
        if (path) filesTouched.add(path);
        emitProgress(true);
      }
      return;
    }
    if (kind === "usage_update") {
      lastUpdateAt = Date.now();
      const meta = readUsageMeta(update);
      if (meta) {
        // Some agents report counts without a total; keep the report instead
        // of discarding it.
        usage = mergeUsage(usage, {
          inputTokens: meta.promptTokens,
          outputTokens: meta.completionTokens,
          totalTokens: meta.totalTokens,
          cachedReadTokens: meta.cachedTokens,
        });
      }
      return;
    }
    // Any other update is still life: reset the silence clock.
    lastUpdateAt = Date.now();
  };

  const emitProgress = (force = false): void => {
    if (!options.onProgress) return;
    const now = Date.now();
    const stageChanged = stage !== lastStageEmit;
    if (!force && !stageChanged && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    if (stageChanged) lastStageEmit = stage;
    lastProgressAt = now;
    try {
      options.onProgress({
        stage,
        status: statusLine(stage, toolCalls, now - lastUpdateAt),
        text,
        toolCalls: [...toolCalls],
        usage,
        thinking,
        thoughts,
        silentMs: now - lastUpdateAt,
      });
    } catch {
      // A throwing progress callback (host bridge, UI) must not kill the run,
      // and the interval tick runs unguarded — a throw there would be an
      // uncaught exception per second for the rest of the turn.
    }
  };

  // Announce the turn before the agent handshake, which costs seconds on a
  // cold start, and keep reporting while the agent is quiet: silence is the
  // failure the caller actually feels, and it is indistinguishable from a
  // hang.
  emitProgress(true);
  lastProgressAt = 0; // the first real update must not be throttled behind it

  const heartbeat = options.onProgress
    ? setInterval(() => emitProgress(true), PROGRESS_INTERVAL_MS)
    : undefined;
  heartbeat?.unref?.();

  try {
    // Already cancelled: report it without starting an agent just to kill it.
    if (options.signal?.aborted) {
      return cancelledResult({ text, toolCalls, usage, thoughts, stage, lastUpdateAt, sessionId, agent, modeApplied, startedAt, truncated: textTruncated, cwd: options.cwd, stopReason: "cancelled", toolCount: toolCallCount, filesTouched });
    }

    const acquired = await options.pool.acquire(options.cwd);
    release = acquired.release;
    client = acquired.client;
    agent = { name: acquired.init.agentInfo?.name, version: acquired.init.agentInfo?.version };
    authMethodCount = acquired.init.authMethods?.length ?? 0;
    closeSupported = supportsSessionClose(acquired.init);

    const session = await client.newSession(options.cwd, {
      signal: abortController.signal,
      timeoutMs: CONTROL_TIMEOUT_MS,
    });
    sessionId = session.sessionId;
    // The process is shared and warm: route this session's stream and
    // permission requests to this run's handlers.
    options.pool.registerSession(sessionId, {
      onUpdate,
      onPermission: async (request) => {
        try {
          return await decidePermission(
            request,
            permission,
            options.ask,
            (id) => toolTitles.get(id),
            abortController.signal,
          );
        } catch (error) {
          if (error instanceof PermissionDeniedError) {
            // The user rejected with a reason. This handler's answer below is
            // "cancelled" (Vibe takes a different approach or stops), but the
            // feedback must not be dropped: record it and abort the run, so
            // session/cancel reaches the agent and the feedback lands in the
            // result the model reads.
            permissionRejection = error.message;
            abortController.abort();
            return { outcome: "cancelled" };
          }
          throw error;
        }
      },
    });

    if (options.gate ?? (process.env.VIBE_ALLOWANCE_GATE ?? "1") !== "0") {
      // Fail closed BEFORE the prompt (and before the mode write): the task
      // must never spend tokens unless this session is provably on the Vibe
      // allowance — the account answer of the very child that would spend
      // them, for the model that child has selected. A read failure is a
      // refusal, not a fallback: absence of evidence that pay-as-you-go is
      // off is evidence to stop.
      try {
        requireIdentity(
          (await client.readIdentity(sessionId, { signal: abortController.signal })) as IdentityAnswer,
        );
        decideAllowance((await client.readAccount(sessionId, { signal: abortController.signal })) as AccountAnswer);
      } catch (error) {
        if (error instanceof AllowanceRefused) throw error;
        throw new AllowanceRefused(
          `vibe: the credential check failed, so the task is refused before any inference ` +
            `(${(error as Error).message?.split("\n")[0] ?? String(error)})`,
        );
      }
    }

    if (options.mode) {
      modeApplied = await applyMode(client, session.sessionId, options.mode, {
        signal: abortController.signal,
      });
    }

    let stopReason = "end_turn";
    let cancelled = false;
    try {
      const result = await client.prompt(sessionId, options.prompt, {
        signal: abortController.signal,
        timeoutMs,
        silenceMs: options.silenceMs ?? SILENCE_MS,
      });
      stopReason = result.stopReason ?? "end_turn";
      cancelled = stopReason === "cancelled";
      if (result.usage) usage = mergeUsage(usage, result.usage);
    } catch (error) {
      if (error instanceof AcpAbortError) {
        stopReason = "cancelled";
        cancelled = true;
      } else {
        throw error;
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }

    // A rejection with feedback arrives via the abort above (the agent's own
    // "cancelled" answer is the stop reason); report the reason, not silence.
    if (permissionRejection) {
      text = permissionRejection;
    }

    return {
      text: text.trim(),
      truncated: textTruncated,
      toolCount: toolCallCount,
      toolCalls,
      filesTouched: [...filesTouched],
      mode: modeApplied,
      sessionId,
      stopReason: permissionRejection ? "permission_rejected" : stopReason,
      cancelled,
      agent,
      usage,
      durationMs: Date.now() - startedAt,
      cwd: options.cwd,
    };
  } catch (error) {
    // A cancel before the turn starts has no text or stop reason to report,
    // but it is still a cancellation, not a failure.
    if (error instanceof AcpAbortError) {
      // The grace window may already have expired on the agent side, in which
      // case it never saw our session/cancel: tell it to stop anyway, so the
      // turn does not keep spending tokens on a turn the user stopped.
      if (sessionId && client) client.cancel(sessionId);
      return cancelledResult({
        text,
        toolCalls,
        usage,
        thoughts,
        stage,
        lastUpdateAt,
        sessionId,
        agent,
        modeApplied,
        startedAt,
        truncated: textTruncated,
        cwd: options.cwd,
        stopReason: "cancelled",
        toolCount: toolCallCount,
        filesTouched,
      });
    }
    // A prompt that stalled or timed out still owns a running turn on the
    // agent side: ask it to stop so it does not keep spending tokens after
    // the client gave up, then report the translated error.
    if (error instanceof AcpTimeoutError && error.method === AGENT_METHODS.prompt && sessionId && client) {
      client.cancel(sessionId);
    }
    throw explainTurnError(error, authMethodCount, { stage, silentMs: Date.now() - lastUpdateAt });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
    if (sessionId) options.pool.unregisterSession(sessionId);
    if (sessionId && client && closeSupported && !client.isExited) {
      // The warm process is kept, but this ACP session is not: close it so the
      // agent drops the conversation history, tool state and the
      // session-cumulative usage counters instead of holding them for the
      // 30-minute warm window. Best effort — the 5 s budget is inside the
      // client, and a dead client swallows the error.
      void client
        .closeSession(sessionId)
        .catch(() => undefined);
    }
    release?.();
  }
}

function cancelledResult(args: {
  text: string;
  toolCalls: string[];
  usage: AcpUsage | undefined;
  thoughts: number;
  stage: VibeStage;
  lastUpdateAt: number;
  sessionId: string | undefined;
  agent: VibeRunResult["agent"];
  modeApplied: string | undefined;
  startedAt: number;
  truncated: boolean;
  cwd: string;
  stopReason: string;
  toolCount: number;
  filesTouched: Set<string>;
}): VibeRunResult {
  return {
    text: args.text.trim(),
    truncated: args.truncated,
    toolCount: args.toolCount,
    toolCalls: args.toolCalls,
    filesTouched: [...args.filesTouched],
    mode: args.modeApplied,
    sessionId: args.sessionId,
    stopReason: args.stopReason,
    cancelled: true,
    agent: args.agent,
    usage: args.usage,
    durationMs: Date.now() - args.startedAt,
    cwd: args.cwd,
  };
}

function statusLine(stage: VibeStage, toolCalls: string[], silentMs: number): string {
  const base =
    stage === "starting"
      ? "starting vibe-acp"
      : stage === "thinking"
        ? "thinking"
        : stage === "replying"
          ? "replying"
          : stage === "tools"
            ? `running: ${toolCalls[toolCalls.length - 1] ?? "tool"}`
            : "done";
  const silent = Math.floor(silentMs / 1_000);
  return silent >= 10 ? `${base} (silent ${silent}s)` : base;
}

/**
 * Apply Vibe's approval policy to a session, reporting the value the agent
 * confirmed rather than the one requested (it may adjust).
 *
 * Only `mode` is ever set: it is Vibe's only session-scoped ACP option. Model
 * and thinking mutate and **persist** `~/.vibe/config.toml`, which would
 * clobber the user's CLI defaults — so they are not exposed as tool inputs.
 * Vibe runs on its config default.
 */
async function applyMode(
  client: AcpClient,
  sessionId: string,
  mode: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const configOptions = (await client.setConfigOption(sessionId, "mode", mode, {
    ...options,
    timeoutMs: CONTROL_TIMEOUT_MS,
  })) ?? [];
  const confirmed = configOptions.find((candidate) => candidate.id === "mode")?.currentValue;
  return typeof confirmed === "string" ? confirmed : mode;
}

/**
 * Decide one ACP permission request under the call's `permission` policy.
 *
 * `ask` is bridged to OpenCode's permission UI (see index.ts). A user rejection
 * with feedback (a `Tool.Error` from `ctx.permission.assert`) is thrown, so the
 * turn ends and the model sees the reason; a plain rejection cancels the
 * request, which is how the user tells Vibe to take a different approach.
 *
 * The session-scoped Vibe grant is selected on approval, so the same pattern is
 * not asked twice; the permanent variants rewrite `~/.vibe/config.toml` and
 * are never selected from here.
 */
export async function decidePermission(
  request: AcpPermissionRequest,
  permission: VibePermission,
  ask: ((ask: PermissionAsk) => Promise<boolean>) | undefined,
  toolTitle: (id: string) => { title: string; kind?: string } | undefined,
  signal?: AbortSignal,
): Promise<AcpPermissionOutcome> {
  if (permission === "deny") return { outcome: "cancelled" };

  const options = request.options ?? [];
  // Prefer the narrowest session grant. Vibe remembers the pattern a session
  // grant covers, so approving an action stops the next one from asking.
  const grant = pickSessionGrant(options);
  const allow = grant ?? options.find((option) => option.kind === "allow_once");
  if (!allow) return { outcome: "cancelled" };

  if (permission === "approve") {
    return { outcome: "selected", optionId: allow.optionId };
  }

  if (!ask) return { outcome: "cancelled" };
  const call = request.toolCall;
  // vibe-acp 3.2.x sends the request with only a `toolCallId` (the ACP library
  // drops null fields), so the action name usually comes from the option's
  // `required_permissions` labels or from the streamed tool title — not from
  // `call.title`, which is frequently absent.
  const labels = permissionLabels(allow);
  const streamed = call?.toolCallId ? toolTitle(call.toolCallId)?.title?.trim() : undefined;
  // All three sources are agent-controlled; sanitize the wire title exactly
  // like the labels and the streamed title (the other two already are).
  const action =
    sanitize(call?.title ?? "").trim() ||
    labels[0] ||
    streamed ||
    (call?.toolCallId ? `tool ${call.toolCallId}` : undefined);
  if (!action) {
    // No title on the request, no labels on the option, nothing streamed: we
    // would be asking the user to approve a mystery. Decline it instead.
    return { outcome: "cancelled" };
  }
  // A call that leaves the workspace names its real target only in the option. It is
  // part of the title, so the user sees it and a rule saved for the same action
  // inside the workspace never covers it.
  const rawTitle =
    allow.optionId === ALLOW_ONCE_OUTSIDE
      ? `${action} — ${sanitize(allow.name ?? "").trim() || "outside the workspace"}`
      : action;
  // Agent-controlled text becomes a permission resource. The resource must be
  // collision-resistant: two distinct actions that ever share a resource let
  // one "always" pre-approve the other (OpenCode saves the resource as a
  // durable rule), so the bridge encodes it losslessly and wildcard-free
  // (vibeResource, base64url). What is handed over is therefore the TRIMMED
  // full action name — whitespace at either end is never part of the action,
  // and a title that differs only in surrounding whitespace is the same action
  // and maps to the same resource — NOT the display title, which is truncated
  // at 240 for the UI and would merge two distinct long actions.
  const title = truncateForPrompt(rawTitle);
  const trimmedTitle = rawTitle.trim();
  // Over the cap, truncate — but two distinct over-long titles that share the
  // whole truncated prefix must still keep distinct resources, so the cut gets
  // a random marker appended rather than a fixed suffix (a fixed "..." would
  // merge exactly that pair). The marker is not recoverable: an over-long
  // action is re-asked on every occurrence, which is the fail-safe direction.
  const resourceTitle =
    trimmedTitle.length > RESOURCE_TITLE_LIMIT
      ? `${trimmedTitle.slice(0, RESOURCE_TITLE_LIMIT - 39)}…${randomUUID()}`
      : trimmedTitle;
  const scope = grant
    ? `Approve for the rest of this Vibe session? ("${sanitize(grant.name ?? grant.optionId)}")`
    : "Approve once?";
  let timer: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;
  try {
    // Bounded wait: the host's permission promise may never settle (closed
    // tab, user walked away). The deadline and an abort resolve as a cancel
    // of THIS request — Vibe decides what to do next. The ask's own
    // settlement always wins the race, so a rejection with feedback still
    // rethrows into the outer catch. Without the bound the session's silence
    // window would stay paused forever, blinding the hang detector.
    //
    // The abort listener and the deadline are armed BEFORE the host prompt is
    // fired: a second request can arrive within the cancel grace after a
    // feedback rejection already aborted the run, and opening a prompt for a
    // dead run would leave a dialog nobody can act on.
    const approved = await new Promise<boolean>((resolve, reject) => {
      let finished = false;
      const finish = (fn: () => void) => {
        if (!finished) {
          finished = true;
          fn();
        }
      };
      if (signal) {
        abortListener = () => finish(() => resolve(false));
        if (signal.aborted) finish(() => resolve(false));
        else signal.addEventListener("abort", abortListener, { once: true });
      }
      timer = setTimeout(() => finish(() => resolve(false)), PERMISSION_ASK_DEADLINE_MS);
      timer.unref?.();
      if (!finished) {
        const askPromise = ask({
          // The action title is the resource key: "always" must cover this
          // action's pattern, not every action the agent may attempt. The
          // bridge strips wildcard characters from it. The heading goes in
          // the message.
          title,
          resourceTitle,
          message: [
            "Vibe wants to act",
            ...labels.map(truncateForPrompt),
            scope,
          ].join("\n\n"),
        });
        askPromise.then(
          (value) => finish(() => resolve(value)),
          (error) => finish(() => reject(error)),
        );
      }
    });
    return approved && !signal?.aborted
      ? { outcome: "selected", optionId: allow.optionId }
      : { outcome: "cancelled" };
  } catch (error) {
    if (isPermissionRejectionWithFeedback(error)) {
      // The user rejected with a reason. It must reach the model, not be
      // dropped: rethrow and let runVibeTask end the turn with it.
      throw new PermissionDeniedError(explainPermissionRejection(error));
    }
    // Plain rejection: the user wants this action refused, and Vibe's own
    // policy decides what it does next (usually "provide an alternative").
    return { outcome: "cancelled" };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

/**
 * OpenCode's permission contract: a deny rule or a rejection *with feedback*
 * rejects `assert` with a `Tool.Error` carrying the reason. Match it by the
 * class name rather than `instanceof`, because the server and the plugin
 * process load their own copies of the SDK.
 */
function isPermissionRejectionWithFeedback(error: unknown): boolean {
  return error instanceof Error && error.name === "Tool.Error";
}

function explainPermissionRejection(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `The user rejected Vibe's permission request${message ? `: ${truncateForPrompt(message)}` : ""}. ` +
    "Do not retry the refused action; if the task still needs it, explain why and let the user decide.";
}

/**
 * Agent-controlled text (titles, labels) is untrusted display content: cap it
 * before it reaches the permission UI, where an oversized or UI-mimicking
 * title is a spoofing/DoS vector, and before it is copied into progress
 * results.
 */
function truncateForPrompt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 240 ? `${trimmed.slice(0, 237)}...` : trimmed;
}

function pickSessionGrant(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | undefined {
  for (const id of SESSION_GRANT_IDS) {
    const match = options.find((option) => option.optionId === id);
    if (match) return match;
  }
  return undefined;
}

function permissionLabels(option: AcpPermissionOption): string[] {
  return (option._meta?.required_permissions ?? [])
    .map((requirement) => sanitize(requirement.label ?? "").trim())
    .filter((label) => label.length > 0);
}

/**
 * Usage arrives as reports carrying a total, per-side counts, or both. Vibe's
 * are session-cumulative, so the newest per-side counts win; fields a report
 * omits keep their last value, and the total never shrinks.
 */
export function mergeUsage(
  previous: AcpUsage | undefined,
  next: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedReadTokens?: number;
  },
): AcpUsage | undefined {
  const inputTokens = next.inputTokens ?? previous?.inputTokens ?? 0;
  const outputTokens = next.outputTokens ?? previous?.outputTokens ?? 0;
  const totalTokens = Math.max(
    next.totalTokens ?? 0,
    inputTokens + outputTokens,
    previous?.totalTokens ?? 0,
  );
  if (!totalTokens) return previous;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedReadTokens: next.cachedReadTokens ?? previous?.cachedReadTokens,
  };
}

/** Failure with a message written for the model and the user, not a stack trace. */
export function explainTurnError(
  error: unknown,
  authMethodCount: number,
  context: { stage?: string; silentMs?: number } = {},
): Error {
  if (error instanceof VibeAcpError) return error;
  if (error instanceof AcpTimeoutError) {
    switch (error.method) {
      case AGENT_METHODS.initialize:
      case AGENT_METHODS.newSession:
        return new VibeAcpError(`${error.message}. Vibe startup stalled before the prompt was sent.`);
      case AGENT_METHODS.setConfigOption:
        return new VibeAcpError(`${error.message}. Vibe did not finish applying its session settings.`);
      case AGENT_METHODS.prompt:
        break;
      default:
        return new VibeAcpError(error.message);
    }
    // A deadline that fires after total silence is not a long task: nothing
    // came back at all. A budget timeout on a chatty turn is the opposite:
    // the work is real and slow. Saying which one it is is the difference
    // between waiting for a slow model and killing a stuck process.
    if (error.silent) {
      const silent = context.silentMs;
      const quiet =
        silent !== undefined && silent > 0
          ? ` (no update from the agent for ${formatSilence(silent)}` +
            (context.stage ? ` after ${context.stage}` : "") +
            ")"
          : "";
      return new VibeAcpError(
        `${error.message}${quiet}. Nothing is coming from vibe-acp: stop the turn and retry. ` +
          "If this really is a long task, raise timeoutSeconds.",
      );
    }
    return new VibeAcpError(
      `${error.message}. Vibe was still working when the turn budget ran out, so it was stopped — ` +
        "its partial work may exist. Raise timeoutSeconds or split the task into smaller steps.",
    );
  }
  const raw = error instanceof Error ? error.message : String(error);
  // An error from Mistral's API (an HTML page, or an error object Vibe's client
  // could not read) is a server outage or refusal, never one of the cases the hints
  // below explain, and its text ("404 Not Found") would trip them.
  const condensed = condenseUpstreamError(raw);
  if (condensed !== raw) return new VibeAcpError(condensed);
  const message = raw;
  // The agent's own "budget exhausted" answer: make it actionable — point at
  // the vibe_budget tool (plan, % used, reset date, pay-as-you-go) rather than
  // leaving the model guessing whether to retry, split, or wait.
  if (/budget\s+exhausted|insufficient\s+(quota|budget)|quota\s+exceeded|out\s+of\s+(quota|budget|credits)/i.test(message)) {
    return new VibeAcpError(
      `${message} This is Vibe's monthly allowance, not this session's. ` +
        "Call the vibe_budget tool for the plan, how much is used, the reset date, and whether " +
        "pay-as-you-go overflow is on. Hold the work for the reset, split it into smaller steps, " +
        "or (if pay-as-you-go is enabled) confirm with the user before retrying.",
    );
  }
  if (/ENOENT|not found/i.test(message)) {
    return new VibeAcpError(
      `vibe-acp is not installed or not on PATH (${message}). Install Mistral Vibe ` +
        "(uv tool install mistral-vibe) or point VIBE_ACP_BIN at the binary.",
    );
  }
  if (/auth|api key|sign in|credential|401/i.test(message)) {
    return new VibeAcpError(
      `${message}. Vibe is not signed in: run "vibe --setup" once on your Vibe subscription account. ` +
        "The plugin deliberately does not forward an exported MISTRAL_API_KEY, so exporting a key alone " +
        "will not fix this — sign in through Vibe's own credential store." +
        (authMethodCount > 0 ? ` (agent advertised auth methods: ${authMethodCount})` : ""),
    );
  }
  if (error instanceof AcpError) {
    return new VibeAcpError(message);
  }
  return new VibeAcpError(message);
}

/** A missing cwd makes spawn fail with ENOENT, which reads as a missing binary. */
export function assertDirectory(cwd: string): void {
  try {
    if (statSync(cwd).isDirectory()) return;
  } catch {
    throw new VibeAcpError(`working directory "${cwd}" does not exist`);
  }
  throw new VibeAcpError(`working directory "${cwd}" is not a directory`);
}

export function clampTimeoutSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(seconds)));
}

// Two escape families matter in practice: OSC (`ESC ] … BEL/ST`, used for
// titles and hyperlinks) and CSI (`ESC [ params final`). Anything else is
// handled by the control-character strip.
const ANSI_PATTERN =
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(ANSI_PATTERN, "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function sanitize(text: string): string {
  return stripAnsi(text);
}

/** `12s`, `3m20s` — for saying how long an agent has been quiet. */
export function formatSilence(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
}

/**
 * Best-effort path extraction from an edit/write tool title. Vibe's titles are
 * display summaries ("Edit src/foo.py"), not structured arguments, so this
 * takes the last token that looks like a filesystem path: an absolute, home,
 * or relative-with-a-slash path, or a bare filename carrying an extension.
 * Words without a slash or extension are left alone.
 */
export function pathFromTitle(kind: string | undefined, title: string): string | undefined {
  if (kind !== "edit") return undefined;
  const tokens = title.split(/\s+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (
      token.includes("/") ||
      token.includes("\\") ||
      token.startsWith("~") ||
      token.startsWith(".") ||
      /^[A-Za-z]:[\\/]/.test(token) ||
      /^[\w-]+\.[a-zA-Z0-9]{1,8}$/.test(token)
    ) {
      return token;
    }
  }
  return undefined;
}

/** Model-facing text: the reply, plus only the notes that change its meaning. */
export function modelFacingText(result: VibeRunResult): string {
  const notes: string[] = [];
  if (result.truncated) notes.push("output truncated at 60k characters");
  if (result.cancelled) notes.push("cancelled");
  else if (result.stopReason && result.stopReason !== "end_turn") {
    notes.push(`stopped: ${result.stopReason}`);
  }
  const usage = result.usage
    ? `${result.usage.inputTokens} in / ${result.usage.outputTokens} out (${result.usage.totalTokens} total)`
    : undefined;
  const summary = [
    result.mode ? `mode ${result.mode}` : undefined,
    result.toolCount ? `${result.toolCount} tool call${result.toolCount === 1 ? "" : "s"}` : undefined,
    usage,
    formatDuration(result.durationMs),
  ]
    .filter(Boolean)
    .join(" · ");
  if (summary) notes.push(`vibe: ${summary}`);
  const body = result.text;
  if (!body) {
    return `Vibe returned no message text (${result.stopReason}).` + tail(notes);
  }
  return body + tail(notes);
}

function tail(notes: string[]): string {
  return notes.length ? `\n\n[${notes.join("; ")}]` : "";
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m${rest}s` : `${minutes}m`;
}
