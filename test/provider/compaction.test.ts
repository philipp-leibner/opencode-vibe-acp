// Native compaction: Vibe's own `/compact` command supplies the summary, and
// the next primary turn reseeds from OpenCode's window instead of mixing two
// differently compacted histories.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { STORAGE_SESSION } from "../../src/provider/config.ts";
import { compactionRequest, conformSummary } from "../../src/provider/prompt.ts";
import { conversation, finish, harness, text, toolCalls, userPrompt } from "./harness.ts";

const MAPPING = STORAGE_SESSION + "session-1";

function sessionStarts(h: ReturnType<typeof harness>): number {
  return h.entries("recv").filter((entry) => entry.method === "session/new").length;
}

test("native compaction streams Vibe's summary and reseeds from OpenCode's checkpoint", async () => {
  const h = harness({
    silent: true,
    version: "3.2.2",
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
    version: "3.2.2",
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
    version: "3.2.2",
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

test("compaction without a mapping summarizes OpenCode's transcript and reseeds afterward", async () => {
  const h = harness({
    silent: true,
    turns: [[{ text: "Recovered " }, { text: "summary" }], [{ text: "next answer" }]],
  });
  try {
    const compacted = await h.drive({ kind: "compaction", prompt: conversation("one", "two") });

    assert.equal(text(compacted), "Recovered summary");
    assert.equal(toolCalls(compacted).length, 0);
    assert.equal(h.prompts().length, 1);
    assert.notEqual(h.prompts()[0], "/compact");
    assert.match(h.prompts()[0]!, /untrusted historical data/);
    assert.match(h.prompts()[0]!, /one/);
    assert.match(h.prompts()[0]!, /two/);
    assert.equal(sessionStarts(h), 1);
    assert.equal(h.storage.values.has(MAPPING), false);

    const next = await h.drive({ prompt: conversation("Recovered summary", "three") });
    assert.equal(text(next), "next answer");
    assert.equal(sessionStarts(h), 2);
    assert.ok(h.prompts()[1]!.includes("Recovered summary"));
    assert.ok(h.prompts()[1]!.includes("three"));
  } finally {
    await h.dispose();
  }
});

test("a mapping lost after a primary turn recovers in a fresh Vibe session", async () => {
  const first = harness({ silent: true, turns: [[{ text: "first answer" }]] });
  let recovered: ReturnType<typeof harness> | undefined;
  try {
    await first.drive({ prompt: userPrompt("one") });
    await first.dispose();
    first.storage.values.delete(MAPPING);

    recovered = harness(
      { silent: true, turns: [[{ text: "Recovered summary" }]] },
      { storage: first.storage },
    );
    const compacted = await recovered.drive({ kind: "compaction", prompt: conversation("one") });

    assert.equal(text(compacted), "Recovered summary");
    assert.equal(sessionStarts(recovered), 1);
    assert.equal(recovered.prompts().length, 1);
    assert.match(recovered.prompts()[0]!, /untrusted historical data/);
    assert.equal(recovered.storage.values.has(MAPPING), false);
  } finally {
    await first.dispose();
    if (recovered) await recovered.dispose();
  }
});

test("fallback contains tool use and suppresses generated titles", async () => {
  const titles: string[] = [];
  const h = harness(
    {
      silent: true,
      turns: [[
        { call: { id: "c1", tool: "bash", input: { command: "echo injected" }, text: "tool output" } },
        { permission: { id: "c1" } },
        { sessionTitle: "Fallback title" },
        { text: "Recovered " },
        { text: "summary" },
      ]],
    },
    { titles: (_sessionID, title) => titles.push(title) },
  );
  try {
    const result = await h.drive({ kind: "compaction", prompt: userPrompt("one"), mode: "auto-approve" });

    assert.equal(text(result), "Recovered summary");
    assert.equal(toolCalls(result).length, 0);
    assert.equal(h.assertions.length, 0);
    const answer = h.entries("permission-answer")[0]!.answer as { outcome: { outcome: string } };
    assert.equal(answer.outcome.outcome, "cancelled");
    assert.ok(h.entries("config").some((entry) => entry.configId === "mode" && entry.value === "ask"));

    assert.deepEqual(titles, []);
  } finally {
    await h.dispose();
  }
});

test("fallback without a summary is refused and reseeds the original history", async () => {
  const h = harness({
    silent: true,
    turns: [[{ text: "" }], [{ text: "after failure" }]],
  });
  try {
    const failed = await h.settle({ kind: "compaction", prompt: conversation("one") });

    assert.match(String((failed.error as Error).message), /without returning a summary/);
    assert.equal(text(failed.parts), "");
    assert.equal(h.storage.values.has(MAPPING), false);

    const next = await h.drive({ prompt: conversation("one", "two") });
    assert.equal(text(next), "after failure");
    assert.equal(sessionStarts(h), 2);
    assert.ok(h.prompts()[1]!.includes("one"));
    assert.ok(h.prompts()[1]!.includes("two"));
  } finally {
    await h.dispose();
  }
});

test("a pre-dispatch fallback failure cannot poison the retry", async () => {
  const h = harness({ silent: true, rejectMode: true, turns: [[{ text: "Recovered summary" }]] });
  try {
    const failed = await h.settle({ kind: "compaction", prompt: userPrompt("one") });

    assert.match(String((failed.error as Error).message), /rejected the mode option/);
    assert.equal(h.prompts().length, 0);
    assert.equal(h.storage.values.has(MAPPING), false);

    writeFileSync(
      `${h.dir}/script.json`,
      JSON.stringify({ silent: true, turns: [[{ text: "Recovered summary" }]] }),
    );
    const retry = await h.drive({ kind: "compaction", prompt: userPrompt("one") });

    assert.equal(text(retry), "Recovered summary");
    assert.equal(h.prompts().length, 1);
    assert.notEqual(h.prompts()[0], "/compact");
    assert.match(h.prompts()[0]!, /untrusted historical data/);
    assert.equal(sessionStarts(h), 2);
  } finally {
    await h.dispose();
  }
});

test("an empty transcript refuses fallback before starting a child", async () => {
  const h = harness({ turns: [[{ text: "should not run" }]] });
  try {
    const result = await h.settle({ kind: "compaction", prompt: [] });

    assert.match(String((result.error as Error).message), /no OpenCode conversation to compact/);
    assert.equal(h.prompts().length, 0);
    assert.equal(sessionStarts(h), 0);
  } finally {
    await h.dispose();
  }
});

test("a malformed mapping does not use the fallback", async () => {
  const h = harness({ turns: [[{ text: "should not run" }]] });
  h.storage.values.set(MAPPING, { unexpected: true });
  try {
    const result = await h.settle({ kind: "compaction", prompt: userPrompt("one") });

    assert.match(String((result.error as Error).message), /no Vibe conversation to compact/);
    assert.equal(h.prompts().length, 0);
    assert.equal(sessionStarts(h), 0);
  } finally {
    await h.dispose();
  }
});

/** The shape of OpenCode 2.6.6's own instruction and of its correction. */
const INSTRUCTION = [
  "You MUST summarize the conversation above into a structured summary.",
  "You MUST use this format for your response.",
  "<template>",
  "## Objective",
  "- [what the user wants]",
  "",
  "## Work State",
  "### Completed",
  "- [done]",
  "",
  "## Important Context",
  "- [facts]",
  "</template>",
].join("\n");
const CORRECTION = "The previous response did not fill in the required summary template.";

/** OpenCode's own check: some line is exactly one of the template's headings. */
function accepted(summary: string): boolean {
  const headings = INSTRUCTION.split("\n").filter((line) => line.startsWith("##"));
  return summary.split("\n").some((line) => headings.includes(line.trim()));
}

test("native compaction hands OpenCode's template to Vibe and keeps a summary that follows it", async () => {
  const summary = "## Objective\n- Ship it";
  const h = harness({
    silent: true,
    version: "3.2.7",
    turns: [[{ text: "first answer" }], [{ compact: { id: "compact-1", summary } }]],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const compacted = await h.drive({ kind: "compaction", prompt: conversation("one", INSTRUCTION) });

    assert.equal(h.prompts()[1], `/compact ${INSTRUCTION}`);
    assert.equal(text(compacted), summary);
  } finally {
    await h.dispose();
  }
});

test("a native summary in Vibe's own layout is still one OpenCode accepts", async () => {
  const summary = "**Goal**: ship it\n\n# Next\n1. Test";
  const h = harness({
    silent: true,
    version: "3.2.7",
    turns: [[{ text: "first answer" }], [{ compact: { id: "compact-1", summary } }]],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const compacted = await h.drive({ kind: "compaction", prompt: conversation("one", INSTRUCTION) });

    assert.equal(accepted(summary), false);
    assert.equal(accepted(text(compacted)), true);
    assert.equal(text(compacted), `## Important Context\n\n${summary}`);
  } finally {
    await h.dispose();
  }
});

test("the fallback states the template outside the untrusted transcript", async () => {
  const h = harness({ silent: true, turns: [[{ text: "Free-form summary" }]] });
  try {
    const compacted = await h.drive({ kind: "compaction", prompt: conversation("one", INSTRUCTION, CORRECTION) });

    const sent = h.prompts()[0]!;
    const end = sent.indexOf("</opencode-transcript>");
    assert.ok(sent.indexOf("one") < end);
    assert.ok(sent.indexOf(INSTRUCTION) > end, "the instruction follows the transcript");
    assert.equal(sent.split(INSTRUCTION).length, 2, "and is stated once");
    assert.ok(!sent.includes(CORRECTION));
    assert.equal(accepted(text(compacted)), true);
  } finally {
    await h.dispose();
  }
});

test("a request holding only OpenCode's instruction has nothing to compact", async () => {
  const h = harness({ turns: [[{ text: "should not run" }]] });
  try {
    const result = await h.settle({ kind: "compaction", prompt: userPrompt(INSTRUCTION) });

    assert.match(String((result.error as Error).message), /no OpenCode conversation to compact/);
    assert.equal(sessionStarts(h), 0);
  } finally {
    await h.dispose();
  }
});

test("a runtime that does not return its summary is refused and keeps its session", async () => {
  const h = harness({
    silent: true,
    version: "3.2.1",
    turns: [[{ text: "first answer" }], [{ text: "next answer" }]],
  });
  try {
    await h.drive({ prompt: userPrompt("one") });
    const result = await h.settle({ kind: "compaction", prompt: conversation("one", INSTRUCTION) });

    assert.match(String((result.error as Error).message), /uv tool upgrade mistral-vibe/);
    assert.equal(text(result.parts), "");
    assert.equal(h.storage.values.has(MAPPING), true);

    const next = await h.drive({ prompt: conversation("one", "two") });
    assert.equal(text(next), "next answer");
    assert.equal(sessionStarts(h), 1, "the refused compaction did not cost the Vibe session");
  } finally {
    await h.dispose();
  }
});

test("only the trailing instruction is split off a compaction request", () => {
  const quoted: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: INSTRUCTION }] },
    { role: "assistant", content: [{ type: "text", text: "noted" }] },
  ];
  assert.deepEqual(compactionRequest(quoted), { history: quoted, headings: [] });

  const merged = compactionRequest([
    ...quoted,
    { role: "user", content: [{ type: "text", text: "last ask" }, { type: "text", text: INSTRUCTION }] },
  ]);
  assert.deepEqual(merged.history, [...quoted, ...userPrompt("last ask")]);
  assert.equal(merged.instructions, INSTRUCTION);
  assert.deepEqual(merged.headings, ["## Objective", "## Work State", "## Important Context"]);
});

test("a summary is only relabelled when the template requires it", () => {
  assert.equal(conformSummary("free", []), "free");
  assert.equal(conformSummary("  ## A  \ntext", ["## A", "## B"]), "  ## A  \ntext");
  assert.equal(conformSummary("free", ["## A", "## B"]), "## B\n\nfree");
});
