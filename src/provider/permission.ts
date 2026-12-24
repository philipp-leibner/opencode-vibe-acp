// The permission relay (ARCHITECTURE §4.1, §4.2).
//
// Vibe decides which operations need approval; this module decides what one ask
// *means* for OpenCode, and nothing else:
//
//   1. the request is correlated with its tool call by ACP session and
//      `toolCallId` — Vibe sends the id and nothing else (`vibe/acp/agent.py`) —
//      so the name and the invocation values come from the announcement
//      (`_meta.tool_name` and `rawInput`);
//   2. that name picks OpenCode's native action where a verified mapping exists,
//      and the invocation value is the resource;
//   3. an `outside_directory` scope on the grant options adds `external_directory`
//      first, for a native action and for a relayed tool alike;
//   4. anything else is the generic `vibe` action, and a known action whose
//      resource is missing is refused rather than downgraded.
//
// The assertion runs through the public Effect entry as a session-owned fiber, so
// a fence or an abort interrupts the pending approval and the host's finalizer
// removes it from the UI. Nothing here supplies `save`, selects a permanent or
// path-scope option, or answers `allow_always`.
//
// Ported from the MIT-licensed opencode-vibe-agent, adapted to this plugin's ACP
// types.

import { dirname, isAbsolute, relative, resolve } from "node:path";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { ALLOW_ONCE_OUTSIDE, type AcpPermissionOption, type AcpPermissionRequest } from "../protocol.ts";

/** The tool calls announced in the stream, by ACP call id. */
export interface AnnouncedCall {
  id: string;
  tool: string;
  rawInput: unknown;
  /** Set once an ask consumed the announcement; a second ask cannot map again. */
  consumed?: boolean;
}

/** The requester fields of an OpenCode permission assertion. */
export interface AssertRequest {
  sessionID: string;
  agent?: string;
  action: string;
  resources: ReadonlyArray<string>;
  metadata?: Record<string, unknown>;
}

/** One permission check, before the requester is added. */
export interface Check {
  action: string;
  resources: ReadonlyArray<string>;
}

/** The public Effect assertion (`ctx.permission.assert`). */
export type Assert = (input: AssertRequest) => Effect.Effect<void, unknown>;

export interface MapInput {
  request: AcpPermissionRequest;
  acpSessionId: string;
  calls: ReadonlyMap<string, AnnouncedCall>;
  /** The session directory: the resource base for a relative path. */
  location: string;
  /**
   * The check for a call to one of OpenCode's own tools that the tool bridge offers
   * Vibe: the tool's permission action over its id. `undefined` for any other tool.
   */
  bridged?: (tool: string) => Check | undefined;
}

export type Mapping =
  | { kind: "assert"; tool: string; checks: ReadonlyArray<Check> }
  | { kind: "refuse"; reason: string };

/**
 * The tool → (OpenCode action, invocation field) table of §4.2. The names are the
 * ones Vibe announces in `_meta.tool_name`; the field names are the camelCase ones
 * `rawInput` carries.
 */
const ACTIONS: Readonly<Record<string, { action: string; field: string }>> = {
  write_file: { action: "edit", field: "filePath" },
  edit: { action: "edit", field: "filePath" },
  bash: { action: "shell", field: "command" },
  git_bash: { action: "shell", field: "command" },
  powershell: { action: "shell", field: "command" },
  "process.start": { action: "shell", field: "command" },
  grep: { action: "grep", field: "pattern" },
  web_fetch: { action: "webfetch", field: "url" },
  web_search: { action: "websearch", field: "query" },
  read_file: { action: "read", field: "filePath" },
};

/** The actions whose resource is a path, so it is normalised and may be outside. */
const PATH_ACTIONS = new Set(["edit", "read"]);

const slash = (value: string) => value.replaceAll("\\", "/");

function refuse(reason: string): Mapping {
  return { kind: "refuse", reason };
}

/**
 * A path resource in the host's own form: slash-normalised and relative when it
 * is inside the session directory, absolute when it is not. Nothing is resolved
 * through links: the resource is the invocation value, not a canonical target.
 */
function pathResource(location: string, value: string): { resource: string; inside: boolean } {
  if (!isAbsolute(location)) return { resource: slash(value), inside: false };
  const absolute = resolve(location, value);
  const rel = relative(resolve(location), absolute);
  const inside = rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  return inside ? { resource: slash(rel), inside } : { resource: slash(absolute), inside };
}

function outsideDirectory(value: unknown): string | undefined {
  const pattern = (value as { invocation_pattern?: unknown })?.invocation_pattern;
  if (typeof pattern !== "string" || pattern.length === 0) return undefined;
  return `${slash(dirname(pattern))}/*`;
}

/** The `external_directory` globs an ask announces, in order, without duplicates. */
function outsideGlobs(request: AcpPermissionRequest): string[] {
  const globs: string[] = [];
  for (const option of request.options ?? []) {
    for (const permission of option._meta?.required_permissions ?? []) {
      if (permission.scope !== "outside_directory") continue;
      const glob = outsideDirectory(permission);
      if (glob !== undefined && !globs.includes(glob)) globs.push(glob);
    }
  }
  return globs;
}

const OUTSIDE_NAME = /^Allow once \(outside the workspace: (.+)\)$/s;

/**
 * The resolved target of an `allow_once_outside_workspace` option, `undefined` when
 * the ask offers none, or `null` when it does but the target cannot be read.
 *
 * The announced path may be a link inside the workspace, so only this one says where
 * the call really lands. Vibe escapes control characters with a backslash, which
 * would read as a separator below, so a POSIX path holding one is not trusted.
 */
function outsideTarget(options: ReadonlyArray<AcpPermissionOption>): string | undefined | null {
  const offered = options.filter((option) => option.optionId === ALLOW_ONCE_OUTSIDE);
  if (offered.length === 0) return undefined;
  const path = offered.length === 1 ? OUTSIDE_NAME.exec(offered[0]!.name ?? "")?.[1] : undefined;
  if (path === undefined || !isAbsolute(path)) return null;
  if (process.platform !== "win32" && path.includes("\\")) return null;
  return path;
}

/** The invocation value one tool asks with, from its announcement. */
function valueOf(rawInput: unknown, field: string): string | undefined {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
  const value = (rawInput as Record<string, unknown>)[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Maps one ACP permission request to OpenCode checks, or refuses it. The refusal
 * list is the fail-closed boundary: another session, an unknown or already used
 * call, an oversized or shapeless invocation, or a mapped action whose resource
 * is missing.
 */
export function map(input: MapInput): Mapping {
  if (input.request.sessionId !== input.acpSessionId) return refuse("the request names another ACP session");
  const id = input.request.toolCall?.toolCallId;
  if (typeof id !== "string" || id.length === 0) return refuse("the request has no tool call id");
  const announced = input.calls.get(id);
  if (!announced) return refuse(`no announced tool call ${id} precedes this request`);
  if (announced.consumed === true) return refuse(`the tool call ${id} was already asked about once`);
  const tool = announced.tool;
  const recorded = input.request.toolCall?._meta?.tool_name;
  if (typeof recorded === "string" && recorded.length > 0 && recorded !== tool) {
    return refuse(`the request names ${recorded} but the announced call ${id} names ${tool}`);
  }

  const known = ACTIONS[tool];
  // The announced scope is Vibe's own list of what this call reaches outside the
  // workdir, so it becomes the external-directory check before the action — for
  // every tool, native or relayed (§4.2).
  const globs = outsideGlobs(input.request);
  const target = outsideTarget(input.request.options ?? []);
  if (target === null) return refuse(`${tool} leaves the workspace, but its target cannot be read from the request`);
  const reach = (glob: string) => {
    if (!globs.includes(glob)) globs.push(glob);
  };
  if (known === undefined) {
    if (target !== undefined) reach(`${slash(dirname(target))}/*`);
    // One of OpenCode's own tools, through the bridge: its own action, as the host
    // would check it, after any outside-directory check Vibe announced.
    const bridged = input.bridged?.(tool);
    if (bridged !== undefined) return { kind: "assert", tool, checks: [...external(globs), bridged] };
    // Not one of OpenCode's native actions: relayed whole, never dropped.
    return { kind: "assert", tool, checks: [...external(globs), { action: "vibe", resources: [tool] }] };
  }
  const value = valueOf(announced.rawInput, known.field);
  if (value === undefined) return refuse(`${tool} announced no ${known.field}, so it cannot be judged`);
  const path = PATH_ACTIONS.has(known.action) ? pathResource(input.location, value) : undefined;
  // A path action that resolves outside the session directory is external even
  // when Vibe announced no scope for it.
  if (globs.length === 0 && path !== undefined && !path.inside) globs.push(`${slash(dirname(path.resource))}/*`);
  if (target !== undefined) reach(`${slash(dirname(target))}/*`);
  return {
    kind: "assert",
    tool,
    checks: [...external(globs), { action: known.action, resources: [path?.resource ?? value] }],
  };
}

/** The `external_directory` checks one ask carries, in order. */
function external(globs: ReadonlyArray<string>): Check[] {
  return globs.map((glob) => ({ action: "external_directory", resources: [glob] }));
}

/**
 * What one assertion, or a chain of them, decided. The two denials differ: the
 * `Tool.Error` one (a deny rule, or a rejection with feedback) carries the
 * reason, so the session can stop the turn with it visible to the model; the
 * plain one is a one-request `reject_once` with no reason and no fence.
 */
export type Outcome =
  | "allowed"
  | "denied"
  | { outcome: "denied"; reason: string; cancelled?: boolean }
  | "rejected"
  | "interrupted";

/** The `Tool.Error` name a deny rule or a rejection-with-feedback fails with. */
const TOOL_ERROR = "Tool.Error";

/** The tag of the host's refusal when no rule is left to decide a request. */
const BLOCKED = "Permission.BlockedError";

/**
 * Whether the host refused a request because the activation that asked is gone.
 *
 * OpenCode fails a permission request whose context disappeared — a reload replaced
 * the plugin while the prompt was open — with `Permission.BlockedError` carrying its
 * deny-all fallback (`{action: "*", resource: "*", effect: "deny"}`) and no reason,
 * wrapped in the `Tool.Error` the tool path sees. That is not a decision anybody made:
 * a deny rule carries its own rule and reason, and a rejection with feedback carries
 * the user's words. Only the deny-all fallback with no reason means the context left.
 */
function contextGone(error: Error): boolean {
  const inner = (error as { error?: unknown }).error;
  if (inner === null || typeof inner !== "object") return false;
  const blocked = inner as Record<string, unknown>;
  if ((blocked.name ?? blocked._tag) !== BLOCKED) return false;
  if (blocked.reason !== undefined) return false;
  const rules = blocked.rules;
  if (!Array.isArray(rules) || rules.length !== 1) return false;
  const rule = rules[0] as { action?: unknown; resource?: unknown; effect?: unknown } | null;
  return rule?.action === "*" && rule?.resource === "*" && rule?.effect === "deny";
}

/**
 * Runs the checks in order as *one* session-owned fiber, so the whole chain — the
 * `external_directory` assertion and the action — is interrupted together by the
 * fence and its finalizers run exactly once, whichever way the fiber ends.
 *
 * A failure carrying a `Tool.Error` (matched by name) is a denial with a reason —
 * a deny rule, or a rejection with feedback — and the error's message is carried
 * back so the turn can be stopped with the reason visible to the model. Any
 * other *typed* failure (a fail that is not a `Tool.Error`) is a plain denial, a
 * one-request `reject_once` with no reason; a *die* is OpenCode's plain
 * rejection, which ends the step; an interrupt means the turn was fenced while
 * the assertion was pending.
 *
 * The fiber is registered in the session's own set before it is awaited and
 * removed when this call returns — only the completing fiber leaves the set, so
 * an overlapping assertion stays reachable by the fence.
 */
export async function decide(
  assert: Assert,
  requests: ReadonlyArray<AssertRequest>,
  fibers: Set<Fiber.Fiber<void, unknown>>,
): Promise<Outcome> {
  const chain = Effect.gen(function* () {
    for (const request of requests) yield* assert(request);
  });
  const fiber = Effect.runFork(chain);
  fibers.add(fiber);
  try {
    const exit = await Effect.runPromise(Fiber.await(fiber));
    if (Exit.isSuccess(exit)) return "allowed";
    if (Cause.hasInterrupts(exit.cause)) return "interrupted";
    if (Cause.hasDies(exit.cause)) return "rejected";
    const error = Option.getOrNull(Cause.findErrorOption(exit.cause));
    if (error instanceof Error && error.name === TOOL_ERROR) {
      // Deny rule or rejection with feedback: the reason must survive back to
      // the session, which stops the turn carrying it. Match by class name, not
      // the SDK's own instanceof, because the server and the plugin load their
      // own copies (the same check vibe.ts applies to the tool path). A failure
      // whose reason is the host's own deny-all fallback is the context leaving,
      // not a decision, and says so.
      return {
        outcome: "denied",
        reason: error.message,
        ...(contextGone(error) ? { cancelled: true } : {}),
      };
    }
    // A typed failure that is not a Tool.Error is a plain denial: a one-request
    // reject_once, with no reason and no fence.
    return "denied";
  } finally {
    fibers.delete(fiber);
  }
}

/**
 * The ACP answer for one outcome: the unique one-time grant (`allow_once`, or its
 * outside-the-workspace form, whose target `map` had checked), the unique
 * `reject_once` option, or a cancel when neither exists. No other option is ever
 * selected, so a permanent, session-scoped or path-scoped grant cannot be issued.
 * Both denials (a `Tool.Error`) and a plain rejection are a one-request
 * `reject_once`; the denial's reason is not carried here — the session surfaces
 * it as text and fences the turn (see `sessions.ts`).
 */
export function answer(
  options: AcpPermissionOption[],
  outcome: Outcome,
): { optionId: string } | "cancelled" {
  const wanted =
    typeof outcome === "string"
      ? outcome === "allowed"
        ? ["allow_once", ALLOW_ONCE_OUTSIDE]
        : outcome === "interrupted"
          ? undefined
          : ["reject_once"]
      : ["reject_once"];
  if (wanted === undefined) return "cancelled";
  const matching = options.filter((option) => wanted.includes(option.optionId));
  const only = matching.length === 1 ? matching[0] : undefined;
  return only?.optionId ? { optionId: only.optionId } : "cancelled";
}
