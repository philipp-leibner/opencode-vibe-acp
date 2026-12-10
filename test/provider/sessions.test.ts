// The persistent session: what a later turn delivers, what a restart reopens,
// what a lineage change restarts, what a crash leaves behind, and what one turn
// reports (ARCHITECTURE §3.1, §3.2, §3.4, §3.6).
//
// Every case is deterministic: the fake agent answers from a script, and each
// assertion is about what actually crossed the ACP wire.
//
// Ported from the MIT-licensed opencode-vibe-agent's `test/sessions.test.ts`,
// adapted to this plugin's `Sessions` (node:test, our harness, the `_`-prefixed
// gate extensions, and POSIX process-group teardown instead of a Windows Job
// Object). Each `// SKIPPED:` note marks a reference case that does not translate
// here, and why. The cases that did port were written to the reference's exact
// assertions, so a pass means OUR `sessions.ts` matches the reference on those
// paths; the assertions were not relaxed to suit a divergence.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { Effect } from "effect";

import { VibeLanguageModel } from "../../src/provider/language-model.ts";
import { register, retire } from "../../src/provider/router.ts";
import {
  AGENT_HEADER,
  KIND_HEADER,
  ROUTE_HEADER,
  SESSION_HEADER,
  STORAGE_SESSION,
} from "../../src/provider/config.ts";
import { NOTICE, transcript } from "../../src/provider/prompt.ts";
import {
  MemoryStorage,
  asking,
  conversation,
  finish,
  errors,
  harness,
  parts,
  systemPrompt,
  text,
  toolCalls,
  toolResults,
  userPrompt,
  waitFor,
  type Harness,
} from "./harness.ts";
import type { Assert } from "../../src/provider/permission.ts";

/** How many notifications of one kind the fake has sent so far. */
function count(h: Harness, kind: string): number {
  return h.entries("send").filter((entry) => entry.update === kind).length;
}

/** The session id the fake hands out first. */
const FIRST = "sess-1";

/** The `seen` value the registry would store after delivering one prompt. */
function seenOf(prompt: LanguageModelV3Prompt, count: number) {
  const users = transcript(prompt).users;
  return {
    count,
    hash: createHash("sha256").update(JSON.stringify(users.slice(0, count))).digest("hex"),
  };
}

function seeded(storage: MemoryStorage, prompt: LanguageModelV3Prompt, count = 1, id = FIRST): void {
  storage.values.set(STORAGE_SESSION + "session-1", { vibeSessionId: id, seen: seenOf(prompt, count) });
}

// ---------------------------------------------------------------------------
// delivery accounting
// ---------------------------------------------------------------------------

// A prompt Vibe answered with an error was never taken. The counts must not move, and
// the next attempt has to send that message again instead of skipping it.
test("a prompt Vibe refused is not recorded as delivered", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    {
      // -32602 is JSON-RPC rejecting the request itself, so nothing ran.
      turns: [[{ text: "a" }], [{ failPrompt: "the turn was refused", failCode: -32602 }], [{ text: "b" }]],
      // Silent, so acceptance can only come from the answer itself.
      silent: true,
    },
    { storage },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.ok(String((second.error as Error).message).includes("the turn was refused"));

  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen?: { count: number };
    messages?: number;
    inflight?: unknown;
  };
  // One message reached Vibe, the refused one did not, and no marker is left: the
  // refusal is not the ambiguous case.
  assert.equal(row.seen?.count, 1);
  assert.equal(row.messages, 1);
  assert.equal(row.inflight, undefined);

  // The next turn sends the refused message again rather than assuming it arrived.
  const third = await h.drive({ prompt: conversation("one", "two", "three") });
  assert.equal(text(third), "b");
  assert.equal(h.prompts().length, 3);
  assert.ok(h.prompts()[2]!.includes("two"));
  assert.ok(h.prompts()[2]!.includes("three"));
  await h.dispose();
});

test("an internal or application error keeps the marker, because it may follow acceptance", async () => {
  // Vibe raises these inside a turn: internal errors, rate limits, refusals. None of
  // them proves the prompt was never taken.
  for (const code of [-32603, -31005, -32000]) {
    const storage = new MemoryStorage();
    const h = harness({ turns: [[{ text: "a" }], [{ failPrompt: "it broke", failCode: code }]], silent: true }, { storage });
    await h.drive({ prompt: userPrompt("one") });
    await h.settle({ prompt: conversation("one", "two") });

    const row = storage.values.get(STORAGE_SESSION + "session-1") as {
      seen?: { count: number };
      inflight?: { count?: number };
    };
    assert.equal(row.seen?.count, 1);
    assert.equal(row.inflight?.count, 2);

    // The session is not continued on a guess: it is reopened and refused, because the
    // replay cannot show the message arrived.
    const next = await h.settle({ prompt: conversation("one", "two", "three") });
    assert.ok(String((next.error as Error).message).includes("does not contain the message"));
    assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
    assert.equal(h.prompts().length, 2);
    await h.dispose();
  }
});

test("a recovery that cannot be recorded does not run the request", async () => {
  const storage = new MemoryStorage();
  // A marker the reopened session can prove: the seed, then the follow-up it describes.
  storage.values.set(STORAGE_SESSION + "session-1", {
    vibeSessionId: FIRST,
    seen: seenOf(conversation("one", "two"), 1),
    messages: 1,
    inflight: { ...seenOf(conversation("one", "two"), 2), messages: 1 },
  });
  const users = transcript(conversation("one", "two")).users;
  const replayed = [
    { accept: transcript(conversation("one")).seed, messageId: "u1" },
    { accept: users.slice(1, 2).join("\n"), messageId: "u2" },
  ];
  const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage });

  // The recovery is proven but cannot be written: nothing may be sent on it. Every
  // write fails, so a run that ignored this error would fail on the marker instead and
  // report that, which is what the assertion below distinguishes.
  storage.failWritesAfter = 0;
  const refused = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((refused.error as Error).message).includes("recovery could not be recorded"));
  assert.deepEqual(h.prompts(), []);

  // Once storage is back the same request is admitted, which is only true because the
  // unsettled reading survived the failure.
  storage.failWritesAfter = undefined;
  const retry = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.equal(retry.error, undefined);
  assert.equal(h.prompts().length, 1);
  assert.ok(h.prompts()[0]!.includes("three"));
  assert.ok(!h.prompts()[0]!.includes("two"));
  await h.dispose();
});

test("a failed confirmation keeps the durable marker, so a restart reconciles instead of re-seeding", async () => {
  // The previous case retries on the same instance, so a rollback that lost the
  // on-disk marker would not be visible: this one recreates `Sessions` over the
  // same storage and proves the marker still reconciles. A recovery that cannot be
  // recorded must NOT invalidate the marker — it is the only recovery evidence, and
  // losing it on a write failure would re-seed the user's conversation on a restart.
  const storage = new MemoryStorage();
  storage.values.set(STORAGE_SESSION + "session-1", {
    vibeSessionId: FIRST,
    seen: seenOf(conversation("one", "two"), 1),
    messages: 1,
    inflight: { ...seenOf(conversation("one", "two"), 2), messages: 1 },
  });
  const users = transcript(conversation("one", "two")).users;
  const replayed = [
    { accept: transcript(conversation("one")).seed, messageId: "u1" },
    { accept: users.slice(1, 2).join("\n"), messageId: "u2" },
  ];
  const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage });

  // The recovery is proven but cannot be written: nothing may be sent on it, and the
  // failed write must leave the marker in place.
  storage.failWrites = true;
  const refused = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((refused.error as Error).message).includes("recovery could not be recorded"));
  assert.deepEqual(h.prompts(), []);
  await h.dispose();

  // A fresh registry over the same storage: the marker must still be there, so the
  // session is reopened and reconciled rather than re-seeded with a fresh copy.
  storage.failWrites = false;
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    vibeSessionId: string;
    inflight?: { count: number };
  };
  assert.equal(row.vibeSessionId, FIRST, "the durable marker must survive the failed write");
  assert.equal(row.inflight?.count, 2);

  const revived = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage });
  const third = await revived.settle({ prompt: conversation("one", "two", "three") });
  assert.equal(third.error, undefined);
  // Reconciled against the existing session, not re-seeded: no `session/new`.
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/new").length, 0);
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(revived.prompts().length, 1);
  assert.ok(revived.prompts()[0]!.includes("three"));
  assert.ok(!revived.prompts()[0]!.includes("two"));
  await revived.dispose();
});

test("a child that dies before any evidence leaves the marker for the replay", async () => {
  const storage = new MemoryStorage();
  // The prompt is dispatched and the runtime dies without echoing it: whether Vibe
  // took it is unknown, so nothing may be recorded either way.
  const h = harness({ turns: [[{ text: "a" }], [{ exit: 1 }]], silent: true }, { storage });
  await h.drive({ prompt: userPrompt("one") });
  await h.settle({ prompt: conversation("one", "two") });

  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen?: { count: number };
    inflight?: { count?: number };
  };
  assert.equal(row.seen?.count, 1);
  assert.equal(row.inflight?.count, 2);

  // The exit handler retires the dead child before anything else starts.
  await waitFor(() => (h.events.some((event) => event.event === "child.exited") ? true : undefined));
  // Nothing may continue on that session until `confirm` settles it against a replay,
  // and this process reads it exactly as a restarted one would.
  const next = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((next.error as Error).message).includes("does not contain the message"));
  assert.equal(h.prompts().length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  await h.dispose();
});

test("a turn Vibe still calls running is cancelled and the same prompt sent once more", async () => {
  // A child killed mid-turn leaves Vibe's own turn running, and the session it is
  // reopened in keeps reporting it as active. Nothing of the refused prompt was
  // admitted — the runtime raises before its turn starts — so the same text can be
  // sent again without duplicating a user message.
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        [{ failPrompt: "A turn is already running", failCode: -32603 }],
        [{ text: "b" }],
      ],
      silent: true,
    },
    { storage: new MemoryStorage() },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = await h.settle({ prompt: conversation("one", "two") });
  // The refused prompt is retried instead of being handed to the user as a failure.
  assert.equal(text(second.parts), "b");
  assert.equal(second.error, undefined);

  // The abandoned turn is cancelled before the retry, and the retry is the same
  // request: no new prompt text, no second attempt.
  assert.equal(h.entries("cancel").length, 1);
  assert.equal(h.prompts().length, 3);
  assert.equal(h.prompts()[2], h.prompts()[1]);
  assert.ok(h.prompts()[2]!.includes("two"));
  assert.equal(h.events.filter((event) => event.event === "turn.orphaned").length, 1);

  // The retried prompt was taken, so the turn counts as delivered: the session is
  // continued rather than reopened and refused against a replay.
  const third = await h.drive({ prompt: conversation("one", "two", "three") });
  assert.ok(third.length > 0);
  assert.equal(h.prompts().length, 4);
  assert.ok(h.prompts()[3]!.includes("three"));
  assert.ok(!h.prompts()[3]!.includes("two"));
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 0);
  await h.dispose();
});

test("Vibe 3.2.2's own refusal of a prompt while one is running is cancelled and retried the same way", async () => {
  // 3.2.2 raises `TurnAlreadyRunningError` (-31010) with new wording instead of the
  // internal error "A turn is already running". It is raised before the turn starts,
  // so the same prompt is sent again after one cancel.
  const refuse = {
    failPrompt: "A prompt is already running in this session. Wait for it to finish or cancel it, then send your message again.",
    failCode: -31010,
  };
  const h = harness(
    { turns: [[{ text: "a" }], [refuse], [refuse], [{ text: "b" }]], silent: true },
    { storage: new MemoryStorage() },
  );
  try {
    await h.drive({ prompt: userPrompt("one") });
    const second = await h.settle({ prompt: conversation("one", "two") });
    assert.equal(second.error, undefined);
    assert.equal(text(second.parts), "b");
    assert.equal(h.entries("cancel").length, 1);
    assert.equal(h.prompts().length, 4);
    assert.ok(h.prompts().slice(2).every((prompt) => prompt === h.prompts()[1]));
    assert.equal(h.events.filter((event) => event.event === "turn.orphaned").length, 1);
  } finally {
    await h.dispose();
  }
});

test("an unrelated failure with the same wording but no 3.2.2 code is not retried", async () => {
  // Only the code, or the old message, marks a refusal that admitted nothing.
  const h = harness(
    {
      turns: [[{ text: "a" }], [{ failPrompt: "A prompt is already running in this session.", failCode: -32603 }]],
      silent: true,
    },
    { storage: new MemoryStorage() },
  );
  try {
    await h.drive({ prompt: userPrompt("one") });
    const second = await h.settle({ prompt: conversation("one", "two") });
    assert.ok(second.error !== undefined);
    assert.equal(h.entries("cancel").length, 0);
    assert.equal(h.prompts().length, 2);
  } finally {
    await h.dispose();
  }
});

test("a stale turn Vibe takes a moment to wind down is retried until it lets go", async () => {
  // Live Vibe 3.1.5: the cancel is a notification, and the old turn is still
  // winding down when the retry arrives, so the first retry is refused the same
  // way. Every refusal of that kind admitted nothing, so the same prompt is sent
  // again (one cancel) until Vibe takes it.
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        [{ failPrompt: "A turn is already running", failCode: -32603 }],
        [{ failPrompt: "A turn is already running", failCode: -32603 }],
        [{ failPrompt: "A turn is already running", failCode: -32603 }],
        [{ text: "b" }],
      ],
      silent: true,
    },
    { storage: new MemoryStorage() },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.equal(second.error, undefined);
  assert.equal(text(second.parts), "b");
  assert.equal(h.entries("cancel").length, 1);
  assert.equal(h.prompts().length, 5);
  assert.ok(h.prompts().slice(2).every((prompt) => prompt === h.prompts()[1]));
  assert.equal(h.events.filter((event) => event.event === "turn.orphaned").length, 1);
  await h.dispose();
});

test("a stale turn that never lets go fails after the cancel-settle budget", async () => {
  const refuse = { failPrompt: "A turn is already running", failCode: -32603 };
  const h = harness(
    { turns: [[{ text: "a" }], ...Array.from({ length: 40 }, () => [refuse])], silent: true },
    { storage: new MemoryStorage(), cancelSettleMs: 600 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.match(String((second.error as Error | undefined)?.message), /already running/i);
  assert.equal(h.entries("cancel").length, 1);
  // Bounded: a 600 ms budget at a 200 ms cadence is a handful of retries, not 40.
  assert.ok(h.prompts().length <= 8, `retried ${h.prompts().length - 2} times`);
  await h.dispose();
});

test("a turn longer than the client's request deadline runs to its end", async () => {
  // Live Vibe 3.1.5: a provider turn that wrote a file and then kept working was cut
  // off client-side by the 30 s default request deadline ("session/prompt did not
  // answer within 21s", after the ask's pause), while Vibe kept running and refused
  // the next turn. A prompt carries no deadline: Vibe's answer, the user's stop or
  // the child's exit ends it.
  const h = harness(
    {
      turns: [
        [
          { call: { id: "c1", tool: "bash", input: { command: "npm test" } } },
          { permission: { id: "c1" } },
          { afterMs: 1_500 },
          { text: "done" },
        ],
      ],
    },
    { requestTimeoutMs: 1_000 },
  );
  const result = await h.settle({ prompt: userPrompt("run the tests") });
  assert.equal(result.error, undefined);
  assert.equal(text(result.parts), "done");
  await h.dispose();
});

// ---------------------------------------------------------------------------
// A6 persistence
// ---------------------------------------------------------------------------

test("a later turn delivers only the input it adds to the same Vibe session", async () => {
  const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] });
  await h.drive({ prompt: userPrompt("read the tests") });
  await h.drive({ prompt: conversation("read the tests", "now run them") });

  const sent = h.prompts();
  assert.equal(sent.length, 2);
  assert.ok(sent[0]!.includes("read the tests"));
  assert.ok(sent[1]!.includes("now run them"));
  // The first message is not re-sent: the agent keeps its own history.
  assert.ok(!sent[1]!.includes("read the tests"));
  // One session, one child, and the mapping is stored.
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 1);
  assert.equal(h.entries("start").length, 1);
  const row = h.storage.values.get(STORAGE_SESSION + "session-1") as {
    vibeSessionId: string;
    seen: { count: number; hash: string };
    messages: number;
    inflight?: unknown;
  };
  assert.equal(row.vibeSessionId, FIRST);
  assert.equal(row.seen.count, 2);
  assert.equal(typeof row.seen.hash, "string");
  // Two prompts reached Vibe, so its history holds two user messages.
  assert.equal(row.messages, 2);
  assert.equal(row.inflight, undefined);
  assert.deepEqual(Object.keys(row).sort(), ["messages", "seen", "vibeSessionId"]);
  await h.dispose();
});

test("the first prompt carries the system instructions and every input", async () => {
  const h = harness({ turns: [[{ text: "ok" }]] });
  await h.drive({ prompt: systemPrompt("You are the research subagent.", "find the spec") });
  const sent = h.prompts()[0]!;
  assert.ok(sent.includes("<opencode-system>"));
  assert.ok(sent.includes("You are the research subagent."));
  assert.ok(sent.includes("find the spec"));
  await h.dispose();
});

test("after a plugin restart session/load resumes with no replay and correct usage", async () => {
  const storage = new MemoryStorage();
  seeded(storage, userPrompt("one"));
  const h = harness(
    {
      // The replay and the cumulative counters arrive during the load.
      load: {
        replay: [
          { text: "replayed answer" },
          { call: { id: "r1", tool: "read_file", input: { filePath: "a" } } },
        ],
      },
      usages: [{ inputTokens: 950, outputTokens: 120 }],
      turns: [[{ usage: { promptTokens: 950, completionTokens: 120, used: 70 } }, { text: "recovered" }]],
    },
    { storage },
  );
  const result = await h.settle({ prompt: conversation("one", "two") });
  assert.equal(result.error, undefined);
  assert.equal(h.entries("recv").find((entry) => entry.method === "session/load")?.sessionId, FIRST);
  // No replay duplication.
  assert.equal(text(result.parts), "recovered");
  assert.equal(toolCalls(result.parts).length, 0);
  assert.ok(h.prompts()[0]!.includes("two"));
  assert.ok(!h.prompts()[0]!.includes("replayed answer"));
  // Per-turn usage is the difference from the baseline the load carried.
  assert.equal(finish(result.parts)!.usage.inputTokens.total, 50);
  assert.equal(finish(result.parts)!.usage.outputTokens.total, 20);
  await h.dispose();
});

test("counters that arrive after the session/load reply are still the baseline", async () => {
  const storage = new MemoryStorage();
  seeded(storage, userPrompt("one"));
  const h = harness(
    {
      load: { usageAfterReply: true },
      usages: [{ inputTokens: 950, outputTokens: 120 }],
      turns: [[{ usage: { promptTokens: 950, completionTokens: 120, used: 70 } }, { text: "ok" }]],
    },
    { storage },
  );
  const result = await h.settle({ prompt: conversation("one", "two") });
  assert.equal(result.error, undefined);
  assert.equal(finish(result.parts)!.usage.inputTokens.total, 50);
  assert.equal(finish(result.parts)!.usage.outputTokens.total, 20);
  await h.dispose();
});

test("a busy lease is reported as a clear error", async () => {
  const storage = new MemoryStorage();
  seeded(storage, userPrompt("one"));
  const h = harness({ load: { error: "HarnessSessionBusyError: session is leased" }, turns: [] }, { storage });
  const result = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((result.error as Error).message).includes("owned by another live process"));
  assert.equal(h.prompts().length, 0);
  await h.dispose();
});

test("a missing saved session is reported instead of silently replaced", async () => {
  const storage = new MemoryStorage();
  seeded(storage, userPrompt("one"), 1, "gone");
  const h = harness({ load: { error: "session not found" }, turns: [] }, { storage });
  const result = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((result.error as Error).message).includes("could not be reopened"));
  assert.equal(h.prompts().length, 0);
  await h.dispose();
});

test("prompts of one session are serialised", async () => {
  const h = harness({ turns: [[{ text: "a", afterMs: 120 }], [{ text: "b" }]] });
  const [one, two] = await Promise.all([
    h.drive({ prompt: userPrompt("one") }),
    h.drive({ prompt: conversation("one", "two") }),
  ]);
  assert.equal(text(one), "a");
  assert.equal(text(two), "b");
  // The second prompt started only after the first settled.
  const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 1);
  await h.dispose();
});

test("a request that adds no user message is refused instead of prompting an empty turn", async () => {
  const h = harness({ turns: [[{ text: "a" }, { text: "b" }]] });
  await h.drive({ prompt: userPrompt("one") });
  // The same visible history again: nothing new to deliver, and an empty prompt
  // is not a retry.
  const again = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((again.error as Error).message).includes("adds no user message"));
  assert.equal(h.prompts().length, 1);
  await h.dispose();
});

test("a mapping that cannot be stored fails the turn and leaves nothing to resume", async () => {
  // The in-flight marker is written before the prompt; the write that records the
  // delivered count is the one that fails here.
  const storage = new MemoryStorage();
  storage.failWritesAfter = 1;
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage });
  const first = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((first.error as Error).message).includes("was not stored"));
  // The stored mapping was invalidated, so a restart cannot resume a session
  // whose delivery count it never learned.
  assert.equal(storage.values.has(STORAGE_SESSION + "session-1"), false);
  // The session itself is intact: the next turn reuses it in this process.
  storage.failWritesAfter = undefined;
  const second = await h.drive({ prompt: conversation("one", "two") });
  assert.equal(text(second), "b");
  assert.equal((h.storage.values.get(STORAGE_SESSION + "session-1") as { seen: { count: number } }).seen.count, 2);
  await h.dispose();
});

test("a write and its invalidation both failing refuses the session here too", async () => {
  const storage = new MemoryStorage();
  storage.failWritesAfter = 1;
  storage.failRemoves = true;
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage });
  const first = await h.settle({ prompt: userPrompt("one") });
  const message = String((first.error as Error).message);
  assert.ok(message.includes("could not be stored"));
  assert.ok(message.includes("automatic resume is unsafe"));
  assert.ok(message.includes("fresh OpenCode session"));
  // The row still carries the marker, so the outcome is unknown exactly as it
  // would be after a restart. With storage working again this host must reach the
  // same answer: no seeded copy, no replay of messages Vibe may already have run.
  storage.failWritesAfter = undefined;
  storage.failRemoves = false;
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.ok(String((second.error as Error).message).includes("cannot be resumed"));
  assert.equal(text(second.parts), "");
  assert.equal(h.prompts().length, 1);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 1);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 0);
  await h.dispose();
});

test("a saved mapping that cannot be read is refused, not treated as absent", async () => {
  // A row exists for this session: the user's conversation already ran. A read that
  // THROWS (corrupt storage, an I/O error) is unreadable evidence, not "no mapping
  // yet", so seeding a fresh Vibe session would silently re-run the whole
  // conversation and burn allowance on a duplicate. The request must be refused
  // before any child is spawned or prompt sent.
  const storage = new MemoryStorage();
  seeded(storage, userPrompt("one"));
  storage.failGets = true;
  const h = harness({ turns: [[{ text: "a" }]] }, { storage });

  const refused = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((refused.error as Error).message).includes("could not be read"));
  // Nothing was sent: no child was started and no prompt reached the runtime.
  assert.equal(h.entries("start").length, 0);
  assert.deepEqual(h.prompts(), []);
  // The stored row is untouched: once the read works, the session resumes rather
  // than being seeded fresh.
  assert.equal((storage.values.get(STORAGE_SESSION + "session-1") as { vibeSessionId: string }).vibeSessionId, FIRST);
  await h.dispose();

  storage.failGets = false;
  const revived = harness({ turns: [[{ text: "b" }]] }, { storage });
  const resumed = await revived.settle({ prompt: conversation("one", "two") });
  assert.equal(resumed.error, undefined);
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/new").length, 0);
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.ok(revived.prompts()[0]!.includes("two"));
  await revived.dispose();
});

test("a session reopened in a fresh child cancels a turn a previous child left running", async () => {
  // Live Vibe 3.2.2 with the desktop app's shared `vibe-app-server`: killing the child
  // mid-turn leaves the turn running there, and the next prompt silently waits for it.
  // The cancel goes out after the load and before the prompt, so it cannot cancel it.
  const storage = new MemoryStorage();
  const h = harness({ turns: [[{ text: "a" }]] }, { storage });
  await h.drive({ prompt: userPrompt("one") });
  await h.dispose();

  const revived = harness({ turns: [[{ text: "b" }]] }, { storage });
  try {
    const resumed = await revived.settle({ prompt: conversation("one", "two") });
    assert.equal(resumed.error, undefined);
    assert.equal(text(resumed.parts), "b");
    const order = revived
      .log()
      .filter((entry) => entry.ev === "cancel" || (entry.ev === "recv" && (entry.method === "session/load" || entry.method === "session/prompt")))
      .map((entry) => (entry.ev === "cancel" ? "cancel" : entry.method));
    assert.deepEqual(order, ["session/load", "cancel", "session/prompt"]);
    assert.equal(revived.events.filter((event) => event.event === "session.orphan_cancelled").length, 1);
  } finally {
    await revived.dispose();
  }
});

test("a session reused on its own child sends no cancel before the prompt", async () => {
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage: new MemoryStorage() });
  try {
    await h.drive({ prompt: userPrompt("one") });
    await h.drive({ prompt: conversation("one", "two") });
    assert.equal(h.entries("cancel").length, 0);
    assert.equal(h.events.filter((event) => event.event === "session.orphan_cancelled").length, 0);
  } finally {
    await h.dispose();
  }
});

// ---------------------------------------------------------------------------
// an unsafe mapping
// ---------------------------------------------------------------------------

test("a stale saved row is never reloaded after its write and invalidation both failed", async () => {
  const storage = new MemoryStorage();
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] }, { storage });
  await h.drive({ prompt: userPrompt("one") });
  assert.equal((storage.values.get(STORAGE_SESSION + "session-1") as { seen: { count: number } }).seen.count, 1);
  // Turn two is delivered, but its count cannot be stored and the old row stays.
  // Turn one used three writes (the marker, the acknowledgement and the delivered
  // count), so turn two writes its marker, then fails to acknowledge and to record
  // the delivered count, and the marker is what is left.
  storage.failWritesAfter = 4;
  storage.failRemoves = true;
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.ok(String((second.error as Error).message).includes("automatic resume is unsafe"));
  assert.equal((storage.values.get(STORAGE_SESSION + "session-1") as { seen: { count: number } }).seen.count, 1);
  storage.failWritesAfter = undefined;
  storage.failRemoves = false;
  // Turn three must not load the stale row (seen 1) either — and must not open a
  // fresh session seeded with "two" instead, which would run the same messages
  // again. The session is refused until the user starts a new one.
  const third = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((third.error as Error).message).includes("cannot be resumed"));
  assert.equal(text(third.parts), "");
  assert.equal(h.prompts().length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 0);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 1);
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen: { count: number };
    inflight: { count: number };
  };
  assert.equal(row.seen.count, 1);
  assert.equal(row.inflight.count, 2);
  await h.dispose();
});

// ---------------------------------------------------------------------------
// crash-safe admission
// ---------------------------------------------------------------------------

// The persisted count advances only after the turn settles, so a host that dies
// while a prompt is in Vibe leaves the row one message behind. What must not
// happen next is a resend: whether Vibe ran those messages is unknown.
test("a host that dies before Vibe's first notification never resends the message", async () => {
  const storage = new MemoryStorage();
  // Turn two reaches Vibe and says nothing back before the host dies, so nothing
  // proves it was accepted: no step of this turn emits an update.
  const h = harness(
    // Silent: this is the window before Vibe has echoed anything, which is the only
    // one where dispatch is uncertain rather than accepted.
    { turns: [[{ text: "a" }], [{ afterMs: 60_000 }]], silent: true, onCancel: "hang" },
    { storage, cancelSettleMs: 100 },
  );
  await h.drive({ prompt: userPrompt("one") });
  // Turn two reaches Vibe, and the host dies before its `finally` can record it.
  const stop = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 2 ? true : undefined));
  assert.ok(h.prompts()[1]!.includes("two"));
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen: { count: number };
    inflight?: { count: number };
  };
  // The persisted delivery count still describes A, and the marker names B.
  assert.equal(row.seen.count, 1);
  assert.equal(row.inflight?.count, 2);

  // The host goes away with the marker standing. The reload no longer ends the turn,
  // so this host stops it itself, and nothing was ever echoed back to prove it.
  await h.dispose();
  stop.abort();
  await second;

  // A fresh host on the same storage: the marker is checked against the reopened
  // session's replay, and a replay this one cannot check refuses instead of sending
  // C on top of a session that may already hold B.
  const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage });
  const resumed = await revived.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((resumed.error as Error).message).includes("does not contain the message"));
  assert.deepEqual(revived.prompts(), []);
  await revived.dispose();
});

// A steering message is read only before the next model call, and one Vibe turn is
// a whole agent run. Steering therefore has to end the running turn; otherwise the
// message waits for the run (a build, a test suite) and reads as ignored.
test("a steering message ends the running turn, and the next step carries it", async () => {
  const h = harness({ turns: [[{ afterMs: 5_000 }], [{ text: "b" }]] });
  const first = h.drive({ prompt: userPrompt("one") });
  await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/prompt"));
  assert.equal(h.sessions.steer("session-1"), true);

  const parts = await first;
  // The cancelled turn is a normal stop, so the host starts the next step instead
  // of reporting a model failure, and the chat says why it stopped.
  assert.equal(finish(parts)?.finishReason.unified, "stop");
  assert.equal(text(parts), "Paused to read your message.\n\n");
  assert.equal(h.entries("cancel").length, 1);

  // The steering message arrives with the next step, once, and not again with the
  // message that was already delivered.
  const second = await h.drive({ prompt: conversation("one", "two") });
  assert.equal(text(second), "b");
  assert.equal(h.prompts().length, 2);
  assert.ok(h.prompts()[1]!.includes("two"));
  assert.ok(!h.prompts()[1]!.includes("one"));
  await h.dispose();
});

// A cancel is 30 seconds of a build. A second steer must not send it twice, and a
// steer with no live turn must not touch a later one.
test("a steer is taken once, and only while a turn is live", async () => {
  const h = harness({ turns: [[{ afterMs: 5_000 }], [{ text: "b" }]] });
  assert.equal(h.sessions.steer("session-1"), false, "no turn has started");

  const first = h.drive({ prompt: userPrompt("one") });
  await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/prompt"));
  assert.equal(h.sessions.steer("session-1"), true);
  assert.equal(h.sessions.steer("session-1"), false, "the turn already took the steer");
  await first;

  assert.equal(h.entries("cancel").length, 1);
  assert.equal(h.sessions.steer("session-1"), false, "the turn is over");
  await h.dispose();
});

// The marker is written through an await, so a cancel can land between the write
// starting and finishing. Nothing is sent in that window, and the marker must not
// be left claiming a request was admitted.
test("a cancel during the in-flight marker write sends nothing", async () => {
  const storage = new MemoryStorage();
  const h = harness({ turns: [[{ text: "a" }], [{ text: "c" }]] }, { storage, cancelSettleMs: 100 });
  await h.drive({ prompt: userPrompt("one") });
  const row = () => storage.values.get(STORAGE_SESSION + "session-1") as Record<string, unknown>;
  assert.equal((row().seen as { count: number }).count, 1);

  let pending = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  storage.holdSet = async () => {
    pending = true;
    await held;
  };

  const abort = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: abort.signal });
  await waitFor(() => (pending ? true : undefined));
  abort.abort();
  await waitFor(() => (h.events.some((entry) => entry.event === "turn.fenced") ? true : undefined));
  release();

  const cancelled = await second;
  // The turn ends as a clean stop, not `other`, which the host reads as a failure.
  assert.equal(finish(cancelled.parts)?.finishReason.unified, "stop");
  // Nothing was sent, and the row is back to the delivered count it had: no
  // marker, so this session is still resumable.
  assert.equal(h.prompts().length, 1);
  storage.holdSet = undefined;
  assert.equal((row().seen as { count: number }).count, 1);
  assert.equal(row().inflight, undefined);

  // Normal recovery: "two" was never delivered, so the next turn carries it.
  const third = await h.drive({ prompt: conversation("one", "two", "three") });
  assert.equal(text(third), "c");
  assert.equal(h.prompts().length, 2);
  assert.ok(h.prompts()[1]!.includes("two"));
  await h.dispose();
});

// The marker cannot be cleared when the write that closes the turn and its
// invalidation both fail. The row therefore still carries it, and the guarantee
// has to hold in a *new* host: an in-memory flag would not survive the restart.
test("a marker that could not be cleared makes the next host refuse, not replay", async () => {
  const storage = new MemoryStorage();
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] }, { storage });
  await h.drive({ prompt: userPrompt("one") });
  // Turn one wrote three times (marker, acknowledgement, delivered count); turn two
  // writes its marker and then fails both to acknowledge and to record the
  // delivery, and the removal fails too.
  storage.failWritesAfter = 4;
  storage.failRemoves = true;
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.ok(String((second.error as Error).message).includes("automatic resume is unsafe"));
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen: { count: number };
    inflight?: { count: number };
  };
  assert.equal(row.seen.count, 1);
  assert.equal(row.inflight?.count, 2);
  await h.dispose();

  const revived = harness({ turns: [[{ text: "wrong" }]] }, { storage });
  const third = await revived.settle({ prompt: conversation("one", "two", "three") });
  assert.ok(String((third.error as Error).message).includes("does not contain the message"));
  assert.deepEqual(revived.prompts(), []);
  await revived.dispose();
});

// ---------------------------------------------------------------------------
// A10 child exit
// ---------------------------------------------------------------------------

test("a crash mid-turn is retired with its descendants, and the next turn loads", async () => {
  // A child that dies mid-turn is retired like any other: the tree is ended, and the
  // next turn respawns and reopens the session with `session/load`. The reference
  // proves the tree kill through a Job Object that enumerates the child's
  // descendants; here the grandchild the fake spawns is deliberately not detached, so
  // it joins the fake's process group, and the provider's group kill must end it.
  const stateDir = mkdtempSync(join(tmpdir(), "vibe-crash-"));
  const pidFile = join(stateDir, "descendant.pid");
  const h = harness({
    turns: [
      [{ text: "starting" }, { spawnDescendant: pidFile, afterMs: 400 }, { exit: 1 }],
      [{ text: "recovered" }],
    ],
  });
  const first = h.settle({ prompt: userPrompt("one") });
  const pid = Number(await waitFor(() => readPidFile(pidFile)));
  // A live descendant while the turn runs: nothing but the tree kill can end it.
  assert.equal(await waitFor(() => (alive(pid) ? true : undefined)), true);
  assert.ok((await first).error !== undefined);
  // The retirement ends the tree, not just the root.
  assert.equal(await waitFor(() => (!alive(pid) ? true : undefined)), true);
  assert.equal(h.events.some((entry) => entry.event === "child.exited"), true);

  // The failure is not retried; the next turn respawns and reopens the session.
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.equal(second.error, undefined);
  assert.equal(text(second.parts), "recovered");
  assert.equal(h.entries("start").length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(h.prompts().length, 2);
  assert.ok(h.prompts()[1]!.includes("two"));
  await h.dispose();
});

test("an unconfirmed teardown does not wedge the next request, which refuses within the budget", async () => {
  // A fence retires the tree, and with the teardown seam withholding the child's
  // exit (the way the reference reaches an unproven tree through its Windows Job
  // Object) that retirement cannot be confirmed within the budget, so the entry
  // keeps the unconfirmed outcome. The next request must retry the teardown
  // through `reap` and refuse within the budget — before the fix the re-entrant
  // teardown awaited the exit unboundedly and the next request hung forever.
  const storage = new MemoryStorage();
  let release: (() => void) | undefined;
  const h = harness(
    { turns: [[{ text: "a", afterMs: 60_000 }], [{ text: "b" }]], onCancel: "hang" },
    { storage, cancelSettleMs: 100, teardownMs: 200, holdChildExit: (rel) => (release = rel) },
  );
  const abort = new AbortController();
  const first = h.settle({ prompt: userPrompt("one"), signal: abort.signal });
  await waitFor(() => (h.prompts().length === 1 ? true : undefined));
  abort.abort();
  await first;
  // The retirement could not be confirmed (the exit is still withheld), so the
  // entry keeps the unconfirmed teardown.
  assert.equal(h.events.some((entry) => entry.event === "teardown.unconfirmed"), true);

  // The next request must refuse within the budget, not await the exit forever.
  const started = Date.now();
  const second = await within(h.settle({ prompt: conversation("one", "two") }), 5_000);
  assert.equal(second.bounded, true, "the next request must resolve within the budget, not await-forever");
  assert.ok(second.value !== undefined);
  assert.ok((second.value as { error: unknown }).error !== undefined);
  assert.ok(
    String(((second.value as { error: Error }).error as Error).message).includes("could not be confirmed gone"),
  );
  assert.ok(Date.now() - started < 5_000, "the next request must not hang");

  // Once the exit is observed, the retry confirms the old teardown and the
  // replacement proceeds.
  release?.();
  const third = await within(h.settle({ prompt: conversation("one", "two") }), 5_000);
  assert.equal(third.bounded, true);
  assert.equal((third.value as { error: unknown }).error, undefined);
  assert.equal(text((third.value as { parts: LanguageModelV3StreamPart[] }).parts), "b");
  assert.equal(h.events.some((entry) => entry.event === "teardown.confirmed"), true);
  await h.dispose();
});

// ---------------------------------------------------------------------------
// A7 lineage
// ---------------------------------------------------------------------------

test("an edited history starts a seeded session with a visible notice", async () => {
  const h = harness({ turns: [[{ text: "first" }], [{ text: "second" }]] });
  await h.drive({ prompt: conversation("original") });
  // The host rewrote the history: same length, different content.
  const result = await h.settle({ prompt: conversation("edited") });

  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 2);
  // The old Vibe session's child was retired before the seeded one opened.
  assert.equal(h.entries("start").length, 2);
  // The stream begins with the notice, then the answer.
  assert.equal(parts(result.parts, "text-delta")[0]!.delta, NOTICE);
  assert.ok(text(result.parts).includes("second"));
  // The new Vibe session is seeded with the whole visible history, once.
  const second = h.prompts()[1]!;
  assert.equal(occurrences(second, "<user>"), 1);
  assert.ok(second.includes("edited"));
  assert.ok(!second.includes("original"));
  assert.equal(h.events.some((entry) => entry.event === "session.restarted"), true);
  await h.dispose();
});

test("a shorter history also restarts, and the stored mapping follows the new session", async () => {
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] });
  await h.drive({ prompt: conversation("one", "two") });
  const before = h.storage.values.get(STORAGE_SESSION + "session-1") as { vibeSessionId: string };
  const result = await h.settle({ prompt: conversation("one") });
  assert.equal(result.error, undefined);
  const stored = h.storage.values.get(STORAGE_SESSION + "session-1") as {
    vibeSessionId: string;
    seen: { count: number };
  };
  assert.notEqual(stored.vibeSessionId, before.vibeSessionId);
  assert.equal(stored.seen.count, 1);
  await h.dispose();
});

test("an appended message that reads the same is still an appended turn", async () => {
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]] });
  await h.drive({ prompt: conversation("same") });
  await h.drive({ prompt: conversation("same", "same") });
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/new").length, 1);
  assert.ok(h.prompts()[1]!.includes("same"));
  await h.dispose();
});

// ---------------------------------------------------------------------------
// A9 streaming and usage
// ---------------------------------------------------------------------------

test("text, reasoning and one call are streamed once each", async () => {
  const h = harness({
    turns: [
      [
        { thought: "thinking" },
        { text: "answer" },
        { call: { id: "c1", tool: "read_file", input: { filePath: "a.txt" } } },
        { update: { id: "c1", status: "completed", text: "contents" } },
        // A duplicate terminal update must not settle the call twice.
        { update: { id: "c1", status: "completed", text: "contents" } },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("go") });
  assert.equal(text(result), "answer");
  assert.equal(toolCalls(result).length, 1);
  assert.equal(toolResults(result).length, 1);
  assert.equal(parts(result, "reasoning-delta").map((part) => part.delta).join(""), "thinking");
  await h.dispose();
});

test("a call whose first sight is already terminal keeps its result", async () => {
  const h = harness({
    turns: [
      [
        // Vibe announces a finished call as one update: the announcement carries the
        // terminal status, its display content and its raw output.
        {
          call: {
            id: "c1",
            tool: "read_file",
            input: { filePath: "a.txt" },
            status: "completed",
            text: "the contents",
          },
        },
        // A shell's terminal content is empty; its transcript is only in rawOutput.
        {
          call: {
            id: "c2",
            tool: "bash",
            input: { command: "ls" },
            status: "completed",
            rawOutput: { stdout: "", stderr: "", output: "a.txt\nb.txt", truncated: false },
          },
        },
        { call: { id: "c3", tool: "bash", input: { command: "false" }, status: "failed" } },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("go") });
  assert.deepEqual(toolCalls(result).map((part) => part.toolCallId), ["c1", "c2", "c3"]);
  const results = toolResults(result);
  assert.equal(results.length, 3);
  assert.equal(results[0]!.toolCallId, "c1");
  assert.equal(results[0]!.result, "the contents");
  assert.equal(results[0]!.isError, false);
  assert.equal(results[1]!.toolCallId, "c2");
  assert.equal(results[1]!.result, "a.txt\nb.txt");
  assert.equal(results[1]!.isError, false);
  assert.equal(results[2]!.toolCallId, "c3");
  assert.equal(results[2]!.isError, true);
  await h.dispose();
});

test("per-turn output is the difference from the baseline, and input the final call's prompt", async () => {
  const h = harness({
    usages: [
      { inputTokens: 100, outputTokens: 10 },
      { inputTokens: 160, outputTokens: 40 },
    ],
    turns: [
      [{ usage: { promptTokens: 100, completionTokens: 10, used: 110 } }, { text: "a" }],
      [{ usage: { promptTokens: 160, completionTokens: 40, used: 90 } }, { text: "b" }],
    ],
  });
  const first = await h.drive({ prompt: userPrompt("one") });
  const second = await h.drive({ prompt: conversation("one", "two") });
  // One call per turn: the session delta and the final call's prompt coincide.
  assert.equal(finish(first)!.usage.inputTokens.total, 100);
  assert.equal(finish(second)!.usage.inputTokens.total, 60);
  assert.equal(finish(second)!.usage.outputTokens.total, 30);
  assert.equal(finish(second)!.usage.inputTokens.cacheRead, undefined);
  await h.dispose();
});

test("an absent usage stays absent instead of becoming zero", async () => {
  const h = harness({ usage: null, turns: [[{ text: "a" }]] });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, undefined);
  assert.equal(finish(result)!.usage.outputTokens.total, undefined);
  await h.dispose();
});

test("a failed turn's counters advance the baseline, so the next turn is not charged", async () => {
  const h = harness({
    usages: [{ inputTokens: 100, outputTokens: 10 }, null, { inputTokens: 200, outputTokens: 50 }],
    turns: [
      [{ usage: { promptTokens: 100, completionTokens: 10, used: 110 } }, { text: "a" }],
      // The summary arrives, then the prompt fails: the turn consumed it.
      [
        { usage: { promptTokens: 160, completionTokens: 40, used: 90 } },
        { failPrompt: "the model answered an error" },
      ],
      [{ usage: { promptTokens: 200, completionTokens: 50, used: 50 } }, { text: "c" }],
    ],
  });
  const first = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(first)!.usage.inputTokens.total, 100);
  const second = await h.settle({ prompt: conversation("one", "two") });
  assert.ok(second.error !== undefined);
  // The counters the failed turn did report still reach the host: nothing is
  // invented, and nothing observed is dropped because the turn ended early.
  assert.equal(finish(second.parts)!.usage.inputTokens.total, 60);
  assert.equal(finish(second.parts)!.usage.outputTokens.total, 30);
  const third = await h.drive({ prompt: conversation("one", "two", "three") });
  assert.equal(finish(third)!.usage.inputTokens.total, 40);
  assert.equal(finish(third)!.usage.outputTokens.total, 10);
  await h.dispose();
});

// SKIPPED: "a cancelled turn that settled with counters advances the baseline too".
// The reference gates it on a Windows Job Object that reports exactly one member
// (`fakeJob(1)`) and drives the cancel through a `contain` seam neither of which
// this harness exposes; on POSIX a fenced turn keeps the child only when its prompt
// settles, so the "the child was kept, so this is a later turn on the same Vibe
// session" premise the case proves is platform-specific and cannot be driven here.

test("a counter that went backwards cannot bracket a call, so the prompt stays unknown", async () => {
  const h = harness({
    usages: [
      { inputTokens: 500, outputTokens: 10 },
      { inputTokens: 40, outputTokens: 5 },
    ],
    turns: [
      [{ usage: { promptTokens: 500, completionTokens: 10, used: 510 } }, { text: "a" }],
      [{ usage: { promptTokens: 40, completionTokens: 5, used: 45 } }, { text: "b" }],
    ],
  });
  await h.drive({ prompt: userPrompt("one") });
  const second = await h.drive({ prompt: conversation("one", "two") });
  // The counters restarted, so no delta describes the final call: the prompt is
  // left unknown rather than reported as the whole reset count. Output is still a
  // reading of its own, and a reset still reports that reading whole.
  assert.equal(finish(second)!.usage.inputTokens.total, undefined);
  assert.equal(finish(second)!.usage.outputTokens.total, 5);
  await h.dispose();
});

test("a cached count is reported as observed", async () => {
  const h = harness({
    usages: [{ inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 }],
    turns: [[{ usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 60, used: 110 } }, { text: "a" }]],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, 100);
  assert.equal(finish(result)!.usage.inputTokens.cacheRead, 60);
  assert.equal(finish(result)!.usage.inputTokens.noCache, 40);
  await h.dispose();
});

// The live row that looked contradictory: `input 69519 / cache.read 499712`.
// A cache read is part of the prompt Vibe reported, and OpenCode stores the
// non-cached part as `tokens.input`, so the two numbers are disjoint halves of
// one 569231-token prompt, not a counter above its own total.
test("the observed one-turn counter shape is one prompt split in two", async () => {
  const h = harness({
    usages: [{ inputTokens: 569_231, cachedReadTokens: 499_712, outputTokens: 2_638 }],
    turns: [
      [
        {
          usage: {
            promptTokens: 569_231,
            completionTokens: 2_638,
            cachedTokens: 499_712,
            used: 571_869,
          },
        },
        { text: "a" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  const usage = finish(result)!.usage.inputTokens;
  assert.equal(usage.total, 569_231);
  assert.equal(usage.cacheRead, 499_712);
  assert.equal(usage.noCache, 69_519);
  assert.equal(usage.noCache! + usage.cacheRead!, usage.total!);
  await h.dispose();
});

// `cachedReadTokens` is absent when it is zero (Vibe maps it with `or None`).
// An omission must not move the baseline for that counter, or the next turn
// would report every cache read of the session as its own.
test("a counter a later snapshot leaves out keeps its baseline", async () => {
  const h = harness({
    usages: [
      { inputTokens: 100, cachedReadTokens: 60, outputTokens: 10 },
      { inputTokens: 200, outputTokens: 20 },
      { inputTokens: 300, cachedReadTokens: 90, outputTokens: 30 },
    ],
    turns: [
      [
        { usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 60, used: 110 } },
        { text: "a" },
      ],
      // Vibe omits a zero cache read, which must not read as "the session has no
      // cache reads now": the omitted counter keeps the value it last had.
      [{ usage: { promptTokens: 200, completionTokens: 20, used: 110 } }, { text: "b" }],
      [
        { usage: { promptTokens: 300, completionTokens: 30, cachedTokens: 90, used: 110 } },
        { text: "c" },
      ],
    ],
  });
  await h.drive({ prompt: userPrompt("one") });
  await h.drive({ prompt: conversation("one", "two") });
  const third = await h.drive({ prompt: conversation("one", "two", "three") });
  assert.equal(finish(third)!.usage.inputTokens.total, 100);
  assert.equal(finish(third)!.usage.inputTokens.cacheRead, 30);
  assert.equal(finish(third)!.usage.inputTokens.noCache, 70);
  await h.dispose();
});

test("a cached count above the input leaves the split unknown, not zero", async () => {
  const h = harness({
    usages: [{ inputTokens: 10, cachedReadTokens: 60, outputTokens: 1 }],
    turns: [[{ usage: { promptTokens: 10, completionTokens: 1, cachedTokens: 60, used: 11 } }, { text: "a" }]],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, 10);
  assert.equal(finish(result)!.usage.inputTokens.cacheRead, 60);
  assert.equal(finish(result)!.usage.inputTokens.noCache, undefined);
  await h.dispose();
});

// OpenCode reads context occupancy from one message's token sum and compacts on
// the same number, so a turn must report the final inference call's prompt there
// and not the turn's accumulated input (ARCHITECTURE §3.6). These cases replay the
// frames recorded during acceptance runs.
test("a turn of six model calls reports the final call's prompt, not their sum", async () => {
  // `n2-acp.log`, one turn: six calls, each `(prompt, completion, cached, used)`.
  // The last two frames are the same snapshot, as Vibe repeats one after a turn.
  const h = harness({
    usages: [{ inputTokens: 172_295, cachedReadTokens: 107_136, outputTokens: 300 }],
    turns: [
      [
        { usage: { promptTokens: 28_374, completionTokens: 83, cachedTokens: 0, used: 28_457 } },
        { usage: { promptTokens: 56_945, completionTokens: 104, cachedTokens: 0, used: 28_592 } },
        { usage: { promptTokens: 85_621, completionTokens: 134, cachedTokens: 26_496, used: 28_706 } },
        { usage: { promptTokens: 114_408, completionTokens: 148, cachedTokens: 52_992, used: 28_801 } },
        { usage: { promptTokens: 143_324, completionTokens: 163, cachedTokens: 79_488, used: 28_931 } },
        { usage: { promptTokens: 143_324, completionTokens: 163, cachedTokens: 79_488, used: 28_931 } },
        { usage: { promptTokens: 172_295, completionTokens: 300, cachedTokens: 107_136, used: 29_108 } },
        { text: "answer" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("go") });
  const usage = finish(result)!.usage;
  // The last call's prompt (172,295 − 143,324 = 28,971), split by its own cache
  // read (107,136 − 79,488 = 27,648).
  assert.equal(usage.inputTokens.total, 28_971);
  assert.equal(usage.inputTokens.cacheRead, 27_648);
  assert.equal(usage.inputTokens.noCache, 1_323);
  // Output does not repeat from call to call, so the turn's growth is kept whole.
  assert.equal(usage.outputTokens.total, 300);
  const shown =
    usage.inputTokens.noCache! +
    usage.outputTokens.total! +
    (usage.inputTokens.cacheRead ?? 0) +
    (usage.inputTokens.cacheWrite ?? 0);
  assert.equal(shown, 29_271);
  await h.dispose();
});

test("a session whose cumulative cache read reaches millions still reports one context", async () => {
  // Synthetic regression data, not a measurement of one session. The stored row of
  // the reported session carries OpenCode's *normalized* totals, which the meter
  // summed as 9,524,649. Vibe's ACP counters are *inclusive* of cached input, so
  // those become prompt 9,474,472 with cached 9,316,736. The delta used here
  // (28,971 prompt, 27,648 cached, 137 output, `used` 29,108) is the one recorded
  // for the last of the six calls in that acceptance run.
  const h = harness({
    usages: [{ inputTokens: 9_474_472, cachedReadTokens: 9_316_736, outputTokens: 50_177 }],
    turns: [
      [
        { usage: { promptTokens: 9_445_501, completionTokens: 50_040, cachedTokens: 9_289_088, used: 29_000 } },
        { usage: { promptTokens: 9_474_472, completionTokens: 50_177, cachedTokens: 9_316_736, used: 29_108 } },
        { text: "done" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("go") });
  const usage = finish(result)!.usage;
  assert.equal(usage.inputTokens.total, 28_971);
  assert.equal(usage.inputTokens.cacheRead, 27_648);
  assert.equal(usage.inputTokens.noCache, 1_323);
  // Output does not repeat, so the turn's 50,177 stays whole.
  assert.equal(usage.outputTokens.total, 50_177);
  const shown =
    usage.inputTokens.noCache! +
    usage.outputTokens.total! +
    (usage.inputTokens.cacheRead ?? 0) +
    (usage.inputTokens.cacheWrite ?? 0);
  assert.equal(shown, 79_148);
  assert.ok(shown < 1_000_000);
  await h.dispose();
});

test("a repeated snapshot during a compaction does not move the bracket", async () => {
  // A compaction's own calls are not counted in the session's counters, so it
  // repeats the snapshot. The next call must still bracket against the last
  // *distinct* one.
  const h = harness({
    usages: [{ inputTokens: 200, outputTokens: 20 }],
    turns: [
      [
        { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
        { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
        { usage: { promptTokens: 200, completionTokens: 20, used: 110 } },
        { text: "a" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, 100);
  assert.equal(finish(result)!.usage.outputTokens.total, 20);
  await h.dispose();
});

test("a distinct snapshot without `used` cannot inherit the previous measurement", async () => {
  // The second snapshot moves the counters but omits `used`. The stale 110
  // measured the call that ended at the first snapshot, and the growth from
  // that snapshot to the response happens to be 100 + 10 again: keeping the
  // old measurement would validate the wrong call and report 100. The prompt
  // stays unknown; only the turn's own output growth is reported.
  const h = harness({
    usages: [{ inputTokens: 200, outputTokens: 20 }],
    turns: [
      [
        { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
        { usage: { promptTokens: 200, completionTokens: 20 } },
        { text: "a" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, undefined);
  assert.equal(finish(result)!.usage.outputTokens.total, 20);
  await h.dispose();
});

test("a coalesced pair of calls cannot bracket one call, so the prompt stays unknown", async () => {
  // Two calls between one pair of snapshots: the delta (220) is not the final
  // call's own (200), so the split is unknown rather than reported as 220.
  const h = harness({
    usages: [{ inputTokens: 300, outputTokens: 30 }],
    turns: [
      [
        { usage: { promptTokens: 100, completionTokens: 10, used: 110 } },
        { usage: { promptTokens: 300, completionTokens: 30, used: 200 } },
        { text: "a" },
      ],
    ],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, undefined);
  assert.equal(finish(result)!.usage.inputTokens.cacheRead, undefined);
  // What the turn itself reported is still accounted.
  assert.equal(finish(result)!.usage.outputTokens.total, 30);
  await h.dispose();
});

test("no measured context leaves the prompt unknown while output is still counted", async () => {
  // Vibe reports no `usage_update` at all, only the reply's cumulative counters.
  // Nothing brackets a final call, so no prompt is reported.
  const h = harness({ usages: [{ inputTokens: 900, outputTokens: 12 }], turns: [[{ text: "a" }]] });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, undefined);
  assert.equal(finish(result)!.usage.outputTokens.total, 12);
  await h.dispose();
});

test("a counter with no measured call is not a bracket", async () => {
  // `used: 0` is Vibe reporting that no call was measured, not an empty context.
  const h = harness({
    usages: [{ inputTokens: 120, outputTokens: 12 }],
    turns: [[{ usage: { promptTokens: 120, completionTokens: 12 } }, { text: "a" }]],
  });
  const result = await h.drive({ prompt: userPrompt("one") });
  assert.equal(finish(result)!.usage.inputTokens.total, undefined);
  assert.equal(finish(result)!.usage.outputTokens.total, 12);
  await h.dispose();
});

// ---------------------------------------------------------------------------
// A12 utility routing
// ---------------------------------------------------------------------------

const utilityCases = [
  ["title", "agents.title.model"],
  ["compaction", "agents.compaction.model"],
  ["generate", "the model of the caller"],
] as const;
for (const [kind, setting] of utilityCases) {
  test(`a ${kind} request fails with the setting to change`, async () => {
    const h = harness({ turns: [] });
    const result = await h.settle({ prompt: userPrompt("summarise this"), kind });
    const message = String((result.error as Error).message);
    assert.ok(message.includes(kind));
    assert.ok(message.includes(setting));
    // Nothing was sent to Vibe: no child was started and no prompt arrived.
    assert.equal(h.entries("start").length, 0);
    assert.equal(h.prompts().length, 0);
    await h.dispose();
  });
}

// ---------------------------------------------------------------------------
// session control
// ---------------------------------------------------------------------------

test("the child runs in the session directory OpenCode reports", async () => {
  const h = harness({ turns: [[{ text: "a" }]] });
  await h.drive({ prompt: userPrompt("one") });
  assert.equal(h.entries("recv").find((entry) => entry.method === "session/new")?.cwd, h.cwd);
  await h.dispose();
});

test("the child receives the user's environment minus MISTRAL_API_KEY", async () => {
  // The scrub is by name at the `AcpClient` spawn boundary, so what the fake child
  // recorded of the environment it actually received is the assertion. The harness
  // env sets a synthetic MISTRAL_API_KEY (and the user's own PATH), so what the fake
  // records for those two names is the whole thing.
  const h = harness({ turns: [[{ text: "a" }]] });
  await h.drive({ prompt: userPrompt("one") });
  const env = JSON.parse(readFileSync(join(h.dir, "child-env.json"), "utf8")) as Record<string, string | null>;
  assert.equal(env.MISTRAL_API_KEY, null);
  assert.equal(env.PATH, "set");
  await h.dispose();
});

test("a directory that is not local and existing is refused before the spawn", async () => {
  const h = harness({ turns: [] }, { directory: async () => "relative/nowhere" });
  const result = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((result.error as Error).message).includes("not an existing local directory"));
  assert.equal(h.entries("start").length, 0);
  await h.dispose();
});

test("the mode is written only when it differs, and model and thinking once per session", async () => {
  const h = harness({
    models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    turns: [[{ text: "a" }], [{ text: "b" }]],
  });
  await h.drive({ prompt: userPrompt("one") });
  // The first turn writes the model even though the effective value matches: an
  // unwritten value is inherited from the shared configuration, not owned
  // (ARCHITECTURE §3.2). Vibe's own default mode is `accept-edits`, so it must set `ask`.
  assert.deepEqual(writes(h, "model"), ["test-model"]);
  assert.deepEqual(writes(h, "mode"), ["ask"]);

  await h.drive({ prompt: conversation("one", "two"), mode: "auto-approve", thinking: "high" });
  assert.deepEqual(writes(h, "thinking"), ["high"]);
  assert.deepEqual(writes(h, "mode"), ["ask", "auto-approve"]);
  // The model is this session's own by now: a matching value needs no write.
  assert.deepEqual(writes(h, "model"), ["test-model"]);
  await h.dispose();
});

test("a matching model is written before thinking, so an inherited pick cannot carry the turn away", async () => {
  // Another session saved `other` for itself. Vibe keeps model and thinking in the
  // shared user configuration, so a session that has not written its own model
  // reports that one as effective, and this adapter refuses to run on it.
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low", "high"] },
      { id: "other", name: "Other", thinking: ["low", "high"] },
    ],
    inheritForeign: { model: "other" },
    turns: [[{ text: "a" }]],
  });
  await h.drive({ prompt: userPrompt("one"), thinking: "high" });
  assert.deepEqual(selections(h), ["model:test-model", "thinking:high", "mode:ask"]);
  assert.equal(h.prompts().length, 1);
  await h.dispose();
});

test("a matching thinking level is written for the model the session runs", async () => {
  const h = harness({
    models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    inheritForeign: { thinking: "high" },
    turns: [[{ text: "a" }]],
  });
  await h.drive({ prompt: userPrompt("one"), thinking: "low" });
  assert.deepEqual(writes(h, "thinking"), ["low"]);
  assert.equal(h.prompts().length, 1);
  await h.dispose();
});

test("both matching values are pinned before the prompt is admitted", async () => {
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low", "high"] },
      { id: "other", name: "Other", thinking: ["low", "high"] },
    ],
    inheritForeign: { model: "other", thinking: "high" },
    turns: [[{ text: "a" }]],
  });
  await h.drive({ prompt: userPrompt("one"), thinking: "low" });
  assert.deepEqual(selections(h), ["model:test-model", "thinking:low", "mode:ask"]);
  assert.equal(h.prompts().length, 1);
  await h.dispose();
});

test("unchanged later turns write nothing again", async () => {
  const h = harness({
    models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]],
  });
  await h.drive({ prompt: userPrompt("one"), thinking: "low" });
  await h.drive({ prompt: conversation("one", "two"), thinking: "low" });
  await h.drive({ prompt: conversation("one", "two", "three"), thinking: "low" });
  assert.deepEqual(selections(h), ["model:test-model", "thinking:low", "mode:ask"]);
  assert.equal(h.prompts().length, 3);
  await h.dispose();
});

test("a respawned child re-establishes both pins on the reopened session", async () => {
  const h = harness({
    models: [{ id: "test-model", name: "Test", thinking: ["low", "high"] }],
    turns: [[{ exit: 1 }], [{ text: "b" }]],
  });
  assert.ok((await h.settle({ prompt: userPrompt("one"), thinking: "low" })).error !== undefined);
  // The crashed child is retired before anything replaces it (§3.5).
  // SKIPPED: the reference also waits for `running() === 0` (no owned child left);
  // that helper is a REF containment concept this plugin does not expose.
  await h.drive({ prompt: conversation("one", "two"), thinking: "low" });
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.deepEqual(writes(h, "model"), ["test-model", "test-model"]);
  assert.deepEqual(writes(h, "thinking"), ["low", "low"]);
  await h.dispose();
});

test("a model switch writes its level instead of reusing the old model's pin", async () => {
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low", "high"] },
      { id: "other", name: "Other", thinking: ["low", "high"] },
    ],
    turns: [[{ text: "a" }], [{ text: "b" }]],
  });
  await h.drive({ prompt: userPrompt("one"), thinking: "low" });
  // The same level, on another model: the pin belongs to `test-model`, so it says
  // nothing about what `other` runs on.
  await h.drive({ prompt: conversation("one", "two"), model: "other", thinking: "low" });
  assert.deepEqual(writes(h, "model"), ["test-model", "other"]);
  assert.deepEqual(writes(h, "thinking"), ["low", "low"]);
  assert.deepEqual(selections(h).slice(-2), ["model:other", "thinking:low"]);
  await h.dispose();
});

test("a mode Vibe rejects fails the request instead of being ignored", async () => {
  const h = harness({ turns: [[{ text: "a" }]], rejectMode: true });
  const result = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((result.error as Error).message).includes("rejected the mode option"));
  assert.equal(h.prompts().length, 0);
  await h.dispose();
});

test("an effective value that disagrees with the request is refused", async () => {
  const h = harness({ turns: [[{ text: "a" }], [{ text: "b" }]], stickyMode: true });
  const result = await h.settle({ prompt: userPrompt("one") });
  assert.ok(String((result.error as Error).message).includes("reports the effective mode option"));
  assert.equal(h.prompts().length, 0);
  // The session's settings are now unknown, so the child was retired: the next
  // turn cannot reuse a session whose mode nobody confirmed.
  assert.equal(h.entries("start").length, 1);
  await h.settle({ prompt: conversation("one", "two") });
  assert.equal(h.entries("start").length, 2);
  await h.dispose();
});

test("an answer that omits the effective value is a failure too", async () => {
  const h = harness({ turns: [[{ text: "a" }]], omitConfigOptions: true });
  const result = await h.settle({ prompt: userPrompt("one") });
  // The model is written first, so its answer is the one that cannot be verified.
  assert.ok(String((result.error as Error).message).includes("reports the effective model option as unknown"));
  assert.equal(h.prompts().length, 0);
  await h.dispose();
});

test("a mode reply that reports another model refuses the request", async () => {
  // The mode write lands last, and a profile carries its own model: the reply
  // confirms the mode while the model the user chose is no longer in force.
  // `ask` differs from Vibe's own default mode, so the write does happen.
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low"] },
      { id: "other", name: "Other", thinking: ["low"] },
    ],
    modeSelectsModel: "other",
    turns: [[{ text: "a" }]],
  });
  const result = await h.settle({ prompt: userPrompt("one"), mode: "ask" });
  assert.ok(String((result.error as Error).message).includes("final settings report the effective model option"));
  assert.ok(String((result.error as Error).message).includes('"other"'));
  // Nothing was dispatched on a setting the user did not choose.
  assert.equal(h.prompts().length, 0);
  // The session's settings are unknown, so the child was retired.
  assert.equal(h.entries("start").length, 1);
  await h.dispose();
});

test("an unsolicited profile switch is re-applied on the next turn, and the gate re-read", async () => {
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low"] },
      { id: "other", name: "Other", thinking: ["low"] },
    ],
    turns: [
      // Vibe moves itself off this provider's selection while the turn runs.
      [{ text: "a" }, { profile: { model: "other", mode: "auto-approve" } }],
      [{ text: "b" }],
    ],
  });
  await h.drive({ prompt: userPrompt("one") });
  assert.equal(h.entries("recv").filter((entry) => entry.method === "_account/read").length, 1);

  await h.drive({ prompt: conversation("one", "two") });
  // The snapshot, not the old cache, decided what had to be written again, and a
  // switch Vibe made on its own leaves this session owning nothing: the model is
  // written although it now matches, and `ask` is re-applied.
  assert.deepEqual(writes(h, "model"), ["test-model", "test-model"]);
  assert.deepEqual(writes(h, "mode"), ["ask", "ask"]);
  // The effective model may have changed under the attestation, so it is re-read.
  assert.equal(h.entries("recv").filter((entry) => entry.method === "_account/read").length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "_identity/read").length, 2);
  await h.dispose();
});

// SKIPPED: "the credential gate uses the `_`-prefixed extension wire names".
// The gate's wire behaviour (the `_identity/read` / `_account/read` calls and the
// refusal when they are absent) is exercised by test/gate.test.ts in this repo; a
// duplicate wire-naming case here would only re-assert what that file already covers.

test("an effective model change re-reads the credential gate", async () => {
  const h = harness({
    models: [
      { id: "test-model", name: "Test", thinking: ["low"] },
      { id: "other", name: "Other", thinking: ["low"] },
    ],
    turns: [[{ text: "a" }], [{ text: "b" }]],
  });
  await h.drive({ prompt: userPrompt("one") });
  await h.drive({ prompt: conversation("one", "two"), model: "other" });
  assert.equal(h.entries("recv").filter((entry) => entry.method === "_account/read").length, 2);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "_identity/read").length, 2);
  await h.dispose();
});

// ---------------------------------------------------------------------------
// early acknowledgement
// ---------------------------------------------------------------------------

// Vibe's first notification after a prompt is proof that it took the request, so
// the delivered count is durable while the turn that delivered it still runs. A
// reload then resumes the session instead of finding a marker nothing can settle.
test("the delivered count is stored while the turn that delivered it still runs", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        // It takes the second prompt, says something, then stalls with the turn
        // still in flight.
        [{ accept: "two" }, { text: "working" }, { afterMs: 60_000 }],
      ],
      onCancel: "hang",
    },
    { storage, cancelSettleMs: 100 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const stop = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 2 ? true : undefined));

  const row = () =>
    storage.values.get(STORAGE_SESSION + "session-1") as { seen?: { count: number }; inflight?: unknown };
  await waitFor(() => (row()?.seen?.count === 2 ? true : undefined));
  // The marker is gone: the row describes exactly what Vibe was given.
  assert.equal(row().inflight, undefined);

  // A reload on the same storage resumes the session with only the message it
  // adds; nothing already delivered is sent again.
  await h.dispose();
  stop.abort();
  await second;
  const revived = harness({ turns: [[{ text: "third" }]] }, { storage });
  const third = await revived.settle({ prompt: conversation("one", "two", "three") });
  assert.equal(third.error, undefined);
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(revived.prompts().length, 1);
  assert.ok(revived.prompts()[0]!.includes("three"));
  assert.ok(!revived.prompts()[0]!.includes("two"));
  await revived.dispose();
});

test("a settings push from Vibe is not acceptance evidence", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    {
      // Vibe re-pushes its selector on its own initiative and then says nothing
      // about the prompt: bookkeeping, not an answer.
      turns: [[{ text: "a" }], [{ profile: { model: "m1" } }, { afterMs: 60_000 }]],
      // Silent, so the push really is the only thing that arrives.
      silent: true,
      onCancel: "hang",
    },
    { storage, cancelSettleMs: 100 },
  );
  await h.drive({ prompt: userPrompt("one") });
  // Vibe already pushed its selector while the session was opening, so the push
  // this turn waits for is the next one, not any on the wire.
  const before = count(h, "config_option_update");
  const stop = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 2 ? true : undefined));
  await waitFor(() => (count(h, "config_option_update") > before ? true : undefined));

  // The push proves nothing about the request it arrived with, so the marker stays:
  // recording delivery here would silently drop a message Vibe may never have taken.
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen?: { count: number };
    inflight?: { count: number };
  };
  assert.equal(row.seen?.count, 1);
  assert.equal(row.inflight?.count, 2);

  await h.dispose();
  stop.abort();
  await second;
});

test("a usage update is not acceptance evidence either", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    {
      // Vibe also reports counters after a cancel, a stats flush and a session load,
      // so a usage update can arrive for a prompt it has not journaled.
      turns: [[{ text: "a" }], [{ usage: { promptTokens: 9, completionTokens: 1 } }, { afterMs: 60_000 }]],
      silent: true,
      onCancel: "hang",
    },
    { storage, cancelSettleMs: 100 },
  );
  await h.drive({ prompt: userPrompt("one") });
  // Opening a session reports counters too, so this waits for the turn's own.
  const before = count(h, "usage_update");
  const stop = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 2 ? true : undefined));
  await waitFor(() => (count(h, "usage_update") > before ? true : undefined));

  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    seen?: { count: number };
    inflight?: { count: number };
  };
  assert.equal(row.seen?.count, 1);
  assert.equal(row.inflight?.count, 2);

  await h.dispose();
  stop.abort();
  await second;
});

test("a reload during an active turn resumes without delivering anything twice", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    { turns: [[{ text: "a" }], [{ text: "b" }, { accept: "two" }, { afterMs: 60_000 }]], onCancel: "hang" },
    { storage, cancelSettleMs: 100 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const stop = new AbortController();
  const second = h.settle({ prompt: conversation("one", "two"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 2 ? true : undefined));
  // The plugin is reloaded with that prompt still in flight.
  await h.dispose();
  stop.abort();
  await second;

  const revived = harness({ turns: [[{ text: "c" }]] }, { storage });
  const third = await revived.settle({ prompt: conversation("one", "two", "three") });
  assert.equal(third.error, undefined);
  assert.equal(revived.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  // One prompt per user message across the fake's log, each carrying only the
  // message it adds.
  assert.equal(h.prompts().length, 2);
  assert.ok(h.prompts()[0]!.includes("one"));
  assert.ok(h.prompts()[1]!.includes("two"));
  assert.ok(!h.prompts()[1]!.includes("one"));
  assert.equal(revived.prompts().length, 1);
  assert.ok(revived.prompts()[0]!.includes("three"));
  assert.ok(!revived.prompts()[0]!.includes("two"));
  await revived.dispose();
});

/**
 * An assertion the test answers itself, the way OpenCode answers one: `allow` and
 * `deny` are what the approval prompt's buttons do. `deny` fails it as a refusal that
 * carries a reason (a deny rule, or a rejection with feedback); `abandoned` fails it
 * the way the host does when the prompt is cancelled with the generation — a
 * `Tool.Error` wrapping `Permission.BlockedError` with its deny-all fallback and no
 * reason. One ACP request can ask twice (`outside_directory` and the action), so an
 * answer given once covers every request of that ask.
 */
function gated(): {
  assert: Assert;
  asked: Promise<void>;
  allow: () => void;
  deny: () => void;
  abandoned: () => void;
} {
  let answer: "allowed" | "denied" | "abandoned" | undefined;
  const waiting = new Set<(value: "allowed" | "denied" | "abandoned") => void>();
  let markAsked = () => {};
  const asked = new Promise<void>((resolve) => {
    markAsked = resolve;
  });
  const settle = (value: "allowed" | "denied" | "abandoned") => {
    answer = value;
    for (const resolve of waiting) resolve(value);
    waiting.clear();
  };
  const failure = (value: "denied" | "abandoned") => {
    if (value === "denied") {
      return Object.assign(new Error("denied by a rule"), { name: "Tool.Error" });
    }
    const blocked = Object.assign(new Error("Permission denied: external_directory"), {
      name: "Permission.BlockedError",
      rules: [{ action: "*", resource: "*", effect: "deny" }],
    });
    return Object.assign(new Error("Permission denied: external_directory"), { name: "Tool.Error", error: blocked });
  };
  const assert: Assert = () =>
    Effect.suspend(() => {
      markAsked();
      const decided =
        answer === undefined
          ? new Promise<"allowed" | "denied" | "abandoned">((resolve) => waiting.add(resolve))
          : Promise.resolve(answer);
      return Effect.flatMap(Effect.promise(() => decided), (value) =>
        value === "allowed" ? Effect.void : Effect.fail(failure(value)),
      );
    });
  return {
    assert,
    asked,
    allow: () => settle("allowed"),
    deny: () => settle("denied"),
    abandoned: () => settle("abandoned"),
  };
}

test("a reload while a permission ask is pending keeps the ask, and the turn goes on", async () => {
  const storage = new MemoryStorage();
  const gate = gated();
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        [
          { call: { id: "c1", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
          { backgroundPermission: { id: "c1", scope: ["outside_directory"] } },
          { afterMs: 300 },
          { text: "after" },
          // The turn goes on to make another call the host must approve: the generation
          // that asks is the one that was disposed, so this is the ask that comes after
          // the reload.
          { call: { id: "c2", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
          { backgroundPermission: { id: "c2", scope: ["outside_directory"] } },
          { afterMs: 300 },
          { text: "end" },
        ],
      ],
    },
    { storage, assert: gate.assert, cancelSettleMs: 300 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = h.settle({ prompt: conversation("one", "two") });
  await gate.asked;
  // Reloaded while OpenCode still owns the approval prompt.
  await h.dispose();
  // The prompt is the host's, not the generation's: it is still answerable, and so is
  // the one the turn asks for afterwards.
  gate.allow();

  await waitFor(() => (h.entries("permission-answer").length > 1 ? true : undefined));
  const answers = h.entries("permission-answer");
  assert.equal(answers.length, 2, "both asks were answered, the second after the reload");
  for (const answer of answers) {
    const answered = answer.answer as { outcome: { outcome: string; optionId?: string } };
    assert.equal(answered.outcome.outcome, "selected");
    assert.equal(answered.outcome.optionId, "allow_once");
  }

  // The turn is not fenced by the reload: it finishes what it was doing, including the
  // call it had not asked about yet.
  const done = await second;
  assert.equal(done.error, undefined);
  assert.equal(text(done.parts), "afterend");
  assert.equal(finish(done.parts)?.finishReason.raw, "end_turn", "the turn ends on its own answer");
  assert.ok(!h.entries("recv").some((entry) => entry.method === "session/cancel"), "the reload sent no cancel");
  assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "the turn was not fenced");
});

test("an ask the host refuses after a reload is not read as the user rejecting it", async () => {
  const storage = new MemoryStorage();
  const gate = gated();
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        [
          { call: { id: "c1", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
          { backgroundPermission: { id: "c1", scope: ["outside_directory"] } },
          { afterMs: 300 },
          { text: "after" },
        ],
      ],
    },
    { storage, assert: gate.assert, cancelSettleMs: 300 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = h.settle({ prompt: conversation("one", "two") });
  await gate.asked;
  await h.dispose();
  // The host cancels the prompt with the generation it belonged to, and says so as its
  // deny-all fallback: nobody answered it, so it is not the user's decision.
  gate.abandoned();

  await waitFor(() => (h.entries("permission-answer").length > 0 ? true : undefined));
  assert.equal(
    (
      h.entries("permission-answer")[0]!.answer as { outcome: { outcome: string } }
    ).outcome.outcome,
    "cancelled",
  );

  const done = await second;
  assert.equal(done.error, undefined);
  // No "The user rejected ..." line, and no fence: the run continues without the tool.
  assert.equal(text(done.parts), "after");
  assert.equal(finish(done.parts)?.finishReason.raw, "end_turn");
  assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "the turn was not fenced");
  assert.ok(!h.entries("recv").some((entry) => entry.method === "session/cancel"), "no cancel was sent");
  assert.equal(
    h.events.some((entry) => entry.event === "permission.abandoned"),
    true,
    "the refusal is recorded as the generation leaving, not as a rejection",
  );
});

test("a real refusal after a reload still ends the turn with its reason", async () => {
  const storage = new MemoryStorage();
  const gate = gated();
  const h = harness(
    {
      turns: [
        [{ text: "a" }],
        [
          { call: { id: "c1", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
          { backgroundPermission: { id: "c1", scope: ["outside_directory"] } },
          { afterMs: 300 },
          { text: "after" },
        ],
      ],
    },
    { storage, assert: gate.assert, cancelSettleMs: 300 },
  );
  await h.drive({ prompt: userPrompt("one") });
  const second = h.settle({ prompt: conversation("one", "two") });
  await gate.asked;
  await h.dispose();
  // A rule refused it, or the user rejected it with feedback: that carries a reason,
  // so the reload changes nothing — the reason reaches the model and the turn ends.
  gate.deny();

  await waitFor(() => (h.entries("permission-answer").length > 0 ? true : undefined));
  assert.equal(
    (
      h.entries("permission-answer")[0]!.answer as { outcome: { optionId?: string } }
    ).outcome.optionId,
    "reject_once",
  );

  const done = await second;
  assert.equal(done.error, undefined);
  assert.match(text(done.parts), /The user rejected Vibe's request to run "read_file": denied by a rule/);
  assert.ok(h.events.some((entry) => entry.event === "turn.fenced"), "a refusal still fences the turn");
  assert.ok(!h.events.some((entry) => entry.event === "permission.abandoned"));
});

// ---------------------------------------------------------------------------
// reconciling a stranded marker
// ---------------------------------------------------------------------------

// The row a host leaves behind when it died between accepting and recording.
// `messages` is how many user messages Vibe had accepted when the marker was written.
function stranded(storage: MemoryStorage, prior: number, inflight: number, messages: number): void {
  const users = conversation("one", "two");
  storage.values.set(STORAGE_SESSION + "session-1", {
    vibeSessionId: FIRST,
    ...(prior === 0 ? {} : { seen: seenOf(users, prior) }),
    messages,
    inflight: { ...seenOf(users, inflight), messages },
  });
}

test("a replay that ends with the marker's payload admits the turn and sends only what follows", async () => {
  const storage = new MemoryStorage();
  // The session was seeded, so one user message was accepted before the marker.
  stranded(storage, 1, 2, 1);
  // The reopened session replays what it holds: the seed, then the second message
  // as the follow-up prompt that carried it. Two messages for one accepted before.
  const users = transcript(conversation("one", "two")).users;
  const replayed = [
    { accept: transcript(conversation("one")).seed, messageId: "u1" },
    { accept: users.slice(1, 2).join("\n"), messageId: "u2" },
  ];
  const h = harness({ load: { replay: replayed }, turns: [[{ text: "third" }]] }, { storage });

  const third = await h.settle({ prompt: conversation("one", "two", "three") });
  assert.equal(third.error, undefined);
  assert.equal(h.entries("recv").filter((entry) => entry.method === "session/load").length, 1);
  assert.equal(h.prompts().length, 1);
  assert.ok(h.prompts()[0]!.includes("three"));
  assert.ok(!h.prompts()[0]!.includes("two"));
  // The delivered count caught up with the marker and then followed the turn.
  const row = storage.values.get(STORAGE_SESSION + "session-1") as {
    vibeSessionId: string;
    seen: { count: number; hash: string };
    messages: number;
    inflight?: unknown;
  };
  assert.equal(row.vibeSessionId, FIRST);
  assert.equal(row.seen.count, 3);
  assert.equal(typeof row.seen.hash, "string");
  assert.equal(row.messages, 3);
  assert.equal(row.inflight, undefined);
  assert.deepEqual(Object.keys(row).sort(), ["messages", "seen", "vibeSessionId"]);
  await h.dispose();
});

test("a replay that does not prove the marker's payload keeps the refusal and sends nothing", async () => {
  const cases: ReadonlyArray<ReadonlyArray<{ readonly accept: string }>> = [
    // A different message: the history was rewritten somewhere else.
    [{ accept: "<user>\nsomething else\n</user>" }],
    // No user message at all: a compacted or trimmed replay.
    [],
  ];
  for (const replay of cases) {
    const storage = new MemoryStorage();
    stranded(storage, 1, 2, 1);
    const h = harness({ load: { replay }, turns: [[{ text: "never" }]] }, { storage });

    const result = await h.settle({ prompt: conversation("one", "two", "three") });
    assert.ok(String((result.error as Error).message).includes("does not contain the message"));
    assert.deepEqual(h.prompts(), []);
    // The marker stays: what the previous request did is still unknown here.
    assert.equal((storage.values.get(STORAGE_SESSION + "session-1") as { inflight: { count: number } }).inflight.count, 2);
    await h.dispose();
  }
});

test("an identical message cannot stand in for the request that never arrived", async () => {
  // "Fix the bug", then "Continue" accepted, then a second "Continue" marked and
  // never accepted. Both follow-ups render to exactly the same text, so the replay's
  // last message is indistinguishable from the pending one by content alone.
  const users = transcript(conversation("Fix the bug", "Continue", "Continue")).users;
  const pending = conversation("Fix the bug", "Continue", "Continue");
  const row = (messages: number) => ({
    vibeSessionId: FIRST,
    seen: seenOf(pending, 2),
    messages,
    inflight: { ...seenOf(pending, 3), messages },
  });
  const replayed = [
    { accept: transcript(conversation("Fix the bug")).seed, messageId: "u1" },
    { accept: users.slice(1, 2).join("\n"), messageId: "u2" },
  ];

  // Vibe holds two user messages: the payload of the marker is not among them, even
  // though the last one reads the same, so the session stays refused.
  const refusedStorage = new MemoryStorage();
  refusedStorage.values.set(STORAGE_SESSION + "session-1", row(2));
  const refused = harness({ load: { replay: replayed }, turns: [[{ text: "never" }]] }, { storage: refusedStorage });
  const result = await refused.settle({ prompt: conversation("Fix the bug", "Continue", "Continue", "Go on") });
  assert.ok(String((result.error as Error).message).includes("does not contain the message"));
  assert.deepEqual(refused.prompts(), []);
  assert.equal((refusedStorage.values.get(STORAGE_SESSION + "session-1") as { messages: number }).messages, 2);
  await refused.dispose();

  // The same row, once Vibe really holds the third message, is admitted.
  const provedStorage = new MemoryStorage();
  provedStorage.values.set(STORAGE_SESSION + "session-1", row(2));
  const proved = harness(
    { load: { replay: [...replayed, { accept: users[2], messageId: "u3" }] }, turns: [[{ text: "went on" }]] },
    { storage: provedStorage },
  );
  const third = await proved.settle({ prompt: conversation("Fix the bug", "Continue", "Continue", "Go on") });
  assert.equal(third.error, undefined);
  assert.equal(proved.prompts().length, 1);
  assert.ok(proved.prompts()[0]!.includes("Go on"));
  assert.ok(!proved.prompts()[0]!.includes("Continue"));
  const rowAfter = provedStorage.values.get(STORAGE_SESSION + "session-1") as {
    seen: { count: number };
    messages: number;
  };
  assert.equal(rowAfter.seen.count, 4);
  assert.equal(rowAfter.messages, 4);
  await proved.dispose();
});

test("a seed row is recovered only when the replay ends with the seed's own tail", async () => {
  const request = conversation("one", "two", "three");
  // A marker written for the seed of a new session: no delivered count, and nothing
  // accepted before it.
  const seed = transcript(conversation("one", "two")).seed;

  const carrying = new MemoryStorage();
  stranded(carrying, 0, 2, 0);
  const h = harness({ load: { replay: [{ accept: seed }] }, turns: [[{ text: "third" }]] }, { storage: carrying });
  const third = await h.settle({ prompt: request });
  assert.equal(third.error, undefined);
  assert.equal(h.prompts().length, 1);
  // The seed's own messages are the first two, so only the third is sent.
  assert.ok(h.prompts()[0]!.includes("three"));
  assert.ok(!h.prompts()[0]!.includes("two"));
  await h.dispose();

  const trimmed = new MemoryStorage();
  stranded(trimmed, 0, 2, 0);
  const other = harness(
    { load: { replay: [{ accept: "<user>\none\n</user>" }] }, turns: [[{ text: "never" }]] },
    { storage: trimmed },
  );
  const refused = await other.settle({ prompt: request });
  assert.ok(String((refused.error as Error).message).includes("does not contain the message"));
  assert.deepEqual(other.prompts(), []);
  await other.dispose();
});

// ---------------------------------------------------------------------------
// generation routing
// ---------------------------------------------------------------------------

test("a cached model of a retired generation runs on the live one, and refuses without one", async () => {
  const first = harness({ turns: [[{ text: "first" }]] });
  const second = harness({ turns: [[{ text: "second" }]] });
  register("generation-one", first.sessions);
  register("generation-two", second.sessions);
  // The model OpenCode cached while the first generation was live.
  const cached = new VibeLanguageModel("test-model");
  retire("generation-one", first.sessions);

  const live = await collect((await cached.doStream({ prompt: userPrompt("hello"), headers: headersFor("generation-two") })).stream);
  assert.equal(text(live), "second");
  assert.deepEqual(first.log(), []);
  assert.equal(second.prompts().length, 1);

  // No generation at all: nothing backs the model, and no child is started.
  const refused = await collect((await cached.doStream({ prompt: userPrompt("hello"), headers: headersFor() })).stream);
  assert.equal(errors(refused).length, 1);
  assert.ok(String(errors(refused)[0]?.error).includes("no live plugin generation"));
  assert.equal(second.prompts().length, 1);

  retire("generation-two", second.sessions);
  await first.dispose();
  await second.dispose();
});

// ---------------------------------------------------------------------------
// attached images
// ---------------------------------------------------------------------------

// An attached image is a prompt content block, not a filename and not a hint
// (ARCHITECTURE §3.2). What a prompt may carry is the runtime's own answer, so the
// capability decides between a real block and today's text placeholder.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const withImage = (text: string, mediaType = "image/png", data: string = PNG): LanguageModelV3Prompt => [
  { role: "user", content: [{ type: "text", text }, { type: "file", mediaType, data }] },
];

const sent = (h: Harness, index = 0) => {
  const prompts = h.entries("recv").filter((entry) => entry.method === "session/prompt");
  return (prompts[index]?.prompt ?? []) as Array<Record<string, unknown>>;
};

test("an image the runtime advertises travels as its own ACP block", async () => {
  const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] });
  await h.settle({ prompt: withImage("what is this") });

  const blocks = sent(h);
  assert.deepEqual(blocks.map((block) => block.type), ["text", "image"]);
  // Byte for byte what OpenCode handed over: no re-encoding, no path.
  assert.equal(blocks[1]!.type, "image");
  assert.equal(blocks[1]!.mimeType, "image/png");
  assert.equal(blocks[1]!.data, PNG);
  // The text render keeps its label either way, so the lineage hash does not
  // depend on what the installed runtime happens to support.
  assert.ok(String(blocks[0]!.text).includes("[attachment: image/png]"));
  await h.dispose();
});

test("a runtime that advertises no image keeps the placeholder and sends text only", async () => {
  const h = harness({ turns: [[{ text: "seen" }]] });
  await h.settle({ prompt: withImage("what is this") });

  const blocks = sent(h);
  assert.deepEqual(blocks.map((block) => block.type), ["text"]);
  assert.ok(String(blocks[0]!.text).includes("[attachment: image/png]"));
  await h.dispose();
});

test("an image is delivered once, not again on the next turn", async () => {
  const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] });
  await h.settle({ prompt: withImage("first") });
  await h.settle({
    prompt: [...withImage("first"), { role: "user", content: [{ type: "text", text: "second" }] }],
  });

  assert.deepEqual(sent(h, 0).map((block) => block.type), ["text", "image"]);
  // The replayed heart of this file's contract: only the newly admitted message.
  assert.deepEqual(sent(h, 1).map((block) => block.type), ["text"]);
  assert.ok(String(sent(h, 1)[0]!.text).includes("second"));
  await h.dispose();
});

test("a non-image attachment stays a text placeholder", async () => {
  const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] });
  await h.settle({ prompt: withImage("a document", "application/pdf", "JVBERi0=") });

  const blocks = sent(h);
  assert.deepEqual(blocks.map((block) => block.type), ["text"]);
  assert.ok(String(blocks[0]!.text).includes("[attachment: application/pdf]"));
  await h.dispose();
});

test("a model whose catalogue says no vision drops the image, even when the runtime takes them", async () => {
  // The runtime advertises that it accepts image blocks, but the selected model's
  // catalogue entry says it cannot: the prompt may not carry the image, because
  // OpenCode registered that model as text-only and an ACP prompt that disagrees
  // with it would fail on unsupported input. The capability is the intersection of
  // the runtime's answer and the model's, so the image degrades to its text
  // placeholder rather than travelling to a model that would reject it.
  const h = harness(
    { imageCapability: true, turns: [[{ text: "seen" }]] },
    { limits: { context: () => undefined, vision: (modelID) => (modelID === "test-model" ? false : undefined) } },
  );
  await h.settle({ prompt: withImage("what is this") });

  const blocks = sent(h);
  assert.deepEqual(blocks.map((block) => block.type), ["text"]);
  // The attachment is still named in the text, so nothing is lost from the
  // conversation: the image is dropped, not the message.
  assert.ok(String(blocks[0]!.text).includes("[attachment: image/png]"));
  await h.dispose();

  // The same request on a model the catalogue does not mark vision-less keeps the
  // image: a catalogue silent about the model leaves the runtime's answer standing.
  const allowed = harness({ imageCapability: true, turns: [[{ text: "seen" }]] }, {
    limits: { context: () => undefined, vision: () => undefined },
  });
  await allowed.settle({ prompt: withImage("what is this") });
  assert.deepEqual(sent(allowed).map((block) => block.type), ["text", "image"]);
  await allowed.dispose();
});

// A real 1x1 blue PNG, byte-different from `PNG` (a 1x1 red one) and the same media
// type, so the two messages render to identical text and only the payload differs.
const OTHER_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC";

test("the same text carrying a different image is not the message already delivered", async () => {
  // The text render can only say `[attachment: image/png]`, so the lineage check
  // needs the payload's fingerprint: without it the second message hashes exactly
  // like the first, reads as already delivered, and its image is never sent.
  const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] });
  const first = await h.settle({ prompt: withImage("what is this") });
  assert.equal(first.error, undefined);

  const swapped = await h.settle({ prompt: withImage("what is this", "image/png", OTHER_PNG) });
  assert.equal(swapped.error, undefined);

  // A changed payload is a different conversation, so this restarts and seeds the
  // visible history rather than being dropped as a duplicate.
  assert.equal(h.events.some((entry) => entry.event === "session.restarted"), true);
  const blocks = sent(h, 1);
  assert.deepEqual(blocks.map((block) => block.type), ["text", "image"]);
  assert.equal(blocks[1]!.type, "image");
  assert.equal(blocks[1]!.mimeType, "image/png");
  assert.equal(blocks[1]!.data, OTHER_PNG);
  await h.dispose();
});

test("a text-only conversation keeps extending, so older records still match", async () => {
  // A message with no image keys to its own rendered text, which is exactly what a
  // record written before fingerprints existed hashed. If that changed, every
  // existing session would restart on its next turn.
  const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }], [{ text: "c" }]] });
  const textPrompt = (value: string): LanguageModelV3Prompt => [
    { role: "user", content: [{ type: "text", text: value }] },
  ];
  await h.settle({ prompt: textPrompt("one") });
  await h.settle({ prompt: [...textPrompt("one"), ...textPrompt("two")] });
  await h.settle({ prompt: [...textPrompt("one"), ...textPrompt("two"), ...textPrompt("three")] });

  assert.equal(h.events.some((entry) => entry.event === "session.restarted"), false);
  // Only the newly admitted message of each turn, which is the reuse being proven.
  assert.deepEqual(sent(h, 1).map((block) => block.type), ["text"]);
  assert.ok(String(sent(h, 1)[0]!.text).includes("two"));
  assert.ok(!String(sent(h, 1)[0]!.text).includes("one"));
  assert.ok(String(sent(h, 2)[0]!.text).includes("three"));
  await h.dispose();
});

test("a prompt never carries more image blocks than the runtime accepts", async () => {
  // Vibe refuses a ninth image block while preparing the prompt, with the code it
  // also uses for an in-turn failure, so a cap that regressed would not be visible
  // as an error — it would leave the session uncertain. Nine in, eight sent.
  const h = harness({ imageCapability: true, turns: [[{ text: "seen" }]] });
  const many: LanguageModelV3Prompt = [
    {
      role: "user",
      content: [
        { type: "text", text: "many" },
        ...Array.from({ length: 9 }, () => ({ type: "file" as const, mediaType: "image/png", data: PNG })),
      ],
    },
  ];
  const result = await h.settle({ prompt: many });

  assert.equal(result.error, undefined);
  const blocks = sent(h);
  assert.equal(blocks.filter((block) => block.type === "image").length, 8);
  // Every attachment is still named in the text, so the ninth is degraded to its
  // label rather than lost: nine labels means ten split parts.
  assert.equal(String(blocks[0]!.text).split("[attachment: image/png]").length, 10);
  await h.dispose();
});

test("a restart re-carries the images still visible in the history it re-seeds", async () => {
  // The host rewrote the text of the message but kept the attachment, so the new
  // session is seeded with a history that still shows an image: that image travels
  // again, because this session has never seen it.
  const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] });
  await h.settle({ prompt: withImage("original") });
  await h.settle({ prompt: withImage("rewritten") });

  assert.equal(h.events.some((entry) => entry.event === "session.restarted"), true);
  const blocks = sent(h, 1);
  assert.deepEqual(blocks.map((block) => block.type), ["text", "image"]);
  assert.equal(blocks[1]!.type, "image");
  assert.equal(blocks[1]!.mimeType, "image/png");
  assert.equal(blocks[1]!.data, PNG);
  assert.ok(String(blocks[0]!.text).includes("<opencode-transcript>"));
  await h.dispose();
});

test("a lineage restart carries the new message and replays no delivered image", async () => {
  const h = harness({ imageCapability: true, turns: [[{ text: "a" }], [{ text: "b" }]] });
  await h.settle({ prompt: withImage("original") });
  // The host rewrote the history, so the next request seeds a new Vibe session
  // from the visible transcript — and carries no image, because this message has
  // none: an image already delivered is not fed in again.
  await h.settle({ prompt: [{ role: "user", content: [{ type: "text", text: "edited" }] }] });

  const blocks = sent(h, 1);
  assert.deepEqual(blocks.map((block) => block.type), ["text"]);
  // The seed is the rewritten history and nothing else: the delivered image is
  // not replayed into the new session.
  assert.ok(String(blocks[0]!.text).includes("<opencode-transcript>"));
  assert.ok(!String(blocks[0]!.text).includes("[attachment:"));
  await h.dispose();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** The provider headers core sends, with the generation a test wants routed. */
function headersFor(generation?: string): Record<string, string> {
  return {
    [SESSION_HEADER]: "session-1",
    [KIND_HEADER]: "primary",
    [AGENT_HEADER]: "build",
    ...(generation === undefined ? {} : { [ROUTE_HEADER]: generation }),
  };
}

/** Everything a stream produced, as the language model's own tests collect it. */
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const list: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return list;
    list.push(next.value);
  }
}

/** Every config write, in the order it crossed the wire, as `id:value`. */
function selections(h: Harness): string[] {
  return h.entries("config").map((entry) => `${String(entry.configId)}:${String(entry.value)}`);
}

/** The values written to one config option, in order. */
function writes(h: Harness, configId: string): unknown[] {
  return h
    .entries("config")
    .filter((entry) => entry.configId === configId)
    .map((entry) => entry.value);
}

/** Counts non-overlapping occurrences of `needle` in `haystack`. */
function occurrences(haystack: string, needle: string): number {
  let total = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    total += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return total;
}

/**
 * Whether `promise` settles within `capMs`, so a teardown's boundedness can be
 * asserted instead of waiting it out. The losing race reports `bounded: false`.
 */
function within<T>(
  promise: Promise<T>,
  capMs: number,
): Promise<{ bounded: boolean; value?: T; error?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ bounded: false }>((resolve) => {
    timer = setTimeout(() => resolve({ bounded: false }), capMs);
    timer.unref?.();
  });
  const result = promise.then(
    (value) => ({ bounded: true as const, value }),
    (error: unknown) => ({ bounded: true as const, error }),
  );
  return Promise.race([result, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** A process is alive if `kill(pid, 0)` succeeds (the existence probe). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: gone. EPERM: alive, but not ours to signal — both mean "present".
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid a spawned descendant wrote, or `undefined` while it is still starting. */
function readPidFile(path: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
  return raw.length > 0 ? Number(raw) : undefined;
}

// ---------------------------------------------------------------------------
// the relay's typed denial (P2-4)
// ---------------------------------------------------------------------------
//
// The provider path relays one Vibe ask to the public Effect assertion and must
// keep the typed denial distinct from a plain rejection. A deny rule or a
// rejection with feedback arrives as a `Tool.Error` CARRYING THE REASON; the
// turn must end carrying it, not as a blind `reject_once` the model never reads.

const askCall = { call: { id: "c1", tool: "bash", input: { command: "npm test" } } };
const askPermission = { permission: { id: "c1" } };

/** The option id the fake was answered with for one call, or the ACP outcome. */
function answerOptionId(h: Harness, id: string): string | undefined {
  const entry = h.entries("permission-answer").find((candidate) => candidate.id === id);
  if (!entry) return undefined;
  const outcome = (entry.answer as { outcome?: { optionId?: string; outcome?: string } }).outcome;
  return outcome?.optionId ?? outcome?.outcome;
}

test("a deny rule / rejection with feedback fences the turn and carries the reason to the model", async () => {
  // OpenCode's contract: a deny rule or a rejection with feedback fails the
  // assertion with a Tool.Error whose message is the reason. The provider path
  // used to reduce that to the string "denied" and drop the reason; the turn now
  // must fence AND surface the reason as text so the model reads why it stopped.
  const toolError: import("../../src/provider/permission.ts").Assert = () =>
    Effect.fail(Object.assign(new Error("no — do not write to prod, use staging"), { name: "Tool.Error" }));
  const h = harness(
    { turns: [[askCall, askPermission, { afterMs: 5_000 }, { text: "done" }]] },
    { assert: toolError, cancelSettleMs: 300 },
  );
  const result = await h.settle({ prompt: userPrompt("run the tests") });
  assert.equal(answerOptionId(h, "c1"), "reject_once", "the request is answered reject_once");
  assert.ok(h.events.some((entry) => entry.event === "turn.fenced"), "the turn is fenced, not left to limp on");
  assert.match(text(result.parts), /do not write to prod, use staging/, "the reason reached the model-facing text");
  // A decision the host just made is a normal stop for the host, not a provider failure.
  assert.equal(finish(result.parts)?.finishReason.unified, "stop");
  await h.dispose();
});

test("a plain rejection (no feedback) answers reject_once without fencing or a reason", async () => {
  // A failure that is NOT a Tool.Error carries no reason: it is a one-request
  // reject_once, and the turn is NOT fenced — Vibe takes a different approach.
  const plain: import("../../src/provider/permission.ts").Assert = () =>
    Effect.fail(new Error("the user rejected the request"));
  const h = harness({ turns: [[askCall, askPermission, { text: "done" }]] }, { assert: plain });
  const result = await h.settle({ prompt: userPrompt("run the tests") });
  assert.equal(answerOptionId(h, "c1"), "reject_once", "the request is answered reject_once");
  assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "no reason to surface, so no fence");
  // No host-side denial text (the "user rejected ... reason" notice) reaches the
  // model: Vibe's own refusal message is its, not this host's reason.
  assert.doesNotMatch(text(result.parts), /rejected Vibe's request/, "no denial reason leaks into the model's text");
  assert.equal(finish(result.parts)?.finishReason.raw, "end_turn", "the turn continues and completes");
  await h.dispose();
});

test("dispose: a turn in flight is left to finish, not fenced", async () => {
  const h = harness({ turns: [[{ text: "one" }, { afterMs: 300 }, { text: "two" }]] });
  try {
    const running = h.drive({ prompt: userPrompt("go") });
    await waitFor(() => h.entries("recv").find((entry) => entry.method === "session/prompt"));
    const at = Date.now();
    await h.sessions.dispose();
    const held = Date.now() - at;
    const parts = await running;
    assert.ok(held < 200, `dispose held the running turn for ${held} ms`);
    assert.equal(text(parts), "onetwo", "the turn keeps the answer it was producing");
    assert.equal(finish(parts)?.finishReason.raw, "end_turn", "it ends as a normal stop, not a cancel");
    assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "the turn was not fenced");
    assert.ok(!h.entries("recv").some((entry) => entry.method === "session/cancel"), "no cancel was sent");
    await h.sessions.orphanSettled();
    assert.ok(h.events.some((entry) => entry.event === "turn.queued"), "the turn did run");
  } finally {
    await h.dispose();
  }
});

test("dispose: a replacement generation waits for the turn the old one left running", async () => {
  const first = harness({ turns: [[{ text: "slow" }, { afterMs: 300 }, { text: "done" }]] });
  const second = harness({ turns: [[{ text: "next" }]] });
  try {
    const one = first.drive({ prompt: userPrompt("go"), sessionID: "shared-session" });
    await waitFor(() => first.entries("recv").find((entry) => entry.method === "session/prompt"));
    await first.sessions.dispose();
    let started = false;
    const two = second.drive({ prompt: userPrompt("go"), sessionID: "shared-session" }).then((parts) => {
      started = true;
      return parts;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(started, false, "the replacement generation waits for the running turn");
    assert.equal(text(await one), "slowdone");
    assert.equal(text(await two), "next");
  } finally {
    await first.dispose();
    await second.dispose();
  }
});

test("a disposal nothing replaces ends the child it left running", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    { turns: [[{ text: "working" }, { afterMs: 60_000 }]] },
    { storage, cancelSettleMs: 100, orphanGraceMs: 150 },
  );
  const stop = new AbortController();
  const turn = h.settle({ prompt: userPrompt("one"), signal: stop.signal });
  await waitFor(() => (h.prompts().length === 1 ? true : undefined));
  // A disposal with no successor activation is a shutdown, not a reload: the turn's
  // reader is gone with the host, so the child must not keep working unobserved.
  await h.dispose();
  await waitFor(() => (h.events.some((entry) => entry.event === "orphans.ended") ? true : undefined), 5_000);
  await turn;
  await waitFor(() => (h.events.some((entry) => entry.event === "child.exited") ? true : undefined), 5_000);
  assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "the grace ends the child, it does not fence");
});

test("a successor activation keeps the child the reload left running", async () => {
  const storage = new MemoryStorage();
  const h = harness(
    { turns: [[{ text: "working" }, { afterMs: 60_000 }]] },
    { storage, cancelSettleMs: 100, orphanGraceMs: 150 },
  );
  const stop = new AbortController();
  try {
    const turn = h.settle({ prompt: userPrompt("one"), signal: stop.signal });
    await waitFor(() => (h.prompts().length === 1 ? true : undefined));
    await h.dispose();
    // A reload: the replacement registers at once, so the grace must not end anything.
    register("replacement", h.sessions);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(!h.events.some((entry) => entry.event === "orphans.ended"), "a replaced generation ends nothing");
    assert.ok(!h.events.some((entry) => entry.event === "child.exited"), "the child is still running");
  } finally {
    retire("replacement", h.sessions);
    stop.abort();
    await h.dispose();
    await h.sessions.orphanSettled();
  }
});

test("a reload during turn setup leaves the turn running", async () => {
  const storage = new MemoryStorage();
  let asked = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let cwd = "";
  const h = harness(
    { turns: [[{ text: "after the reload" }]] },
    {
      storage,
      directory: async () => {
        asked = true;
        await gate;
        return cwd;
      },
    },
  );
  cwd = h.cwd;
  const turn = h.settle({ prompt: userPrompt("one") });
  await waitFor(() => (asked ? true : undefined));
  // Disposed while this turn was still reading the session: it was admitted before the
  // reload, so it finishes its setup and runs.
  await h.dispose();
  release();

  const done = await turn;
  assert.equal(done.error, undefined);
  assert.equal(text(done.parts), "after the reload");
  assert.equal(finish(done.parts)?.finishReason.raw, "end_turn");
  assert.equal(h.prompts().length, 1, "the child was started after the disposal");
  assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"));
});
