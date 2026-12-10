// Shared identifiers and constants for the vibe provider.
//
// The provider is registered under PROVIDER_ID; each of its models is served
// by an installed `vibe-acp` driven over ACP. The package name only has to
// satisfy the host's `aisdk:` routing rule — it is never resolved from npm
// (this package is a local-dir install, private).
//
// The routing contract was verified against the installed OpenCode build
// (v2.4.2): the core sets `x-opencode-session-id` on every model request
// itself, the claude-agent provider is the precedent for the kind header and
// the `event.sdk.languageModel` factory, and the `aisdk:` prefix on
// `Provider.Info.package` is stripped before the `sdk` hook sees the
// package name.

export const PLUGIN_ID = "opencode.vibe-acp";
export const PROVIDER_ID = "vibe";
export const PROVIDER_NAME = "Vibe";
export const PACKAGE_NAME = "opencode-vibe-acp";
/** `Provider.Info.package`; the host strips the prefix before the `sdk` hook sees it. */
/**
 * The sign-in the `vibe` integration offers: Vibe's own (`vibe --setup`), which the
 * child reads from Vibe's credential store. OpenCode stores no secret for it; the
 * connection only records that the user chose this sign-in.
 */
export const LOGIN_METHOD_ID = "vibe-login";
export const LOGIN_METHOD_LABEL = "Vibe login (vibe --setup)";
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`;

/** Honest client identity: Vibe reports it upstream, so it is never spoofed. */
export const CLIENT_INFO = { name: "opencode-vibe-acp", version: "0.4.3" } as const; // x-release-please-version

/**
 * The provider-scoped request headers this plugin adds. The session id is
 * set by the host itself on every request (not by us); `kind` is what the
 * `model.request` hook marks so a title, compaction or generate request can
 * be refused with a clear error; `agent` is the effective OpenCode agent the
 * permission relay asserts with; the generation header routes a cached
 * language model to the live runtime across a plugin reload.
 */
export const KIND_HEADER = "x-opencode-vibe-kind";
export const AGENT_HEADER = "x-opencode-vibe-agent";
export const SESSION_HEADER = "x-opencode-session-id";
export const ROUTE_HEADER = "x-opencode-vibe-generation";

export type SessionKind = "primary" | "compaction" | "title" | "generate";

export function parseKind(value: string | undefined): SessionKind | undefined {
  switch (value) {
    case "primary":
    case "compaction":
    case "title":
    case "generate":
      return value;
    default:
      return undefined;
  }
}

/**
 * The OpenCode setting a non-primary request has to change. Vibe keeps its
 * own title and compaction, and a secondary Vibe session is still an agent
 * session, so neither is served here; the error names the key to point at a
 * non-Vibe model.
 */
export const UTILITY_SETTING: Readonly<Record<Exclude<SessionKind, "primary">, string>> = {
  title: "`agents.title.model` to a non-Vibe model",
  compaction: "`agents.compaction.model` to a non-Vibe model",
  generate: "the model of the caller",
};

/**
 * Vibe's approval policies as ACP session modes, exposed as the per-model
 * `mode` setting. `ask` is this provider's default, not Vibe's.
 */
export const APPROVAL_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask";

export function parseMode(value: unknown): ApprovalMode {
  return APPROVAL_MODES.find((mode) => mode === value) ?? DEFAULT_APPROVAL_MODE;
}

/** Storage keys; the host namespaces them per plugin. */
export const STORAGE_CATALOG = "models";
/** `opencodeSessionId → { vibeSessionId, seen, messages, inflight }`. */
export const STORAGE_SESSION = "session/";
/** One OpenCode child session that mirrors a Vibe subagent, by that session's id. */
export const STORAGE_MIRROR = "mirror/";
/** Set once the plugin connected the Vibe login itself, so a removed connection stays removed. */
export const STORAGE_CONNECTED = "integration/connected";

/** The discovered catalogue's version stamp; a mismatch discards the cache. */
export const CATALOG_VERSION = 4;
/** Serve the stored catalogue until it is this old, then refresh in the background. */
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
