import { VibeAcpError } from "../protocol.ts";

/**
 * The fail-closed allowance gate, run before the first prompt of each Vibe
 * session, against the exact child that is about to spend tokens.
 *
 * The whole plugin exists because of the 1 December 2026 metering change:
 * usage served by `vibe-acp` draws on the Vibe allowance; usage served by
 * anything else draws on the small API allowance or bills pay-as-you-go.
 * The gate proves, on the wire, that this session is the former:
 *
 *   - the account answer is `ready` (Vibe answers it only when the selected
 *     model runs on its own inference backend),
 *   - the plan is the subscription chat plan,
 *   - the credential is Vibe's (a Vibe-scoped key or Vibe's own user token —
 *     never a workspace or Mistral Code key),
 *   - the Team plan is refused (organisation-managed deployments are out of
 *     scope),
 *   - pay-as-you-go is LITERALLY off. A budget view that is absent or
 *     malformed is not evidence that pay-as-you-go is off, so the request is
 *     refused before any prompt rather than risk billing past the allowance.
 *
 * Everything else — missing, malformed, unknown — fails closed. The checks
 * are pure functions over the two extension answers (`_identity/read`,
 * `_account/read`), so the test suite drives every branch without a Vibe
 * account, and the wire is asserted separately: a refused turn must contain
 * no `session/prompt`.
 *
 * Wire shapes verified against mistral-vibe 3.1.5, 3.2.1 and 3.2.2
 * (`app_server/models.py`, dumped camelCase via `by_alias=True`):
 *   status:  "ready" | "missing_key" | "unauthorized" | "unavailable"
 *   plan:    { kind: "api" | "chat" | "mistral_code", name, title? }
 *   apiKey:  { preview, scope, accessScope? } | null
 *   budget:  { usagePercentage, resetAt?, paygEnabled } | null
 */

const SUBSCRIPTION_PLAN_KIND = "chat";
const VIBE_KEY_SCOPE = "vibe";
const ORGANISATION_PLAN_TITLE = "Team";

/** The `account/read` answer, as far as the gate reads it. */
export interface AccountAnswer {
  status?: string;
  plan?: { kind?: string; name?: string; title?: string | null } | null;
  apiKey?: unknown;
  budget?: { usagePercentage?: number; resetAt?: string | null; paygEnabled?: boolean | null } | null;
}

/** The `identity/read` answer, as far as the gate reads it. */
export interface IdentityAnswer {
  id?: string;
  [key: string]: unknown;
}

/** A refusal raised by the gate: the message is for the model and the user. */
export class AllowanceRefused extends VibeAcpError {
  constructor(message: string) {
    super(message);
    this.name = "AllowanceRefused";
  }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * The identity half: an account with a non-empty id. Every Mistral account
 * reports a workspace and an organisation, personal ones included, so their
 * presence is not a managed-deployment signal — the organisation plan is
 * refused in {@link decideAllowance} instead.
 */
export function requireIdentity(identity: IdentityAnswer): void {
  if (typeof identity?.id !== "string" || identity.id.length === 0) {
    throw new AllowanceRefused(
      "vibe: Vibe's identity answer carries no identity, so the task is refused before any inference. " +
        "Sign in with `vibe --setup` on your Vibe subscription account and retry.",
    );
  }
}

/**
 * The allowance half, as data. Throws {@link AllowanceRefused} on anything
 * that is not a Vibe-allowance session on an official subscription sign-in
 * with pay-as-you-go provably off.
 */
export function decideAllowance(account: AccountAnswer): void {
  if (account.status !== "ready") {
    throw new AllowanceRefused(
      `vibe: Vibe reports the account status ${
        typeof account.status === "string" ? `\`${account.status}\`` : "as unknown"
      } for the selected model, so the task is refused before any inference. ` +
        "Vibe answers `unavailable` when the selected model's provider is not its Mistral inference " +
        "backend, when no Mistral provider is configured, or when the account read failed; " +
        "`unauthorized` and `missing_key` mean the credential was rejected or absent. " +
        "Sign in with `vibe --setup` on your Vibe subscription account and retry.",
    );
  }

  const kind = account.plan?.kind;
  if (kind !== SUBSCRIPTION_PLAN_KIND) {
    throw new AllowanceRefused(
      `vibe: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, ` +
        "but only the subscription chat plan on Vibe's official sign-in may run here. An API plan, " +
        "Mistral Code or an unknown plan draws on an allowance this tool must not touch. " +
        "Sign in with `vibe --setup` on a Vibe subscription account and retry.",
    );
  }

  if (account.plan?.title === ORGANISATION_PLAN_TITLE) {
    throw new AllowanceRefused(
      "vibe: Vibe reports the Team plan, an organisation-managed deployment. This tool supports " +
        "local, non-managed deployments only, so the task is refused.",
    );
  }

  // The credential is exactly one of two shapes: absent (Vibe's own user
  // token, what a plain `vibe --setup` sign-in reports) or a Vibe-scoped key.
  // Anything else is malformed — the credential source is unknown, so the
  // task is refused rather than assumed to be a Vibe-allowance session. This
  // includes scalars (a string, number or boolean is never a credential view)
  // and arrays: the fail-closed contract is that every unknown shape refuses.
  const apiKey = account.apiKey;
  if (apiKey !== undefined && apiKey !== null) {
    if (typeof apiKey !== "object" || Array.isArray(apiKey)) {
      throw new AllowanceRefused(
        `vibe: Vibe's account answer carries the credential as ${
          Array.isArray(apiKey) ? "an array" : `a ${typeof apiKey} value`
        }, which is not a credential view, so the task is refused — the credential source is ` +
        "unknown, and only a Vibe-scoped key (scope `vibe`) or Vibe's own user token may run here.",
      );
    }
    const scope = (apiKey as { scope?: unknown }).scope;
    if (scope !== VIBE_KEY_SCOPE) {
      const shown = typeof scope === "string" ? `\`${scope}\`` : "missing";
      throw new AllowanceRefused(
        `vibe: Vibe reports an API key with the scope ${shown}, so the task is refused. ` +
          "Only a Vibe-scoped key (scope `vibe`) — what the official `vibe --setup` sign-in stores — " +
          "or Vibe's own user token may run here; a workspace or Mistral Code key draws on another allowance.",
      );
    }
  }

  const budget = account.budget;
  if (!budget || typeof budget !== "object") {
    throw new AllowanceRefused(
      "vibe: Vibe could not confirm that pay-as-you-go is off for this account, so the task is " +
        "refused before any inference. Check the account at admin.mistral.ai, confirm pay-as-you-go " +
        "is off, then retry. The account answer carried no budget view, which is what Vibe reports " +
        "when its billing read fails or exceeds its grace period, and also when the plan has no Vibe " +
        "budget to report.",
    );
  }

  if (budget.paygEnabled !== false) {
    throw new AllowanceRefused(
      `vibe: Vibe reports ${
        budget.paygEnabled === true
          ? "pay-as-you-go is enabled"
          : "no pay-as-you-go setting"
      } on this Mistral account, so the task is refused — usage past the allowance would bill. ` +
        "Turn pay-as-you-go off for Vibe in the Mistral console and retry.",
    );
  }
}
