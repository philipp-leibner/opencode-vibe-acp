// Native compaction: Vibe's own `/compact` command supplies the summary, and
// the next primary turn reseeds from OpenCode's window instead of mixing two
// differently compacted histories.

import assert from "node:assert/strict";
import { test } from "node:test";

import { STORAGE_SESSION } from "../../src/provider/config.ts";
import { conversation, finish, harness, text, toolCalls, userPrompt } from "./harness.ts";

const MAPPING = STORAGE_SESSION + "session-1";

function sessionStarts(h: ReturnType<typeof harness>): number {
  return h.entries("recv").filter((entry) => entry.method === "session/new").length;
}

test("native compaction streams Vibe's summary and reseeds from OpenCode's checkpoint", async () => {
  const h = harness({
    silent: true,
    turns: [
      [{ text: "first answer" }],
      [{ compact: { id: "compact-1", summary: "Checkpoint summary" } }],
      [{ text: "next answer" }],
    ],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const compacted = await h.drive({ kind: "compaction", prompt: conversation("one") });

    assert.equal(text(compacted), "Checkpoint summary");
    assert.equal(toolCalls(compacted).length, 0);
    assert.equal(finish(compacted)!.finishReason.unified, "stop");
    assert.deepEqual(h.prompts().slice(1), ["/compact"]);
    assert.equal(sessionStarts(h), 1, "compaction reuses the existing Vibe session");
    assert.equal(h.storage.values.has(MAPPING), false, "the old mapping is invalidated");

    const next = await h.drive({ prompt: conversation("Checkpoint summary", "two") });
    assert.equal(text(next), "next answer");
    assert.equal(h.prompts().length, 3);
    assert.ok(h.prompts()[2]!.includes("Checkpoint summary"));
    assert.ok(h.prompts()[2]!.includes("two"));
    assert.equal(sessionStarts(h), 2, "the next primary turn starts a fresh Vibe session");
  } finally {
    await h.dispose();
  }
});

test("a failed compaction surfaces the error and reseeds the original history", async () => {
  const h = harness({
    silent: true,
    turns: [
      [{ text: "first answer" }],
      [{ compact: { id: "compact-1", error: "summary unavailable" } }],
      [{ text: "after failure" }],
    ],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const failed = await h.settle({ kind: "compaction", prompt: conversation("one") });

    assert.match(String((failed.error as Error).message), /summary unavailable/);
    assert.equal(text(failed.parts), "");
    assert.equal(h.storage.values.has(MAPPING), false, "a failed attempt cannot leave divergent histories");

    const next = await h.drive({ prompt: conversation("one", "two") });
    assert.equal(text(next), "after failure");
    assert.ok(h.prompts()[2]!.includes("one"));
    assert.ok(h.prompts()[2]!.includes("two"));
    assert.equal(sessionStarts(h), 2);
  } finally {
    await h.dispose();
  }
});

test("a compaction response without a summary is refused", async () => {
  const h = harness({
    silent: true,
    turns: [[{ text: "first answer" }], [{ compact: { id: "compact-1", summary: "" } }]],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const result = await h.settle({ kind: "compaction", prompt: conversation("one") });

    assert.match(String((result.error as Error).message), /without returning a summary/);
    assert.equal(text(result.parts), "");
    assert.equal(h.storage.values.has(MAPPING), false);
  } finally {
    await h.dispose();
  }
});

test("compaction before any Vibe history refuses before starting a child", async () => {
  const h = harness({ turns: [] });
  try {
    const result = await h.settle({ kind: "compaction", prompt: userPrompt("one") });

    assert.match(String((result.error as Error).message), /no Vibe conversation to compact/);
    assert.equal(h.prompts().length, 0);
    assert.equal(sessionStarts(h), 0);
  } finally {
    await h.dispose();
  }
});
