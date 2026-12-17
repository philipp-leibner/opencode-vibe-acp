// `LanguageModelV3` for the vibe provider (ARCHITECTURE §3.2, §3.3, §3.8).
//
// Streaming only, like claude-agent. `doStream` reads the provider-scoped headers
// the plugin's `model.request` hook wrote — the request kind, the effective agent
// and the live generation — plus the session id core sets on every request itself,
// and runs one turn on the runtime that generation owns. A request without them,
// with a kind this adapter does not serve, or with a generation no live plugin backs
// fails closed: no child is started.
//
// The generation is why this model holds no runtime of its own: OpenCode caches one
// of these per location and reuses it after a plugin reload, so a captured runtime
// would be a disposed one. It is resolved per request instead.
//
// Ported from the MIT-licensed opencode-vibe-agent.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import {
  AGENT_HEADER,
  KIND_HEADER,
  PROVIDER_ID,
  ROUTE_HEADER,
  SESSION_HEADER,
  parseKind,
  parseMode,
} from "./config.ts";
import type { RunInput, Sessions } from "./sessions.ts";
import { resolve } from "./router.ts";
import { make as converter, EMPTY_USAGE } from "./convert.ts";
import { placeholderReply } from "./placeholder.ts";
import { condenseUpstreamError } from "./redact.ts";

/**
 * Why a request cannot run although its headers are complete: the plugin that
 * served the model has been reloaded and the cached model outlived it.
 */
const NO_GENERATION =
  "vibe: no live plugin generation backs this request, because OpenCode keeps a cached Vibe model after the " +
  "plugin that served it was reloaded, and nothing was sent to Vibe: reload the location or restart OpenCode to " +
  "recover it.";

export class VibeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = PROVIDER_ID;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  readonly modelId: string;

  constructor(modelId: string) {
    this.modelId = modelId;
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error(
      "vibe: this provider streams only, so a non-streaming request is refused. Streaming primary turns and " +
        "native compaction are served by Vibe; other utility requests need their own model. Nothing was sent to Vibe.",
    );
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // A placeholder model answers where the runtime would be: its reply is the
    // command that fixes the install, and nothing reaches Vibe (placeholder.ts).
    const notice = placeholderReply(this.modelId);
    if (notice !== undefined) return { stream: noticeStream(notice) };
    const abort = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal;
    const routed = route(options.headers ?? {});
    if ("refusal" in routed) return { stream: refused(routed.refusal) };
    return { stream: this.stream(options, routed.sessions, signal, abort) };
  }

  /** One turn on the runtime the request routed to. */
  private stream(
    options: LanguageModelV3CallOptions,
    sessions: Sessions,
    signal: AbortSignal,
    abort: AbortController,
  ): ReadableStream<LanguageModelV3StreamPart> {
    const headers = options.headers ?? {};
    const settings = providerOptions(options.providerOptions?.[PROVIDER_ID]);
    const controller = new StreamController();
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (start) => {
        start.enqueue({ type: "stream-start", warnings: [] });
        const convert = converter();
        const input: RunInput = {
          sessionID: headers[SESSION_HEADER]!,
          agent: headers[AGENT_HEADER]!,
          kind: parseKind(headers[KIND_HEADER])!,
          model: this.modelId,
          ...(settings.thinking === undefined ? {} : { thinking: settings.thinking }),
          mode: parseMode(settings.mode),
          prompt: options.prompt,
          signal,
          emit: (event) => {
            if (controller.cancelled) return;
            for (const part of convert(event)) start.enqueue(part);
          },
        };
        controller.task = sessions.run(input).then(
          () => {
            if (!controller.cancelled) start.close();
          },
          (error) => {
            if (controller.cancelled) return;
            start.enqueue({ type: "error", error: readable(error) });
            start.close();
          },
        );
      },
      cancel: () => {
        controller.cancelled = true;
        abort.abort();
        return controller.task;
      },
    });
    return stream;
  }
}

/** An unreadable error from Mistral's API, shortened to one line (`condenseUpstreamError`); any other unchanged. */
export function readable(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = condenseUpstreamError(error.message);
  if (message === error.message) return error;
  const short = new Error(message, { cause: error });
  short.name = error.name;
  return short;
}

/** What one request runs on, or the reason it cannot run at all. */
type Routed = { sessions: Sessions } | { refusal: string };

/** The ingress decision: complete headers of a live generation, or a refusal. */
function route(headers: Record<string, string | undefined>): Routed {
  const refusal = refuse(headers);
  if (refusal !== undefined) return { refusal };
  const sessions = resolve(headers[ROUTE_HEADER]);
  if (sessions === undefined) return { refusal: NO_GENERATION };
  return { sessions };
}

/** Why a request carries no usable ingress, or `undefined` when it does. */
function refuse(headers: Record<string, string | undefined>): string | undefined {
  if (!headers[SESSION_HEADER]) return "vibe: the request carries no OpenCode session id, so it is refused";
  if (!parseKind(headers[KIND_HEADER])) {
    return "vibe: the request carries no valid request kind, so it is refused";
  }
  if (!headers[AGENT_HEADER]) return "vibe: the request carries no agent binding, so it is refused";
  return undefined;
}

/** A placeholder model's whole answer: one text block, then a normal finish. */
function noticeStream(text: string): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (start) => {
      start.enqueue({ type: "stream-start", warnings: [] });
      start.enqueue({ type: "text-start", id: "text-1" });
      start.enqueue({ type: "text-delta", id: "text-1", delta: text });
      start.enqueue({ type: "text-end", id: "text-1" });
      start.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: EMPTY_USAGE });
      start.close();
    },
  });
}

/** A request that never runs: one error part and one finish, then the end. */
function refused(message: string): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (start) => {
      start.enqueue({ type: "error", error: new Error(message) });
      start.enqueue(finishQuietly());
      start.close();
    },
  });
}

/**
 * The model options this provider reads, out of `providerOptions["vibe"]`:
 * `thinking` is the model variant OpenCode selected (`Model.VariantID` with
 * `settings: { thinking }`) and `mode` is the approval policy of §4.4, so both
 * are settable per OMO agent through OpenCode's model options.
 */
export function providerOptions(value: unknown): { thinking?: string; mode?: string } {
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.thinking === "string" && record.thinking.length > 0 ? { thinking: record.thinking } : {}),
    ...(typeof record.mode === "string" && record.mode.length > 0 ? { mode: record.mode } : {}),
  };
}

class StreamController {
  cancelled = false;
  task: Promise<void> = Promise.resolve();
}

function finishQuietly(): LanguageModelV3StreamPart {
  return {
    type: "finish",
    finishReason: { unified: "error", raw: "refused" },
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  };
}
