// The OpenCode V2 plugin entry (ARCHITECTURE §3.7, §3.8, §5).
//
// Authored against the public *Effect* plugin entry, because that is where the
// interruptible permission assertion lives: `ctx.permission.assert` returns an
// Effect, and the session runs it as a fiber it can interrupt on abort, fencing,
// disposal and session deletion (ARCHITECTURE §4.1).
//
// What it registers: the provider and its discovered models and variants, the
// `aisdk` language model, the `model.request` hook that marks the request kind and
// the effective agent, the retry veto, `session.deleted`, and a dispose that stops
// admitting requests while leaving a turn it found in flight to finish (the process
// exit hook is what ends the children such a turn left behind) — plus the two
// existing tools, `vibe` and `vibe_budget`, which keep their promise-based logic and
// are re-registered as Effect `Tool.Info`.
//
// Authorization is OpenCode's own (ARCHITECTURE §4.1): every relayed ask goes
// through `ctx.permission.assert` against the host's effective policy, which may
// publish OpenCode's own approval prompt. The plugin neither suppresses that
// prompt nor evaluates rules itself.

import { randomUUID } from "node:crypto";
import { Model, Plugin, Provider } from "@opencode/plugin/effect";
import { Cause, Effect, Exit, Fiber, Option, Schedule, Stream } from "effect";

import {
  AGENT_HEADER,
  CATALOG_TTL_MS,
  CATALOG_VERSION,
  DEFAULT_APPROVAL_MODE,
  KIND_HEADER,
  LOGIN_METHOD_ID,
  LOGIN_METHOD_LABEL,
  PACKAGE_NAME,
  PLUGIN_ID,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  ROUTE_HEADER,
  STORAGE_CATALOG,
  STORAGE_CONNECTED,
} from "./src/provider/config.ts";
import { Sessions, type Bridge, type Children, type DirectorySource, type SessionStore } from "./src/provider/sessions.ts";
import { isAgentPrompt } from "./src/provider/steering.ts";
import { McpServer } from "./src/provider/mcp-server.ts";
import { TitleRelay, type TitleEvent } from "./src/provider/titles.ts";
import { offer, type HostTool } from "./src/provider/tool-bridge.ts";
import { discover, DiscoveryOutdated, strongest, type CatalogModel, type Discovery } from "./src/provider/catalog.ts";
import { forgetRuntimeFailure, noteRuntimeFailure, placeholderModel } from "./src/provider/placeholder.ts";
import { readLimits } from "./src/provider/limits.ts";
import { locate } from "./src/provider/locate.ts";
import { VibeLanguageModel } from "./src/provider/language-model.ts";
import { endAll, register, retire } from "./src/provider/router.ts";

import { VibeAgentPool, type VibeMode, type VibePermission } from "./src/pool.ts";
import { budgetFacingText, readVibeBudget } from "./src/budget.ts";
import {
  clampTimeoutSeconds,
  modelFacingText,
  runVibeTask,
  VibeAcpError,
  VIBE_MODES,
  VIBE_PERMISSIONS,
} from "./src/vibe.ts";

const DEFAULT_MODE: VibeMode = "smart-approve";
const DEFAULT_PERMISSION: VibePermission = "ask";
const DEFAULT_TIMEOUT_SECONDS = 900;

/**
 * The process going away must end the children a reload left running.
 *
 * `Sessions.dispose` cannot tell a reload from a shutdown, and on POSIX the child is
 * spawned detached (its own process group), so nothing else in this process owns it.
 * A disposed generation registers a successor within milliseconds of a reload and ends
 * its own children when none arrives (`Sessions.expire`); this hook is the other half:
 * the host quitting normally runs it, and every child still alive is killed here.
 * Installed once per process, whichever activation loads first.
 */
const EXIT_HOOK = Symbol.for("opencode-vibe-acp.exit-hook.v1");
if (!(globalThis as Record<symbol, unknown>)[EXIT_HOOK]) {
  (globalThis as Record<symbol, unknown>)[EXIT_HOOK] = true;
  process.on("exit", () => endAll());
}

const PROVIDER = Provider.ID.make(PROVIDER_ID);

interface CatalogCache {
  readonly models: readonly CatalogModel[];
  readonly fetched: number;
  /** What the installed runtime accepts in a prompt; absent in an old cache. */
  readonly image?: boolean;
  /** The shape this plugin wrote; a cache from another shape is re-discovered. */
  readonly v?: number;
}

/**
 * Bumped whenever what a catalogue entry holds changes. A cache written by an
 * older plugin carries no limits and no default effort, and serving it would keep
 * publishing the old values for six hours.
 */

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = ctx.options as Record<string, unknown>;
      const binary = locate({ binary: stringOption(options.binary) });
      const args = argsOption(options.args);
      const env = process.env;

      // The host's storage domain is Effect-based; the session registry is plain
      // promises, so this is the one adapter between them.
      const store: SessionStore = {
        get: (key) => Effect.runPromise(ctx.storage.get(key)),
        set: (key, value) => Effect.runPromise(ctx.storage.set(key, value as never)),
        remove: (key) => Effect.runPromise(ctx.storage.remove(key)),
      };
      const directory: DirectorySource = (sessionID) =>
        Effect.runPromise(
          ctx.session
            .get({ sessionID } as never)
            .pipe(Effect.map((session) => sessionDirectory(session, sessionID))),
        );
      // This activation's identity. It is what the `model.request` hook writes, so
      // a cached language model resolves this runtime and never a disposed one.
      const generation = randomUUID();
      // OpenCode's own tools for Vibe, over a loopback MCP server (tool-bridge.ts).
      // The server must outlive this generation while a turn it left running still
      // calls tools through it (`Sessions.dispose`), so closing it is what the session
      // registry decides once it exists.
      const mcp = new McpServer();
      let closeBridge: () => Promise<void> = () => mcp.dispose();
      const bridge: Bridge = {
        open: (handler) => mcp.open(handler),
        close: (token) => mcp.close(token),
        tools: async () => offer((await Effect.runPromise(ctx.tool.list())) as unknown as ReadonlyArray<HostTool>),
        messageOf: (sessionID, callID, timeoutMs) => calls.wait(sessionID, callID, timeoutMs),
      };
      yield* Effect.addFinalizer(() => Effect.promise(() => closeBridge()));
      yield* Effect.forkScoped(
        ctx.event.subscribe({ types: ["session.tool.called"] } as never).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              const data = (event as { data?: { sessionID?: unknown; assistantMessageID?: unknown; id?: unknown } }).data;
              if (typeof data?.sessionID !== "string" || typeof data.id !== "string") return;
              if (typeof data.assistantMessageID !== "string") return;
              calls.record(data.sessionID, data.id, data.assistantMessageID);
            }),
          ),
          Effect.catchCause(() => Effect.void),
        ),
      );
      // Vibe's subagents, mirrored as child sessions of the session that spawned them.
      const children: Children = {
        create: async (input) => {
          const created = await Effect.runPromise(
            ctx.session.create({
              parentID: input.parentSessionID,
              title: input.title,
              agent: input.agent,
              model: { providerID: PROVIDER_ID, id: input.model },
              location: { directory: input.directory },
            } as never),
          );
          const id = (created as { id?: unknown }).id;
          if (typeof id !== "string") throw new Error("vibe: the host created a child session without an id");
          return id;
        },
        prompt: async (sessionID, text) => {
          await Effect.runPromise(ctx.session.prompt({ sessionID, text } as never));
        },
      };
      // Opt-in diagnostics: lifecycle notes (ids, reasons, outcomes; never content)
      // on stderr, which OpenCode's server log captures.
      const note = env.VIBE_AGENT_DEBUG
        ? (event: string, data?: Record<string, unknown>) => console.error(`[vibe-agent] ${event} ${JSON.stringify(data ?? {})}`)
        : undefined;
      // Vibe's own session titles, handed to OpenCode instead of a second model (titles.ts).
      const titles = new TitleRelay({
        get: async (sessionID) => {
          const session = await Effect.runPromise(ctx.session.get({ sessionID } as never));
          const title = (session as { title?: unknown }).title;
          return typeof title === "string" ? title : undefined;
        },
        set: async (sessionID, title) => {
          await Effect.runPromise(ctx.session.update({ sessionID, title } as never));
        },
      }, note);
      const sessions = new Sessions({
        bridge,
        children,
        titles: (sessionID, title) => void titles.offer(sessionID, title),
        launcher: { binary, ...(args ? { args } : {}), env },
        store,
        ...(note ? { note } : {}),
        directory,
        // The public Effect assertion: the session owns the fiber that runs it.
        assert: (input) => ctx.permission.assert(input as never),
      });
      register(generation, sessions);
      // From here on the bridge closes when the registry says so: at once when no turn
      // is running, and when the last one it left running ends.
      closeBridge = () => sessions.closeBridge(() => mcp.dispose());
      // A steering message is read only before the next model call, and one Vibe
      // turn is the whole agent run: the registry ends that run so the message can
      // arrive, then the next step starts with it. A cancelled turn is a normal
      // stop, never an error (sessions.ts, `steer`).
      //
      // The prompt hook runs for every user prompt, including one submitted while a
      // turn is running, and its `delivery` says whether OpenCode reads it mid-turn.
      // The map keeps the prompts that are still undelivered, so the user can move
      // one from queue to steer afterwards: that emits no second prompt hook.
      const pendingByUser = new Map<string, string>();
      yield* ctx.session.hook("prompt", (event) =>
        Effect.sync(() => {
          if (isAgentPrompt(event.metadata)) return;
          pendingByUser.set(event.messageID, event.sessionID);
          if (event.delivery === "steer") sessions.steer(event.sessionID);
        }),
      );
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.inbox.delivery.changed",
              "session.inbox.delivered",
              "session.inbox.cancelled",
              "session.deleted",
            ],
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                const data = (event as { data?: { inboxID?: unknown; sessionID?: unknown; delivery?: unknown } }).data;
                if (event.type === "session.deleted") {
                  for (const [inboxID, sessionID] of pendingByUser) {
                    if (sessionID === data?.sessionID) pendingByUser.delete(inboxID);
                  }
                  return;
                }
                if (typeof data?.inboxID !== "string") return;
                const sessionID = pendingByUser.get(data.inboxID);
                if (sessionID === undefined) return;
                if (event.type !== "session.inbox.delivery.changed") {
                  pendingByUser.delete(data.inboxID);
                  return;
                }
                if (data.delivery === "steer") sessions.steer(sessionID);
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      );
      // Registered here, before anything else can fail: an activation that dies
      // during the rest of setup must not leave its runtime in the router.
      const discovery = new AbortController();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          discovery.abort();
          // Before the runtime goes: a request that arrives between these two lines
          // must route nowhere rather than to a runtime that is being disposed.
          retire(generation, sessions);
          await sessions.dispose();
        }),
      );

      const cached = yield* Effect.promise(() => readCache(ctx));
      // No runtime at all: instead of a provider with no models — which drops out
      // of the picker and looks uninstalled — publish one model whose reply is the
      // install command (placeholder.ts). A found runtime is never overridden by a
      // cache entry that happens to be missing.
      if (!binary) noteRuntimeFailure({ kind: "missing" });
      const placeholder = placeholderModel();
      let catalog: CatalogModel[] = placeholder ? [placeholder] : [...(cached?.models ?? [])];
      // What this runtime accepts, as its own `initialize` reported it. A cache
      // written before the flag existed is text-only until discovery runs again.
      let image = placeholder ? false : cached?.image === true;
      yield* ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(PROVIDER),
            name: PROVIDER_NAME,
            activation: "auto",
            package: PROVIDER_PACKAGE,
          } as never,
          models: catalog.map((model) => modelInfo(model, image)) as never,
        });
      });

      // The provider's integration: Vibe signs in through its own store, never
      // through a key OpenCode holds, so the one method is an external sign-in.
      // Without it, clients offer a generic API-key form for the provider and
      // treat it as unconnected (OpenChamber then hides its model list).
      yield* ctx.integration.transform((editor) => {
        editor.update(PROVIDER_ID, (integration) => {
          integration.name = PROVIDER_NAME;
        });
        editor.method.update({
          integrationID: PROVIDER_ID,
          method: { id: LOGIN_METHOD_ID, type: "external", label: LOGIN_METHOD_LABEL },
        });
      });

      // An integration with no connection makes the provider inactive. The Vibe
      // login is connected once, on the first activation that finds none; a
      // connection the user removes afterwards stays removed (the flag), and the
      // method above connects it again.
      yield* Effect.forkScoped(connectOnce(ctx));

      yield* ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME) return Effect.void;
          event.sdk = { languageModel: (modelID: string) => new VibeLanguageModel(modelID) };
          return Effect.void;
        },
        { providerID: PROVIDER_ID },
      );

      // The public handoff: the kind, the effective agent and this generation's id
      // travel as provider-scoped headers. The session id is core's own (§3.3).
      yield* ctx.session.hook("model.request", modelRequest(generation), { providerID: PROVIDER_ID });

      // A first title is cut from the first message, so OpenCode does not ask Vibe
      // for it; Vibe's own title replaces it when the turn ends (titles.ts).
      yield* ctx.session.hook("title", titleHook(titles), { providerID: PROVIDER_ID });

      // Vibe's own runtime owns retries; replaying a whole turn here could repeat
      // an effect whose result never arrived (§3.5).
      yield* ctx.session.hook("retry", vetRetry(), { providerID: PROVIDER_ID });

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: ["session.deleted"] })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: { sessionID?: string } }).data;
                if (!data?.sessionID) return;
                titles.forget(data.sessionID);
                await sessions.stop(data.sessionID, "session deleted");
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      );

      // A refresh that starts after teardown must not spawn a child, so the
      // controller is aborted by the finalizer above (which also joins it).
      const refresh = Effect.gen(function* () {
        if (!binary) return;
        // Discovery's refusals are read as values: a runtime that is merely too old
        // is a case the provider answers with a model, not a failure of activation.
        const outcome = yield* Effect.promise(async () => {
          try {
            const value = await discover({
              command: binary,
              ...(args ? { args: [...args] } : {}),
              env,
              limits: readLimits({ env }),
              signal: discovery.signal,
            });
            return { ok: true as const, value };
          } catch (error) {
            return { ok: false as const, error };
          }
        });
        if (!outcome.ok) {
          if (!(outcome.error instanceof DiscoveryOutdated)) return;
          // Publish the one model that names the upgrade, and drop the cache so a
          // later activation looks again instead of serving a list this runtime
          // cannot run.
          noteRuntimeFailure({ kind: "outdated", version: outcome.error.version });
          const only = placeholderModel();
          const models = only ? [only] : [];
          const changed = JSON.stringify(models) !== JSON.stringify(catalog);
          catalog = models;
          image = false;
          // Publish before the cache is touched: a failed removal must not cost the
          // one model that tells the user what to do.
          if (changed) yield* ctx.provider.reload();
          yield* ctx.storage.remove(STORAGE_CATALOG);
          return;
        }
        forgetRuntimeFailure();
        const discovered: Discovery = outcome.value;
        // A successful discovery ALWAYS rewrites the cache with a fresh
        // `fetched`, even when the content is unchanged: without that, a cache
        // past the TTL whose content never changes would re-discover on every
        // activation, forever. Only a CONTENT change republishes the catalogue,
        // so the provider reloads then — a timestamp refresh publishes nothing.
        const update = catalogUpdate(discovered, { models: catalog, image }, Date.now());
        if (!update) return;
        catalog = [...update.entry.models];
        image = update.entry.image;
        yield* ctx.storage.set(STORAGE_CATALOG, update.entry as never);
        if (update.reload) yield* ctx.provider.reload();
      }).pipe(Effect.catchCause(() => Effect.void));
      // Only a missing or stale cache is refreshed; a fresh one is served as is.
      if (!cached || Date.now() - cached.fetched > CATALOG_TTL_MS) yield* Effect.forkScoped(refresh);

      // The two pre-existing tools, re-registered on the Effect entry. Their logic
      // is unchanged (promise-based); only the registration and the effect bridge
      // are new. The shared pool is torn down with the rest of the activation.
      const command = stringOption(options.command) ?? stringOption(process.env.VIBE_ACP_BIN);
      const pool = new VibeAgentPool({
        command,
        maxProcesses: typeof options.maxProcesses === "number" ? options.maxProcesses : undefined,
        idleMs: typeof options.idleMs === "number" ? options.idleMs : undefined,
      });
      yield* ctx.tool.transform((editor) => {
        editor.add(vibeTool(ctx, pool) as never);
        editor.add(vibeBudgetTool(command) as never);
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => pool.disposeAll()));
    }).pipe(Effect.orDie),
});

// --------------------------------------------------------------------------- provider

/**
 * The assistant message each tool call was recorded under, from the host's
 * `session.tool.called` events, for the tool bridge: a bridged tool runs with the
 * message its call belongs to. Bounded: only recent calls are ever looked up.
 */
export class CallMessages {
  private readonly known = new Map<string, string>();
  private readonly waiting = new Map<string, Set<(messageID: string) => void>>();

  private readonly limit: number;

  constructor(limit = 1_000) {
    this.limit = limit;
  }

  record(sessionID: string, callID: string, messageID: string): void {
    const key = `${sessionID}\u0000${callID}`;
    this.known.delete(key);
    this.known.set(key, messageID);
    while (this.known.size > this.limit) {
      const oldest = this.known.keys().next().value;
      if (oldest === undefined) break;
      this.known.delete(oldest);
    }
    const waiters = this.waiting.get(key);
    if (!waiters) return;
    this.waiting.delete(key);
    for (const resolve of waiters) resolve(messageID);
  }

  wait(sessionID: string, callID: string, timeoutMs: number): Promise<string | undefined> {
    const key = `${sessionID}\u0000${callID}`;
    const known = this.known.get(key);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise((resolve) => {
      const waiters = this.waiting.get(key) ?? new Set();
      const done = (messageID: string | undefined) => {
        clearTimeout(timer);
        waiters.delete(settle);
        if (waiters.size === 0 && this.waiting.get(key) === waiters) this.waiting.delete(key);
        resolve(messageID);
      };
      const settle = (messageID: string) => done(messageID);
      const timer = setTimeout(() => done(undefined), timeoutMs);
      waiters.add(settle);
      this.waiting.set(key, waiters);
    });
  }
}

/** Process-wide: one server activates the plugin once per directory, and every one would race. */
const CONNECTING = Symbol.for("opencode-vibe-acp.connect-once.v1");

/**
 * The call table is process-wide too: a bridge that outlives its generation
 * (`Sessions.dispose`) still answers calls, and the `session.tool.called` events that
 * name their message are recorded by whichever generation is current. One table, so
 * the old bridge's waiter and the new generation's recorder meet.
 *
 * Every table kept on `globalThis` carries a `.vN` suffix: a plugin *upgrade* leaves the
 * old instance in place in a process that never restarts, so bump the suffix whenever
 * the stored shape changes and let the new code build its own.
 */
const CALLS = Symbol.for("opencode-vibe-acp.call-messages.v1");
const calls: CallMessages = ((globalThis as Record<symbol, unknown>)[CALLS] ??= new CallMessages()) as CallMessages;

/**
 * Connects the Vibe login the first time the plugin runs. The integration's
 * method is registered by a transform that the host applies after setup, so the
 * lookup is retried for a few seconds; nothing is recorded until it succeeds, so a
 * failed attempt is retried on the next activation.
 *
 * Every activation of one server (one per directory, and again on each reload)
 * would otherwise race to connect: one attempt per process, and a random start
 * delay so two servers starting together do not both find no connection. The host
 * lets a plugin create a connection but not remove one, so a duplicate could only
 * be removed by hand.
 */
export function connectOnce(ctx: Plugin.Context): Effect.Effect<void> {
  const integrationID = PROVIDER_ID as never;
  const shared = globalThis as { [CONNECTING]?: boolean };
  const attempt = Effect.gen(function* () {
    if ((yield* ctx.storage.get(STORAGE_CONNECTED)) === true) return;
    const info = yield* ctx.integration.get({ integrationID });
    if (!info.data.methods.some((method) => "id" in method && method.id === LOGIN_METHOD_ID)) {
      return yield* Effect.fail(new Error("vibe: the login method is not registered yet"));
    }
    if (info.data.connections.length === 0) {
      yield* ctx.integration.connect.external({ integrationID, methodID: LOGIN_METHOD_ID as never, label: "Vibe login" });
    }
    yield* ctx.storage.set(STORAGE_CONNECTED, true as never);
  });
  return Effect.suspend(() => {
    if (shared[CONNECTING]) return Effect.void;
    shared[CONNECTING] = true;
    return Effect.sleep(`${Math.floor(Math.random() * 2_000)} millis`).pipe(
      Effect.andThen(attempt),
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      // A failed attempt (or one cut short by a reload) lets the next activation try.
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (!Exit.isSuccess(exit)) shared[CONNECTING] = false;
        }),
      ),
      Effect.catchCause(() => Effect.void),
    );
  });
}

/**
 * The `model.request` handoff (ARCHITECTURE §3.3): the request kind, so a title,
 * compaction or generate request can be refused with a clear error, the effective
 * agent, which the permission relay asserts with, and the live generation, which is
 * what a cached language model routes by. Nothing else is carried and nothing is
 * stored: the session id is core's own header.
 */
export function modelRequest(generation: string): (event: ModelRequestEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.headers[KIND_HEADER] = event.kind;
      event.headers[AGENT_HEADER] = event.agent;
      event.headers[ROUTE_HEADER] = generation;
    });
}

/** The `title` hook: a provisional title from the first message (`titles.ts`). */
export function titleHook(titles: TitleRelay): (event: TitleEvent) => Effect.Effect<void> {
  return (event) => Effect.sync(() => titles.hook(event));
}

/** The retry veto: a Vibe turn is never replayed by the host (ARCHITECTURE §3.5). */
export function vetRetry(): (event: { decision: { retry: boolean; delay?: number } }) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.decision = { retry: false };
    });
}

/** The fields of the public `model.request` hook this plugin reads. */
export interface ModelRequestEvent {
  readonly sessionID: string;
  readonly agent: string;
  readonly kind: string;
  readonly headers: Record<string, string>;
}

/**
 * The session's own directory: the child's cwd and the resource base for every
 * relayed path (ARCHITECTURE §3.1). Anything else — no location, or not a string — is
 * a refusal, never a fallback to this process's cwd.
 */
export function sessionDirectory(session: unknown, sessionID: string): string {
  const location = (session as { readonly location?: { readonly directory?: unknown } } | undefined)?.location;
  const directory = location?.directory;
  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error(`vibe-agent: the session ${sessionID} has no location directory, so the request is refused`);
  }
  return directory;
}

export function modelInfo(model: CatalogModel, image = false): Model.Info {
  const defaults = Model.Info.default(PROVIDER, Model.ID.make(model.id));
  const effort = strongest(model.thinking);
  return {
    ...defaults,
    name: model.name,
    // What a prompt may carry is never assumed, and never decided by one answer:
    // the runtime must advertise that it takes image blocks *and* the catalogue must
    // not say this model cannot, which `zai-glm-5-3` does while its runtime does
    // accept them (ARCHITECTURE §3.2). A catalogue silent about the model leaves the
    // runtime's answer standing, because inventing a restriction is as wrong as
    // inventing support.
    capabilities: {
      ...defaults.capabilities,
      tools: true,
      input: image && model.vision !== false ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    // ACP publishes no window, so this is either the catalogue's
    // `max_context_length` or OpenCode's own default when it establishes none.
    // `usage_update.size` is Vibe's compaction budget, never used here (§3.6).
    // Vibe publishes no output cap either: generation is its own, and the default
    // stands rather than a zero that would read as "no output at all".
    limit: { context: model.context ?? defaults.limit.context, output: defaults.limit.output },
    variants: model.thinking.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thinking: level },
    })),
    // The model's own settings are what OpenCode's `Default` variant resolves to
    // (it selects no variant), so the strongest advertised effort goes here: a
    // model that advertises `off`/`low`/`high`/`max` defaults to `max`, and one
    // that stops at `high` defaults to `high`. An explicit variant, an OMO agent's
    // `variant` and the approval policy (§4.4) all override it, because they are
    // merged over these settings.
    settings: {
      mode: DEFAULT_APPROVAL_MODE,
      ...(effort === undefined ? {} : { thinking: effort }),
    },
  } as never;
}

/**
 * What a successful discovery publishes to the catalogue cache, and whether the
 * provider must republish its models. The cache ALWAYS gets a fresh `fetched`
 * (the argument) so a stale, content-unchanged catalogue stops re-discovering
 * on every activation; `reload` is true only when the content actually changed,
 * because that is the only case where the published models differ from what the
 * provider already serves. An empty discovery publishes nothing (`undefined`):
 * it is not a catalogue, and re-discovery is what proves one.
 */
export function catalogUpdate(
  discovery: Discovery,
  current: { models: readonly CatalogModel[]; image: boolean },
  now: number,
  version: number = CATALOG_VERSION,
): { entry: CatalogCache & { image: boolean }; reload: boolean } | undefined {
  if (!Array.isArray(discovery.models) || discovery.models.length === 0) return undefined;
  const entry: CatalogCache & { image: boolean } = {
    models: [...discovery.models],
    image: discovery.image,
    fetched: now,
    v: version,
  };
  return { entry, reload: JSON.stringify([discovery.models, discovery.image]) !== JSON.stringify([current.models, current.image]) };
}

async function readCache(ctx: Plugin.Context): Promise<CatalogCache | undefined> {
  const value = (await Effect.runPromise(ctx.storage.get(STORAGE_CATALOG))) as CatalogCache | undefined;
  if (!value || !Array.isArray(value.models) || value.v !== CATALOG_VERSION) return undefined;
  return { models: value.models, fetched: typeof value.fetched === "number" ? value.fetched : 0, image: value.image === true };
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function argsOption(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const args = value.filter((entry): entry is string => typeof entry === "string");
  return args.length > 0 ? args : undefined;
}

// ----------------------------------------------------------------------------- tools

interface VibeToolInput {
  prompt: string;
  cwd?: string;
  mode?: VibeMode;
  permission?: VibePermission;
  timeoutSeconds?: number;
}

/**
 * The `vibe` tool: delegate a self-contained coding task to Mistral Vibe's own
 * agent over ACP. Vibe runs its own tool loop in the given directory and this
 * returns its final message plus token counts, which are Vibe's, not this
 * session's.
 *
 * Behavior outside `mode` and `permission` is governed by Vibe's own config
 * (`~/.vibe/config.toml`): its tool allowlists, bash rules, `outside_workdir`,
 * trusted folders. See the README for the layering and the deny-isn't-read-only
 * trap.
 */
const TOOL_DESCRIPTION = `Delegate a self-contained coding task to Mistral Vibe's agent (vibe-acp, ACP).
Vibe runs its own agent loop with its own tools in the working directory and returns its final
message, the tool calls it made, the files it touched, and its token counts (billed to the Vibe
allowance, not this session).

The prompt must be self-contained: Vibe cannot see this conversation. State the goal, the files or
directories involved, and what counts as done.

mode: Vibe's approval policy for this run — ask / accept-edits / smart-approve / auto-approve.
It decides which actions Vibe runs without sending a permission request. smart-approve lets a
classifier run calls it judges safe and holds back risky ones; auto-approve is for disposable
environments only.

permission: how Vibe's permission requests are answered — ask (default; shown as a normal
permission prompt: approve once / always / reject), approve (no prompt), deny (refuse every
request). What is approved is the action Vibe named (its tool title, wildcard characters
stripped, so a saved rule cannot match more than the user saw). Two scopes to know: the grant
sent to Vibe is the session-scoped one (never the permanent one that rewrites
~/.vibe/config.toml), while OpenCode's "always" additionally saves the exact action pattern
as a durable project-level allow rule (review or remove it in the permission settings). deny
only refuses requests; it does NOT make the session read-only, because Vibe's own policy may
still act without asking. Use OS-level isolation for hard boundaries. An unanswered prompt is
auto-cancelled after 15 minutes. If a request is rejected WITH a reason (a deny rule, or typed
feedback), the Vibe turn ends and the reason comes back to you as the result (stopReason
"permission_rejected") — take it into account and act on it. A plain rejection only cancels
that one request; Vibe may continue its own way.

Anything not covered by mode/permission (bash allow/deny lists, outside_workdir, trusted folders,
model) comes from ~/.vibe/config.toml.

Returns: the final message plus a structured summary (tool count, files touched, applied mode,
usage, duration), and a stopReason ("end_turn" / "cancelled" / "permission_rejected"). Failures
are not a stopReason: they surface as tool errors with an actionable message.
The final text is capped at 60k characters; a truncation flag is set when it is.`;

const BUDGET_TOOL_DESCRIPTION = `Read the monthly Mistral Vibe Code allowance: the plan name, how much of the allowance is used
(percentage and initial budget), the reset date, and whether pay-as-you-go overflow is on.

Use this when the user asks how much Vibe budget is left, why a vibe run failed with "Vibe budget
exhausted", or whether they should hold work for the next reset. Read-only: one billing lookup, no
tokens spent, no config changes. Vibe's own sign-in is used; nothing is written.`;

const VIBE_INPUT = {
  type: "object" as const,
  additionalProperties: false,
  properties: {
    prompt: {
      type: "string" as const,
      description:
        "The task to hand to Vibe. Be self-contained: Vibe starts with no view of this " +
        "conversation, so state the goal, the files or directories involved, and what " +
        "counts as done.",
    },
    cwd: {
      type: "string" as const,
      description: "Working directory for the Vibe session. Defaults to the current session's directory.",
    },
    mode: {
      type: "string" as const,
      enum: [...VIBE_MODES],
      description:
        `Vibe approval policy for the run: ask, accept-edits, smart-approve (default) or ` +
        `auto-approve. Determines which actions generate permission requests at all.`,
    },
    permission: {
      type: "string" as const,
      enum: [...VIBE_PERMISSIONS],
      description:
        `How Vibe's permission requests are answered: ask (default, shown in the normal ` +
        `permission UI), approve (no prompt) or deny (refuse every request — does not make ` +
        `the session read-only).`,
    },
    timeoutSeconds: {
      type: "number" as const,
      minimum: 5,
      maximum: 3600,
      description: `Turn budget in seconds (5-3600, default ${DEFAULT_TIMEOUT_SECONDS}).`,
    },
  },
  required: ["prompt"],
};

type ToolContext = {
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  readonly progress: (update: Record<string, unknown>) => Effect.Effect<void>;
  readonly cancel?: Effect.Effect<void>;
  readonly codemode?: boolean;
  readonly automation?: { readonly id: string };
};

/** The promise-shaped ctx the promise-based tool helpers take, adapted from the Effect entry. */
interface ToolHost {
  readonly location: { readonly directory: string };
  readonly session: { readonly get: (input: { sessionID: string }) => Promise<unknown> };
  readonly permission: { readonly assert: (input: Record<string, unknown>) => Promise<void> };
  /**
   * The host's own assertion, still an Effect: the `vibe` tool runs it in a fiber
   * of its own scope so a cancellation can interrupt and join it (the promise
   * form above would be a fire-and-forget `runPromise` that outlives the call).
   */
  readonly permissionEffect: { readonly assert: (input: Record<string, unknown>) => Effect.Effect<void, unknown> };
}

/**
 * The two pre-existing tools are promise-based, but this Effect entry's
 * `ctx.session.get` and `ctx.permission.assert` return Effects. This adapter is
 * the one bridge between them; the helpers (and their tests) stay promise-shaped.
 * The raw assertion is also exposed, because the tool must be able to interrupt
 * it — a `runPromise` cannot be, so a cancelled call would leave it live.
 */
function toolHost(ctx: Plugin.Context): ToolHost {
  return {
    location: { directory: ctx.location.directory },
    session: { get: (input) => Effect.runPromise(ctx.session.get(input as never)) },
    permission: { assert: (input) => Effect.runPromise(ctx.permission.assert(input as never)) },
    permissionEffect: { assert: (input) => ctx.permission.assert(input as never) },
  };
}

/** Builds the `vibe` tool on the Effect entry. */
function vibeTool(ctx: Plugin.Context, pool: VibeAgentPool) {
  const host = toolHost(ctx);
  return {
    name: "vibe",
    description: TOOL_DESCRIPTION,
    input: VIBE_INPUT,
    options: { codemode: true },
    execute: (rawInput: unknown, context: ToolContext) =>
      Effect.gen(function* () {
        // The Effect tool context has no AbortSignal; the controller is aborted
        // from a finalizer, so an interrupted call cancels the run the same way a
        // user stop did before.
        const abort = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()));
        // Every host assertion the run forks, by fiber. A cancelled call must not
        // leave a live assertion: the finalizer interrupts AND joins them, so a
        // late "always" answer can no longer commit a saved allow-rule after the
        // call is gone (the assertion input carries `save`, which is why this
        // matters). This is the tool-path twin of the session's `live.fibers`.
        const assertFibers = new Set<Fiber.Fiber<void, unknown>>();
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            if (assertFibers.size === 0) return;
            yield* Fiber.interruptAll(assertFibers);
            assertFibers.clear();
          }),
        );
        const input = rawInput as VibeToolInput;
        if (typeof input?.prompt !== "string" || !input.prompt.trim()) {
          throw new VibeAcpError("vibe: prompt is required and must be a non-empty string.");
        }
        const permission = (input.permission as VibePermission | undefined) ?? DEFAULT_PERMISSION;
        if (permission === "ask" && context.automation) {
          // Nobody is present in an automation: an "ask" prompt can never be
          // answered, and the run would hang until its timeout. Fail fast with the
          // reason instead, before any other work.
          throw new Error(
            'vibe: permission "ask" cannot be used in an automation (no one to answer). ' +
              'Use "approve" or "deny" instead.',
          );
        }
        const sessionCwd = yield* Effect.promise(() => resolveSessionCwd(host, context.sessionID, input.cwd));
        const mode = (input.mode as VibeMode | undefined) ?? DEFAULT_MODE;
        const timeoutSeconds = clampTimeoutSeconds(input.timeoutSeconds);

        const result = yield* Effect.promise(() =>
          runVibeTask({
            pool,
            cwd: sessionCwd,
            prompt: input.prompt,
            mode,
            permission,
            timeoutSeconds,
            signal: abort.signal,
            ask:
              permission === "ask"
                ? ({ title, resourceTitle, message }) =>
                    askViaPermissionInterruptible(host, context, title, resourceTitle, message, assertFibers)
                : undefined,
            onProgress: (progress) => {
              // Coalesced upstream: stage changes plus ~1/s. This callback runs in
              // the promise-based runVibeTask, outside the Effect fiber's scope, so
              // it cannot fork into the scope — it fires the update detached and
              // swallows a late failure (the call already interrupted), which would
              // otherwise surface as an unhandled error.
              Effect.runFork(
                context.progress({ status: progress.status }).pipe(Effect.catchCause(() => Effect.void)),
              );
            },
          }),
        );

        return {
          content: [{ type: "text" as const, text: modelFacingText(result) }],
          metadata: {
            complete: true,
            cwd: result.cwd,
            sessionId: result.sessionId,
            stopReason: result.stopReason,
            cancelled: result.cancelled,
            toolCount: result.toolCount,
            toolCalls: result.toolCalls,
            filesTouched: result.filesTouched,
            mode: result.mode,
            usage: result.usage,
            durationMs: result.durationMs,
            truncated: result.truncated,
            agent: result.agent,
          },
        };
      }),
  };
}

/** Builds the read-only `vibe_budget` tool on the Effect entry. */
function vibeBudgetTool(command: string | undefined) {
  return {
    name: "vibe_budget",
    description: BUDGET_TOOL_DESCRIPTION,
    input: { type: "object" as const, additionalProperties: false, properties: {} },
    options: { codemode: true },
    execute: () =>
      Effect.gen(function* () {
        const budget = yield* Effect.promise(() => readVibeBudget(command));
        return {
          content: [{ type: "text" as const, text: budgetFacingText(budget) }],
          metadata: { complete: true, budget },
        };
      }),
  };
}

/**
 * Bridge one Vibe permission request to OpenCode's permission UI.
 *
 * The mapped action is custom (`vibe`) with a resource built from Vibe's action
 * title, because Vibe's permission model does not line up with OpenCode's
 * `bash`/`edit` rules. The title is agent-controlled, so the resource must
 * encode it losslessly and wildcard-free. OpenCode's saved allow-rules are
 * pattern-matched against the resource, and "always" saves that resource as a
 * durable project rule on the OpenCode side: two distinct actions that ever
 * share a resource would let one "always" pre-approve the other, and any
 * wildcard left in the resource would let the saved rule widen past what the
 * user approved. base64url satisfies both: it is injective (distinct titles
 * give distinct resources, so nothing collides) and its alphabet (`A-Za-z0-9_-`)
 * carries no OpenCode wildcard (`*`/`?`) or slash, so a saved rule can never
 * match more than the exact action approved. Unmatched rules resolve to `ask`,
 * so the prompt UI still works. The Vibe grant the bridge selects is the
 * session-scoped one, never the permanent variant that rewrites
 * `~/.vibe/config.toml`.
 *
 * A rejection *with feedback* (a deny rule, or the user typing a reason) rejects
 * `assert` with a `Tool.Error`; that is rethrown so the run ends and the model
 * reads the reason. A plain rejection returns false, which cancels this request
 * and lets Vibe take a different approach.
 */
export function vibeResource(title: string): string {
  // Losslessly encode the FULL title (decidePermission bounded it at
  // RESOURCE_TITLE_LIMIT) and base64url-encode it: injective, so two distinct
  // titles always yield distinct resources — the old wildcard-strip was not
  // ("bash: git status" and "bash: git status ?" both stripped to one string),
  // and wildcard-free, so a saved rule can never widen. The `=` padding is
  // dropped (base64url's alphabet is otherwise `[A-Za-z0-9_-]`, no `*`/`?`/`/`),
  // and dropping it stays injective. The stable `vibe:` prefix keeps the resource
  // reading as a vibe action.
  const encoded = Buffer.from(title, "utf8").toString("base64url").replace(/=+$/, "");
  return `vibe:${encoded}`;
}

// Exported for the test suite (a fake ctx exercises the assert contract and
// the Tool.Error rethrow without a live server).
export async function askViaPermission(
  ctx: { permission: { assert: (input: Record<string, unknown>) => Promise<void> } },
  context: { sessionID: string; agent: string; messageID: string; id: string },
  title: string,
  resourceTitle: string | undefined,
  message: string,
): Promise<boolean> {
  // The resource is the FULL action name (decidePermission bounded it at
  // RESOURCE_TITLE_LIMIT), not the display-truncated title: two distinct long
  // actions that share a 240-char display prefix must not become one resource.
  const resource = vibeResource(resourceTitle ?? title);
  try {
    await ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "vibe",
      resources: [resource],
      save: [resource],
      metadata: { vibe: { title, message } },
    });
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "Tool.Error") {
      // Deny rule or rejection with feedback: the reason must reach the model.
      // Rethrow it; runVibeTask turns it into an aborted turn whose result
      // carries the text.
      throw error;
    }
    // Plain rejection or an infrastructure failure: refuse this action.
    return false;
  }
}

/**
 * The interruptible tool-path bridge. `askViaPermission` above runs
 * `assert` as a fire-and-forget `Effect.runPromise`: once called, the assertion
 * keeps running on its own and no one can interrupt it, so a *cancelled* tool
 * call could still hold a host prompt open — and, because the assertion input
 * carries `save`, a late "always" answer would commit a durable allow-rule for a
 * call that is already gone.
 *
 * This runs the same assertion as a DETACHED fiber (it must not bind to the
 * caller's scope, because `decidePermission`'s own interruptible wait is what
 * keeps the run from being killed while the prompt is pending) and registers it
 * in `fibers`. The tool's cancellation finalizer interrupts and joins the set,
 * so a cancelled call never leaves a live assertion and never commits a saved
 * grant afterward. The returned promise has the same contract as
 * `askViaPermission`'s: it resolves `true` on approval, `false` on a plain
 * rejection or a cancellation (the request is refused, Vibe takes a different
 * approach), and rethrows a `Tool.Error` (a rejection with feedback) so the run
 * ends and the model reads the reason.
 */
export function askViaPermissionInterruptible(
  host: { permissionEffect: { assert: (input: Record<string, unknown>) => Effect.Effect<void, unknown> } },
  context: { sessionID: string; agent: string; messageID: string; id: string },
  title: string,
  resourceTitle: string | undefined,
  message: string,
  fibers: Set<Fiber.Fiber<void, unknown>>,
): Promise<boolean> {
  const resource = vibeResource(resourceTitle ?? title);
  const fiber = Effect.runFork<void, unknown>(
    host.permissionEffect.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
      action: "vibe",
      resources: [resource],
      save: [resource],
      metadata: { vibe: { title, message } },
    }),
  );
  fibers.add(fiber);
  const settle = (): void => {
    fibers.delete(fiber);
  };
  return new Promise<boolean>((resolve, reject) => {
    const bridge = Fiber.await(fiber).pipe(
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit)
          ? Effect.sync(() => {
              settle();
              resolve(true);
            })
          : Effect.sync(() => {
              settle();
              const error = Option.getOrNull(Cause.findErrorOption(exit.cause));
              if (error instanceof Error && error.name === "Tool.Error") {
                // A deny rule or a rejection with feedback: the reason must reach
                // the model, so it is rethrown. Match by class name, not
                // instanceof, like the rest of the plugin.
                reject(error);
                return;
              }
              // A plain rejection, or the cancellation that interrupted the
              // assertion: refuse this request and let Vibe take a different way.
              resolve(false);
            }),
      ),
    );
    void Effect.runPromise(bridge);
  });
}

// Exported for the test suite (the branch logic — Windows rejection, `@`
// strip, relative resolution, the session-lookup fallback — is otherwise
// only reachable through a live server).
export async function resolveSessionCwd(
  ctx: {
    location: { directory: string };
    session: { get: (input: { sessionID: string }) => Promise<unknown> };
  },
  sessionID: string,
  requested: string | undefined,
): Promise<string> {
  const raw = requested?.trim();
  if (!raw) return toolSessionDirectory(ctx, sessionID);
  // Built-in tools accept a leading @; a custom tool must strip it itself.
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  if (/^[A-Za-z]:[\\/]/.test(cleaned)) {
    // A Windows drive path can never exist on POSIX; fail loudly, not with a
    // path the model cannot reason about.
    throw new VibeAcpError(
      `vibe: cwd "${cleaned}" looks like a Windows path; this plugin runs on POSIX. Use an absolute POSIX path or a path relative to the session directory.`,
    );
  }
  // A path that is not absolute resolves against the session directory, the
  // way the user would expect from the tool call.
  if (!cleaned.startsWith("/")) {
    const fallback = await toolSessionDirectory(ctx, sessionID);
    return `${fallback}/${cleaned}`;
  }
  return cleaned;
}

async function toolSessionDirectory(
  ctx: {
    location: { directory: string };
    session: { get: (input: { sessionID: string }) => Promise<unknown> };
  },
  sessionID: string,
): Promise<string> {
  try {
    const session = (await ctx.session.get({ sessionID })) as {
      location?: { directory?: string };
    } & Record<string, unknown>;
    const directory = session?.location?.directory;
    if (typeof directory === "string" && directory) return directory;
  } catch {
    // Session lookup failed; fall through to the plugin's location.
  }
  return ctx.location.directory;
}
