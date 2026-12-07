// Model discovery: one throwaway `vibe-acp` child in an empty directory, no
// prompt ever sent. The catalogue is served from the session's
// `configOptions` (option `model`, and per-model `thinking`); context windows
// and per-model vision come from Vibe's own catalogue (src/provider/limits.ts).
//
// Design ported from the MIT-licensed opencode-vibe-agent, adapted to this
// plugin's hand-rolled ACP client: the child is a plain (non-detached)
// process, so its tree is this process alone, and the teardown proof is POSIX
// — the child is observed exited after the kill — not a Job Object query.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AcpClient } from "../acp-client.ts";
import {
  isCompatibleAgentVersion,
  parseSemver,
  MIN_AGENT_VERSION_LABEL,
  supportsImageInput,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpSessionNewResult,
} from "../protocol.ts";
import { CLIENT_INFO } from "./config.ts";
import type { Limits } from "./limits.ts";

/** One discovered model, as the provider publishes it. */
export interface CatalogModel {
  id: string;
  name: string;
  /** The thinking levels Vibe advertises for this model, ascending intensity. */
  thinking: string[];
  /** Context window in tokens, from Vibe's catalogue; absent when unknown. */
  context?: number;
  /** Whether the model takes image input, from Vibe's catalogue. */
  vision?: boolean;
}

export interface Discovery {
  models: CatalogModel[];
  /** The runtime's own `promptCapabilities.image`. */
  image: boolean;
}

export interface DiscoverInput {
  /** The launcher's binary; defaults to the `vibe-acp` on PATH. */
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /** The catalogue's windows and per-model vision; `undefined` publishes none. */
  limits?: Limits;
  /** Stops the discovery; the child is still torn down and proven gone. */
  signal?: AbortSignal;
  /** The budget for proving the child is gone after the kill. */
  teardownMs?: number;
}

/** A discovery that must not be treated as a catalogue. */
export class DiscoveryRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryRefused";
  }
}

/**
 * A runtime this plugin is too new for: it reports a version below
 * {@link MIN_AGENT_VERSION_LABEL}. Kept apart from the other refusals because the
 * caller can tell the user the exact fault and still show a model that says how to
 * upgrade, where a network or teardown failure must not replace a working catalogue.
 */
export class DiscoveryOutdated extends DiscoveryRefused {
  readonly version: string;
  constructor(version: string) {
    super(
      `vibe: discovery found agent version ${version}, which is older than ${MIN_AGENT_VERSION_LABEL}; ` +
        "no catalogue was published.",
    );
    this.name = "DiscoveryOutdated";
    this.version = version;
  }
}

/** How long discovery gets per control request. The remote catalog load on the
 *  first `model` write can be slow; this is still well under a minute. */
const DISCOVERY_TIMEOUT_MS = 60_000;
/** The budget for proving the child is gone after the kill. The client's own
 *  dispose escalates TERM→KILL over ~7.5 s; this is what follows it. */
const DEFAULT_TEARDOWN_MS = 15_000;

function option(options: readonly AcpConfigOption[], id: string): AcpConfigOption | undefined {
  return options.find((candidate) => candidate.id === id);
}

function selectValues(options: readonly AcpConfigOption[], id: string): string[] {
  const values = option(options, id)?.options?.map((entry) => entry.value) ?? [];
  return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function currentModel(options: readonly AcpConfigOption[]): string | undefined {
  const current = option(options, "model")?.currentValue;
  return typeof current === "string" ? current : undefined;
}

function optionValueName(options: readonly AcpConfigOption[], id: string, value: string): string | undefined {
  const entry = option(options, id)?.options?.find((candidate) => candidate.value === value);
  return typeof entry?.name === "string" ? entry.name : undefined;
}

/**
 * Discover the runtime's models. Throws {@link DiscoveryRefused} (or the
 * underlying error) when the catalogue cannot be trusted — including a
 * teardown the exit wait could not prove — so a failed discovery never
 * publishes a stale list as if it were the answer. An agent that advertises
 * *no* models is not a failure: it yields an empty catalogue, and the caller
 * keeps serving what it last had.
 */
export async function discover(input: DiscoverInput): Promise<Discovery> {
  const cwd = mkdtempSync(join(tmpdir(), "vibe-discover-"));
  // Detached like the provider's turn child: its own process group, so the
  // teardown kill reaches whatever the discovery child spawned, not just the root.
  const client = new AcpClient({
    command: input.command,
    args: input.args,
    cwd,
    env: input.env,
    detached: true,
  });

  const onAbort = () => {
    void client.dispose();
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });

  let failure: unknown;
  // What the user's Vibe was set to before the walk below. A `model` write in
  // Vibe 3.2.x persists to ~/.vibe/config.toml, so walking the catalogue would
  // otherwise leave the user's default pinned to whichever model came last.
  let restore: Selection | undefined;
  // Set before the first `model` write is sent: once it is, the user's config
  // may already have changed, whatever the reply was.
  let wrote = false;
  try {
    if (input.signal?.aborted) throw new DiscoveryRefused("vibe: discovery was stopped");
    const init = await client.initialize(CLIENT_INFO, { signal: input.signal, timeoutMs: DISCOVERY_TIMEOUT_MS });
    const reported = init.agentInfo?.version;
    if (!isCompatibleAgentVersion(reported)) {
      // A version we can read but that is below the floor is the one case the
      // caller can act on: it becomes the placeholder that names the upgrade.
      if (reported !== undefined && parseSemver(reported) !== null) throw new DiscoveryOutdated(reported);
      throw new DiscoveryRefused(
        `vibe: discovery found agent version ${reported ?? "unknown"}, which this plugin cannot read; ` +
          "no catalogue was published.",
      );
    }
    const opened = await client.newSession(cwd, { signal: input.signal, timeoutMs: DISCOVERY_TIMEOUT_MS });
    let options = opened.configOptions ?? [];
    const original = currentModel(options);
    if (original !== undefined) {
      restore = { sessionId: opened.sessionId, model: original, thinking: currentValue(options, "thinking") };
    }
    let models = selectValues(options, "model");
    // The first advertisement can predate the remote catalog; one write loads it.
    let loaded: AcpConfigOption[] | null | undefined;
    if (models.length > 0) {
      wrote = true;
      loaded = await client.setConfigOption(opened.sessionId, "model", models[0]!, {
        signal: input.signal,
        timeoutMs: DISCOVERY_TIMEOUT_MS,
      });
    }
    if (loaded) {
      options = loaded;
      const refreshed = selectValues(options, "model");
      if (refreshed.length > 0) models = refreshed;
    }

    const catalog: CatalogModel[] = [];
    let current = options;
    for (const id of models) {
      if (id !== currentModel(current)) {
        wrote = true;
        const response = await client.setConfigOption(opened.sessionId, "model", id, {
          signal: input.signal,
          timeoutMs: DISCOVERY_TIMEOUT_MS,
        });
        // A write's reply is the new effective snapshot only when it names the
        // requested model: Vibe's model and thinking live in shared user
        // configuration, so a snapshot for another model (or a reply that
        // carries no configOptions at all) must not be attributed to this id.
        current = response !== null && response !== undefined && currentModel(response) === id ? response : current;
      }
      // The thinking levels are published only for a snapshot that confirms
      // this model as its effective one. A reply without configOptions, or a
      // snapshot the shared configuration has already moved past, is not
      // evidence of what *this* model offers: a model whose levels cannot be
      // verified is published without variants rather than with borrowed ones.
      const thinking = current !== null && currentModel(current) === id ? selectValues(current, "thinking") : [];
      const name = optionValueName(current, "model", id) ?? id;
      const context = input.limits?.context(id);
      const vision = input.limits?.vision(id);
      catalog.push({
        id,
        name,
        thinking,
        ...(context === undefined ? {} : { context }),
        ...(vision === undefined ? {} : { vision }),
      });
    }
    // The catalogue leaves only through the teardown below: a `throw` in the
    // `finally` overrides this return, so an unproven teardown never hands one back.
    return { models: catalog, image: supportsImageInput(init) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Also after a failed walk: a write may have landed before the failure. Not
    // after an abort, which is tearing the child down already.
    if (restore && wrote && !input.signal?.aborted && !client.isExited) {
      await restoreSelection(client, restore, input.signal);
    }
    input.signal?.removeEventListener("abort", onAbort);
    await rmDirQuiet(cwd);
    const cleanup = await teardown(client, input.teardownMs ?? DEFAULT_TEARDOWN_MS);
    if (cleanup) throw failure ?? cleanup;
  }
}

/** The model and thinking level the discovery session opened with. */
interface Selection {
  sessionId: string;
  model: string;
  thinking: string | undefined;
}

function currentValue(options: readonly AcpConfigOption[], id: string): string | undefined {
  const value = option(options, id)?.currentValue;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Put the user's model, and then their thinking level, back the way discovery
 * found them. Best-effort: the catalogue is valid either way, and withholding it
 * would only make the next activation walk (and write) again. The thinking level
 * is written only when the model's restore left it different from what it was,
 * and only when the model still offers it, so a restore never writes a value the
 * user did not have.
 */
async function restoreSelection(client: AcpClient, selection: Selection, signal: AbortSignal | undefined): Promise<void> {
  try {
    const after = await client.setConfigOption(selection.sessionId, "model", selection.model, {
      signal,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
    });
    const thinking = selection.thinking;
    if (!after || thinking === undefined) return;
    if (currentValue(after, "thinking") === thinking) return;
    if (!selectValues(after, "thinking").includes(thinking)) return;
    await client.setConfigOption(selection.sessionId, "thinking", thinking, { signal, timeoutMs: DISCOVERY_TIMEOUT_MS });
  } catch {
    // Best-effort, see above.
  }
}

/**
 * The strongest level a model advertises, which is what OpenCode's `Default`
 * variant resolves to. Vibe advertises its levels in ascending intensity — the
 * runtime's order, not an alphabetical one — so the last is the strongest. A model
 * that advertises none yields `undefined`, and no default is published.
 */
export function strongest(thinking: readonly string[]): string | undefined {
  return thinking.length === 0 ? undefined : thinking[thinking.length - 1];
}

/**
 * Closes the discovery child and reports why its tree is not proven gone, or
 * `undefined` when it is. The client's own dispose already escalates to a
 * group kill and waits for the exit, so this is the confirmation: a process
 * that has not reported its exit within the budget is a teardown failure, and
 * the catalogue is withheld.
 */
async function teardown(client: AcpClient, budgetMs: number): Promise<DiscoveryRefused | undefined> {
  try {
    if (!client.isExited) await client.dispose();
  } catch (error) {
    return new DiscoveryRefused(
      `vibe: the discovery child could not be closed (${(error as Error).message?.split("\n")[0]}), ` +
        "so its tree is not proven gone.",
    );
  }
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (client.isExited) return undefined;
    if (Date.now() > deadline) {
      return new DiscoveryRefused(
        `vibe: the discovery process was still running ${budgetMs} ms after its teardown, ` +
          "so its tree is not proven gone.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function rmDirQuiet(dir: string): Promise<void> {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // The scratch dir is the OS's to reclaim; the catalogue must not die with it.
  }
}
