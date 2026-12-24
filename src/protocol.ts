/**
 * Minimal Agent Client Protocol (ACP) surface spoken to `vibe-acp`.
 *
 * Hand-written rather than imported: ACP is a small, versioned JSON-RPC schema,
 * and pinning the pieces we speak keeps the plugin free of a runtime dependency.
 * Method names and payload shapes follow ACP schema-v1.16.0 (protocolVersion 1),
 * which is what `vibe-acp` advertises (verified against 3.1.5 and 3.2.1).
 *
 * This client advertises no capabilities at all: Vibe runs its own native file
 * and shell tools either way. 3.2.1 has the receiving side of client-side
 * delegation, but verified live it never sends `fs/*` or `terminal/*` even to
 * a client that advertises both, so there is nothing to bridge and nothing to
 * give away. The empty object is what "use your own
 * tools" looks like on the wire.
 */

export const PROTOCOL_VERSION = 1;

export const AGENT_METHODS = {
  initialize: "initialize",
  newSession: "session/new",
  loadSession: "session/load",
  setConfigOption: "session/set_config_option",
  prompt: "session/prompt",
  cancel: "session/cancel",
  closeSession: "session/close",
} as const;

/**
 * Vibe's whoami extension methods. The leading underscore is ACP's
 * extension prefix; Vibe's router strips it before matching the bare name
 * (`vibe/acp/agent.py` `_whoami_extension`), so the wire name is written
 * out in full here.
 */
export const EXTENSION_METHODS = {
  readIdentity: "_identity/read",
  readAccount: "_account/read",
} as const;

export const CLIENT_METHODS = {
  requestPermission: "session/request_permission",
  sessionUpdate: "session/update",
} as const;

export type JsonRpcId = number | string;

export interface AcpImplementation {
  name: string;
  title?: string;
  version: string;
}

export interface AcpAuthMethod {
  id: string;
  name?: string;
  description?: string;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: AcpImplementation;
  agentCapabilities?: Record<string, unknown>;
  authMethods?: AcpAuthMethod[];
}

export interface AcpConfigSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  type?: "select" | "boolean";
  category?: string | null;
  currentValue?: string | boolean | null;
  options?: AcpConfigSelectOption[];
}

export interface AcpSessionNewResult {
  sessionId: string;
  modes?: {
    currentModeId?: string;
    availableModes?: { id: string; name?: string; description?: string | null }[];
  } | null;
  configOptions?: AcpConfigOption[] | null;
}

/**
 * What one permission option would grant, as Vibe describes it. `required_permissions`
 * is a list of `{ label, invocation_pattern?, session_pattern? }`; `label` is the
 * human-readable pattern the approval covers.
 */
export interface AcpPermissionRequirement {
  label?: string;
  scope?: string;
  invocation_pattern?: string;
  session_pattern?: string;
  [key: string]: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
  /** Wire name is `_meta` (ACP reserves it); the ACP library calls it `field_meta`. */
  _meta?: { required_permissions?: AcpPermissionRequirement[] } | null;
}

/**
 * The one-time grant Vibe 3.2.8 and newer offers instead of `allow_once` when a file
 * call leaves the workspace. It carries no `required_permissions`: the resolved
 * target is only in its name.
 */
export const ALLOW_ONCE_OUTSIDE = "allow_once_outside_workspace";

export interface AcpToolCallRef {
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  /** Wire name `_meta`; Vibe may name the tool here (`tool_name`). */
  _meta?: Record<string, unknown> | null;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall?: AcpToolCallRef;
  options?: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

/** `session/update` payloads. `sessionUpdate` is the discriminator. */
export interface AcpSessionUpdate {
  sessionUpdate: string;
  content?: { type?: string; text?: string } | null;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string } | null;
  /** Wire name `_meta`; carries `promptTokens`, `completionTokens`, `totalTokens`, ... */
  _meta?: Record<string, unknown> | null;
  fieldMeta?: Record<string, unknown> | null;
}

export interface AcpUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
}

/**
 * One content block of `session/prompt`. Vibe 3.2.x takes text and inline
 * base64 images; the media type is canonical lowercase and the data is
 * base64 without the `data:` prefix.
 */
export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AcpPromptResult {
  stopReason: string;
  usage?: AcpUsage | null;
}

export interface AcpUsageMeta {
  steps?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  tokensPerSecond?: number;
  lastTurnTotalTokens?: number;
}

/**
 * Read the per-side token counts out of a `usage_update`. Vibe puts them under
 * `_meta` (the ACP library's `field_meta`); keep the report when it carries a
 * total, a per-side pair, or nothing at all — some agents report only one.
 */
export function readUsageMeta(update: AcpSessionUpdate): AcpUsageMeta | undefined {
  const raw = update._meta ?? update.fieldMeta;
  if (!raw || typeof raw !== "object") return undefined;
  return raw as AcpUsageMeta;
}

/** `session/close` exists in v1 only when the agent advertises it. */
export function supportsSessionClose(init: AcpInitializeResult): boolean {
  const sessionCapabilities = init.agentCapabilities?.sessionCapabilities;
  if (!sessionCapabilities || typeof sessionCapabilities !== "object") return false;
  const close = (sessionCapabilities as Record<string, unknown>).close;
  return typeof close === "object" && close !== null;
}

/**
 * Whether the agent accepts image blocks in prompts
 * (`agentCapabilities.promptCapabilities.image`). Absent is "no", not
 * "unknown": a runtime that says nothing takes text only.
 */
export function supportsImageInput(init: AcpInitializeResult): boolean {
  const caps = init.agentCapabilities?.promptCapabilities;
  if (!caps || typeof caps !== "object") return false;
  return (caps as Record<string, unknown>).image === true;
}

/** Split a semver into a `[major, minor, patch]` triple, or null. */
export function parseSemver(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * A failure with a message written for the model and the user, not a stack
 * trace. Lives here (not in vibe.ts) so leaf modules like the allowance
 * gate can throw it without importing the turn orchestrator.
 */
export class VibeAcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VibeAcpError";
  }
}

/**
 * The user rejected a permission with a reason (a deny rule, or a rejection
 * that carried feedback such as "no — do X instead"). The reason must reach
 * the model, so the run aborts and reports it rather than letting Vibe
 * continue with the action denied.
 */
export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

/**
 * The oldest runtime this client is built for. 3.2.1 is what it is verified
 * against; any newer one is accepted, because a runtime newer than the pin is
 * the user's to install and the protocol handshake below still says whether the
 * wire speaks what this client speaks.
 */
export const MIN_AGENT_VERSION: readonly [number, number, number] = [3, 2, 0];

/** {@link MIN_AGENT_VERSION} as it is written in a message. */
export const MIN_AGENT_VERSION_LABEL = MIN_AGENT_VERSION.join(".");

/** True when `version` parses and is at least `floor`. */
function atLeast(version: string | undefined, floor: readonly [number, number, number]): boolean {
  if (!version) return false;
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const [major, minor, patch] = parsed;
  const [minMajor, minMinor, minPatch] = floor;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/** True when the agent is at least {@link MIN_AGENT_VERSION}. */
export function isCompatibleAgentVersion(version: string | undefined): boolean {
  return atLeast(version, MIN_AGENT_VERSION);
}

/**
 * True when `/compact` returns the summary itself. Before 3.2.2 it answers with the
 * fixed text "Conversation context compacted", which must never be stored as a
 * conversation checkpoint.
 */
export function returnsCompactionSummary(version: string | undefined): boolean {
  return atLeast(version, [3, 2, 2]);
}
