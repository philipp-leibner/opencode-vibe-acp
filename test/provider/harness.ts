// The test harness: a scripted fake Vibe, a real contained child, and helpers to
// drive one turn without OpenCode.
//
// Everything is deterministic: the fake agent answers from its script, the
// permission assertion is a fake Effect, and no model or network is involved.
//
// Ported from the MIT-licensed opencode-vibe-agent's `test/lib/harness.ts`,
// adapted to this plugin's `Sessions` (our Launcher takes `binary`/`args`/`env`
// and has no containment seam — POSIX group kill is the containment) and to
// Node's test runner (no bun:test).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { Effect } from "effect";

import { Sessions, type Bridge, type Children, type DirectorySource, type RunInput, type SessionStore } from "../../src/provider/sessions.ts";
import type { Assert, AssertRequest } from "../../src/provider/permission.ts";
import { make as converter, type TurnEvent } from "../../src/provider/convert.ts";
import type { SessionKind } from "../../src/provider/config.ts";

// A host that stays alive while a test file runs. The plugin waits on its children
// with unref'd timers, so a process exit is never delayed by it; a test that waits
// on a child whose exit is withheld would otherwise leave nothing that keeps the
// event loop running, and Node 22 cancels the test ("Promise resolution is still
// pending but the event loop has already resolved"). Cleared after the file's last test.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

export const AGENT = fileURLToPath(new URL("../fake/provider-agent.mjs", import.meta.url));

export interface LogEntry {
  readonly t: number;
  readonly ev: string;
  readonly [key: string]: unknown;
}

/**
 * The storage domain's failure modes, injected not simulated: a domain that
 * rejects writes, one that dies mid-turn, one whose removal also fails, and one
 * that holds a write pending.
 */
export class MemoryStorage implements SessionStore {
  readonly values = new Map<string, unknown>();
  /** Set to make every write fail, as a storage domain that rejects writes does. */
  failWrites = false;
  /** Fail every write after this many succeeded, as a domain that dies mid-turn. */
  failWritesAfter?: number;
  /** Set to make the invalidation of a write that failed fail as well. */
  failRemoves = false;
  /** Set to make every read fail, as a domain whose storage is corrupt or unreadable does. */
  failGets = false;
  /** A gate a test holds to keep a write pending, as a slow storage domain does. */
  holdSet?: () => Promise<void>;
  private writes = 0;
  async get(key: string): Promise<unknown> {
    if (this.failGets) throw new Error("the storage domain is unreadable");
    return this.values.get(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.holdSet) await this.holdSet();
    if (this.failWrites || (this.failWritesAfter !== undefined && this.writes >= this.failWritesAfter)) {
      throw new Error("the storage domain is unavailable");
    }
    this.writes += 1;
    this.values.set(key, value);
  }
  async remove(key: string): Promise<void> {
    if (this.failRemoves) throw new Error("the storage domain is unavailable");
    this.values.delete(key);
  }
}

/** What one assertion saw, so a test can inspect the exact host request. */
export interface Assertion {
  readonly input: AssertRequest;
}

/** An assertion that allows, and records the exact request it saw. */
export function allowing(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.sync(() => {
      seen.push({ input });
    });
}

/** An assertion that is registered as asked and then never answers (a pending host prompt). */
export function asking(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.suspend(() => {
      seen.push({ input });
      return Effect.never;
    });
}

/** A deny rule: a typed failure. */
export const denying: Assert = () => Effect.fail(new Error("denied by a rule"));
/** A plain rejection: a die. */
export const rejecting: Assert = () => Effect.die(new Error("the user rejected the request"));

export interface HarnessOptions {
  /** The assertion the session runs; defaults to allow. */
  readonly assert?: Assert;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly storage?: MemoryStorage;
  /** The session directory OpenCode reports; defaults to the harness cwd. */
  readonly directory?: DirectorySource;
  /** How long a cancel gets before the tree is retired. */
  readonly cancelSettleMs?: number;
  /** How long a disposed generation waits for a successor before ending its children. */
  readonly orphanGraceMs?: number;
  /** The per-model vision facts; defaults to the catalogue Vibe itself fetched. */
  readonly limits?: import("../../src/provider/limits.ts").Limits;
  /** The one budget the child's teardown shares; a test may lower it to exercise the unconfirmed path. */
  readonly teardownMs?: number;
  /** Teardown seam: withholds the child's exit until the holder releases it (tests only). */
  readonly holdChildExit?: (release: () => void) => void;
  /** The child's default control-request deadline. */
  readonly requestTimeoutMs?: number;
  /** OpenCode's own tools for Vibe. */
  readonly bridge?: Bridge;
  /** Mirrors Vibe's subagents as child sessions. */
  readonly children?: Children;
  /** Receives the titles Vibe announces. */
  readonly titles?: (sessionID: string, title: string) => void;
  readonly mirrorPollMs?: number;
  readonly mirrorIdleMs?: number;
}

export interface Harness {
  readonly dir: string;
  readonly cwd: string;
  readonly storage: MemoryStorage;
  readonly sessions: Sessions;
  readonly assertions: Assertion[];
  /** Session decisions, as the plugin's diagnostic sink would record them. */
  readonly events: Array<{ event: string; data?: Record<string, unknown> }>;
  log(): LogEntry[];
  entries(event: string): LogEntry[];
  /** The ACP prompt text of every `session/prompt` the fake received. */
  prompts(): string[];
  drive(options: DriveOptions): Promise<LanguageModelV3StreamPart[]>;
  /** Runs one turn and returns the parts it emitted, even when the turn throws. */
  settle(options: DriveOptions): Promise<Settled>;
  dispose(): Promise<void>;
}

export interface DriveOptions {
  readonly prompt: LanguageModelV3Prompt;
  readonly sessionID?: string;
  readonly kind?: SessionKind;
  readonly agent?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly mode?: "ask" | "accept-edits" | "smart-approve" | "auto-approve";
  readonly signal?: AbortSignal;
}

export function harness(script: unknown, options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "vibe-provider-"));
  const scriptPath = join(dir, "script.json");
  const logPath = join(dir, "fake.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script), "utf8");
  writeFileSync(logPath, "", "utf8");
  const cwd = options.cwd ?? join(dir, "cwd");
  mkdirSync(cwd, { recursive: true });
  const storage = options.storage ?? new MemoryStorage();
  const assertions: Assertion[] = [];
  const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
  // The user's own environment, plus the one variable the scrub must drop.
  const env: NodeJS.ProcessEnv = options.env ?? {
    ...process.env,
    MISTRAL_API_KEY: "synthetic-not-a-real-key",
  };
  // A test is hermetic about per-model vision: with no `limits` given, the model
  // takes whatever the runtime advertises (no catalogue facts), rather than reading
  // a Vibe catalogue that lives on the machine the test runs on.
  const limits = options.limits ?? { context: () => undefined, vision: () => undefined };
  const sessions = new Sessions({
    launcher: {
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      env,
      ...(options.teardownMs === undefined ? {} : { teardownMs: options.teardownMs }),
      ...(options.holdChildExit === undefined ? {} : { holdChildExit: options.holdChildExit }),
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    },
    store: storage,
    ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
    ...(options.children === undefined ? {} : { children: options.children }),
    ...(options.titles === undefined ? {} : { titles: options.titles }),
    ...(options.mirrorPollMs === undefined ? {} : { mirrorPollMs: options.mirrorPollMs }),
    ...(options.mirrorIdleMs === undefined ? {} : { mirrorIdleMs: options.mirrorIdleMs }),
    assert: options.assert ?? allowing(assertions),
    directory: options.directory ?? (async () => cwd),
    limits,
    ...(options.cancelSettleMs === undefined ? {} : { cancelSettleMs: options.cancelSettleMs }),
    ...(options.orphanGraceMs === undefined ? {} : { orphanGraceMs: options.orphanGraceMs }),
    note: (event, data) => events.push(data === undefined ? { event } : { event, data }),
  });

  const log = (): LogEntry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry);

  return {
    dir,
    cwd,
    storage,
    sessions,
    assertions,
    events,
    log,
    entries: (event) => log().filter((entry) => entry.ev === event),
    prompts: () =>
      log()
        .filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
        .map((entry) => promptText(entry.prompt)),
    drive: (drive) => driveTurn(sessions, drive),
    settle: (drive) => settleTurn(sessions, drive),
    dispose: async () => {
      await sessions.dispose();
    },
  };
}

/** What one turn settled with: its stream parts and the error, if any. */
export interface Settled {
  readonly parts: LanguageModelV3StreamPart[];
  readonly error: unknown;
}

/** Runs one turn and returns the stream parts the converter produced. */
export async function driveTurn(sessions: Sessions, options: DriveOptions): Promise<LanguageModelV3StreamPart[]> {
  const { parts, error } = await settleTurn(sessions, options);
  if (error !== undefined) throw error;
  return parts;
}

/** Runs one turn without throwing, so a failed turn's stream can be inspected. */
export async function settleTurn(sessions: Sessions, options: DriveOptions): Promise<Settled> {
  const parts: LanguageModelV3StreamPart[] = [];
  const convert = converter();
  const input: RunInput = {
    sessionID: options.sessionID ?? "session-1",
    kind: options.kind ?? "primary",
    agent: options.agent ?? "build",
    model: options.model ?? "test-model",
    ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    prompt: options.prompt,
    signal: options.signal ?? new AbortController().signal,
    emit: (event: TurnEvent) => {
      for (const part of convert(event)) parts.push(part);
    },
  };
  let error: unknown;
  try {
    await sessions.run(input);
  } catch (cause) {
    error = cause;
  }
  return { parts, error };
}

function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  return prompt.map((block) => (block as { text?: string }).text ?? "").join("\n");
}

export function userPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

export function systemPrompt(system: string, text: string): LanguageModelV3Prompt {
  return [
    { role: "system", content: system },
    { role: "user", content: [{ type: "text", text }] },
  ];
}

/** A multi-turn conversation, as OpenCode would send it on a later request. */
export function conversation(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }));
}

export function parts<T extends string>(list: readonly LanguageModelV3StreamPart[], type: T) {
  return list.filter((part) => part.type === type) as Array<Extract<LanguageModelV3StreamPart, { type: T }>>;
}

export function text(list: readonly LanguageModelV3StreamPart[]): string {
  return parts(list, "text-delta")
    .map((part) => part.delta)
    .join("");
}

export function toolCalls(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-call");
}

export function toolResults(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-result");
}

export function finish(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "finish")[0];
}

export function errors(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "error");
}

/** Waits for a condition the fake's file log can prove, or fails the test. */
export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
