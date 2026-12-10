// The tool bridge: OpenCode's registered tools, offered to Vibe as MCP tools.
//
// What is offered is every tool the host has registered — MCP servers (zotero,
// vectorcraft, …), OpenChamber's tools, other plugins' tools — except:
//
// - this plugin's own `vibe` and `vibe_budget`: Vibe calling Vibe;
// - OpenCode's file and shell built-ins (`read`, `write`, `edit`, `patch`,
//   `glob`, `grep`, `shell`): Vibe has its own, and theirs carry path and command
//   permission semantics only the host's runner applies;
// - `subagent`: it runs nested tool calls through a context only the host builds.
//
// A tool is executed the way the host's runner does it — input decoded against the
// tool's own schema where this build can (see `decode`), then `execute` with the
// session, agent, assistant message and call id — minus the `execute.before`/
// `execute.after` hooks, which only the host can trigger. The permission check is the
// session's (see `sessions.ts`): every bridged call is asserted once, with the tool's
// own permission action.

import { Cause, Effect, Exit, Option, Schema, SchemaAST } from "effect";

import type { McpResult, McpTool } from "./mcp-server.ts";

/** The host's tool record, as `ctx.tool.list()` returns it (the fields read here). */
export interface HostTool {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly input: unknown;
  readonly options?: { readonly permission?: string };
  readonly execute: (input: unknown, context: HostToolContext) => Effect.Effect<HostToolResult, unknown>;
}

/** `Tool.Context`, the fields a bridged call can supply. */
export interface HostToolContext {
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  readonly progress: (update: Record<string, unknown>) => Effect.Effect<void>;
}

/** `Tool.Result`. */
export interface HostToolResult {
  readonly output?: unknown;
  readonly content?: string | ReadonlyArray<{ readonly type: string; readonly text?: string; readonly uri?: string; readonly name?: string }>;
  readonly metadata?: Record<string, unknown>;
}

/** Tools that are never offered; see the header. */
export const EXCLUDED: ReadonlySet<string> = new Set([
  "vibe",
  "vibe_budget",
  "read",
  "write",
  "edit",
  "patch",
  "glob",
  "grep",
  "shell",
  "subagent",
]);

/** One offered tool: its MCP listing and what running it needs. */
export interface Offered {
  readonly tool: HostTool;
  readonly listing: McpTool;
  /** The OpenCode permission action a call is asserted with. */
  readonly action: string;
}

/**
 * The tools to offer, from the host's registry. A tool whose input schema cannot be
 * written as JSON Schema is left out rather than offered with a guessed one.
 */
export function offer(tools: ReadonlyArray<HostTool>): Map<string, Offered> {
  const offered = new Map<string, Offered>();
  for (const tool of tools) {
    if (EXCLUDED.has(tool.id) || typeof tool.execute !== "function") continue;
    const inputSchema = jsonSchema(tool.input);
    if (inputSchema === undefined) continue;
    offered.set(tool.id, {
      tool,
      action: tool.options?.permission ?? tool.id,
      listing: { name: tool.id, description: tool.description ?? "", inputSchema },
    });
  }
  return offered;
}

/** The tool's input as JSON Schema: plain JSON Schema as is, an Effect Schema compiled. */
export function jsonSchema(input: unknown): Record<string, unknown> | undefined {
  if (!input || (typeof input !== "object" && typeof input !== "function")) return undefined;
  if (Schema.isSchema(input)) {
    try {
      const document = Schema.toJsonSchemaDocument(input);
      const schema = { ...(document.schema as Record<string, unknown>) };
      if (Object.keys(document.definitions ?? {}).length > 0) schema.$defs = document.definitions;
      return objectSchema(schema);
    } catch {
      return undefined;
    }
  }
  if ("~standard" in (input as object)) {
    // A Standard Schema without a JSON form cannot be described to the model.
    const standard = (input as { "~standard"?: { jsonSchema?: { input?: (options: unknown) => unknown } } })["~standard"];
    try {
      const described = standard?.jsonSchema?.input?.({ target: "draft-2020-12" });
      return described && typeof described === "object" ? objectSchema(described as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return objectSchema(input as Record<string, unknown>);
}

/** MCP requires an object input schema; anything else is not offered. */
function objectSchema(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  if (schema.type !== "object") return undefined;
  return schema;
}

/**
 * Decodes Vibe's arguments the way the host's runner would before `execute`, as far
 * as this build can.
 *
 * A tool's schema is built by the host's own Effect build, and its transforms and
 * checks run on that build's runtime: decoding one here either fails or yields a value
 * that drops the arguments (`webfetch` rejected every call with `Missing key at
 * ["format"]`). Such arguments reach `execute` as they were sent — and a default that
 * schema would have applied (`webfetch`'s `format`) is not applied. The tool's JSON
 * Schema — the listing Vibe is given — remains the description of what it takes.
 *
 * A schema this build made is decoded strictly: its transforms and checks do run here,
 * so invalid arguments must fail rather than fall through to `execute`.
 */
export function decode(input: unknown, value: unknown): Effect.Effect<unknown, Error> {
  if (Schema.isSchema(input)) {
    if (!ownAst(input as { ast?: unknown })) return Effect.succeed(value);
    return Schema.decodeUnknownEffect(input as Schema.Top & { DecodingServices: never })(value).pipe(
      Effect.mapError((error) => new Error(`invalid input: ${explain(error)}`)),
    ) as Effect.Effect<unknown, Error>;
  }
  if (input && typeof input === "object" && "~standard" in input) {
    const standard = (input as { "~standard": { validate: (value: unknown) => unknown } })["~standard"];
    return Effect.promise(async () => standard.validate(value)).pipe(
      Effect.flatMap((result) => {
        const issues = (result as { issues?: ReadonlyArray<{ message?: string }> }).issues;
        if (issues && issues.length > 0) {
          return Effect.fail(new Error(`invalid input: ${issues.map((issue) => issue.message).join("; ").slice(0, 500)}`));
        }
        return Effect.succeed((result as { value?: unknown }).value);
      }),
    );
  }
  // A JSON Schema tool takes the arguments as they are; the tool checks them.
  return Effect.succeed(value);
}

/**
 * Whether a schema's AST was built by this copy of Effect.
 *
 * A schema from the host's build carries the same process-wide `TypeId`, so
 * `Schema.isSchema` cannot tell the two apart; the AST is the evidence. Its `_tag` names
 * the class in `SchemaAST` (`SchemaAST.Base` does not exist in effect 4.1.0), and only
 * this build's class sits in the prototype chain of an AST it made.
 */
function ownAst(schema: { ast?: unknown }): boolean {
  const ast = schema.ast as { _tag?: unknown } | null | undefined;
  if (ast === null || typeof ast !== "object") return false;
  const cls = (SchemaAST as Record<string, unknown>)[String(ast._tag)];
  return typeof cls === "function" && ast instanceof cls;
}

/** The reason a schema refused the arguments: Effect's own parse message. */
function explain(error: unknown): string {
  const message = (error as { message?: unknown })?.message;
  return String(typeof message === "string" && message.length > 0 ? message : error).slice(0, 500);
}

/** Runs one offered tool and turns its result, or its failure, into MCP text. */
export function run(offered: Offered, args: Record<string, unknown>, context: HostToolContext): Effect.Effect<McpResult> {
  return decode(offered.tool.input, args).pipe(
    Effect.flatMap((input) => offered.tool.execute(input, context)),
    Effect.exit,
    Effect.map((exit): McpResult => {
      if (Exit.isSuccess(exit)) return { text: resultText(exit.value), isError: false };
      return { text: failureText(exit.cause), isError: true };
    }),
  );
}

/** The text of a `Tool.Result`: its content, else its output. */
export function resultText(result: HostToolResult): string {
  const content = result.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length > 0) {
    return content
      .map((part) => (part.type === "text" ? (part.text ?? "") : `[file ${part.name ?? part.uri ?? ""}]`))
      .join("\n");
  }
  if (result.output !== undefined) return typeof result.output === "string" ? result.output : JSON.stringify(result.output);
  return "";
}

function failureText(cause: Cause.Cause<unknown>): string {
  if (Cause.hasInterrupts(cause)) return "The call was cancelled.";
  const error = Option.getOrNull(Cause.findErrorOption(cause)) ?? Cause.squash(cause);
  const message = (error as { message?: unknown })?.message;
  return typeof message === "string" && message.length > 0 ? message : "The tool failed.";
}
