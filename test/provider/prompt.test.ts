import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_IMAGES_PER_PROMPT,
  NOTICE,
  content,
  followUp,
  seedEndsWith,
  transcript,
} from "../../src/provider/prompt.ts";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";

/** A small base64 PNG header (canonical, whole quanta, well under 10 MiB). */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

test("transcript: a text-only prompt seeds a tagged transcript and one user message", () => {
  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "You are a helper." },
    { role: "user", content: [{ type: "text", text: "Hello" }] },
  ];
  const r = transcript(prompt);
  assert.ok(r.seed.includes("<opencode-system>\nYou are a helper.\n</opencode-system>"));
  assert.ok(r.seed.startsWith("<opencode-transcript>"));
  assert.ok(r.seed.endsWith("</opencode-transcript>"));
  assert.deepEqual(r.users, ["<user>\nHello\n</user>"]);
  assert.deepEqual(r.keys, ["<user>\nHello\n</user>"]);
  assert.deepEqual(r.userImages, [[]]);
});

test("transcript: reasoning parts are dropped from the render, tool parts are tagged", () => {
  const prompt: LanguageModelV3Prompt = [
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking hard" },
        { type: "text", text: "do it" },
        { type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "ls" } },
      ],
    },
  ];
  const r = transcript(prompt);
  assert.ok(!r.seed.includes("thinking hard"));
  assert.ok(r.seed.includes("do it"));
  assert.ok(r.seed.includes('<tool-call id="c1" name="bash">'));
});

test("transcript: an image file travels as a block and changes the lineage key", () => {
  const withImage: LanguageModelV3Prompt = [
    { role: "user", content: [{ type: "text", text: "look" }, { type: "file", mediaType: "image/png", data: PNG }] },
  ];
  const plain: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "look" }] }];
  const r = transcript(withImage);
  assert.equal(r.userImages[0]!.length, 1);
  assert.equal(r.userImages[0]![0]!.data, PNG);
  assert.equal(r.userImages[0]![0]!.mimeType, "image/png");
  // The key is not the text: it carries the image fingerprint.
  assert.notEqual(r.keys[0], "<user>\n[attachment: image/png]\n</user>");
  assert.ok(r.keys[0]!.includes("\u0000"));
  // The text render keeps the placeholder either way.
  assert.ok(r.seed.includes("[attachment: image/png]"));
  // A plain message keeps the render as its key.
  assert.equal(transcript(plain).keys[0], "<user>\nlook\n</user>");
});

test("transcript: two different images of one media type have different keys", () => {
  const otherPng = PNG.slice(0, 8) + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const a = transcript([{ role: "user", content: [{ type: "file", mediaType: "image/png", data: PNG }] }]);
  const b = transcript([{ role: "user", content: [{ type: "file", mediaType: "image/png", data: otherPng }] }]);
  assert.ok(a.keys[0]!.includes("\u0000"));
  assert.notEqual(a.keys[0], b.keys[0], "a swapped image changes the key even though the render is alike");
});

test("transcript: out-of-bounds media and a URL are placeholders, never blocks", () => {
  const prompt: LanguageModelV3Prompt = [
    {
      role: "user",
      content: [
        { type: "file", mediaType: "image/svg+xml", data: "<svg/>" },
        { type: "file", mediaType: "image/png", data: new URL("https://example.com/a.png") },
      ],
    },
  ];
  const r = transcript(prompt);
  assert.equal(r.userImages[0]!.length, 0);
  assert.ok(r.seed.includes("[attachment: image/svg+xml]"));
  assert.ok(r.seed.includes("[attachment: image/png]"));
});

test("transcript: a non-canonical or oversized payload is not forwarded", () => {
  const nonCanonical = transcript([
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: "abc" }] }, // length % 4 !== 0
  ]);
  assert.equal(nonCanonical.userImages[0]!.length, 0);
  const paddedBad = transcript([
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: "AAAA=AAA" }] }, // interior padding
  ]);
  assert.equal(paddedBad.userImages[0]!.length, 0);
});

test("followUp, seedEndsWith and NOTICE are the documented shapes", () => {
  assert.equal(followUp(["<user>\na\n</user>", "<user>\nb\n</user>"]), "<user>\na\n</user>\n<user>\nb\n</user>");
  const last = "<user>\nlast\n</user>";
  assert.equal(seedEndsWith("<opencode-transcript>\n" + last + "\n</opencode-transcript>", last), true);
  assert.equal(seedEndsWith("something else", last), false);
  assert.match(NOTICE, /^The Vibe session was restarted/);
  // No HTML-looking tag and a blank line at the end: the answer that follows must
  // start its own Markdown paragraph, not the tail of an HTML block.
  assert.ok(!NOTICE.includes("<"));
  assert.ok(NOTICE.endsWith("\n\n"));
});

test("content: the text block comes first, then the images", () => {
  const blocks = content("say hi", [{ type: "image", data: PNG, mimeType: "image/png" }]);
  assert.deepEqual(blocks, [
    { type: "text", text: "say hi" },
    { type: "image", data: PNG, mimeType: "image/png" },
  ]);
});

test("MAX_IMAGES_PER_PROMPT is the eight Vibe counts", () => {
  assert.equal(MAX_IMAGES_PER_PROMPT, 8);
});
