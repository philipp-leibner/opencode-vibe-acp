// Turns outlive the generation that started them, so two generations can be asked for
// one session at once. This table is what keeps them in order (`running.ts`).

import assert from "node:assert/strict";
import test from "node:test";

import { exclusive } from "../../src/provider/running.ts";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test("running: turns of one session never overlap, and other sessions do not wait", async () => {
  const order: string[] = [];
  const first = exclusive("session-1", async () => {
    order.push("first:start");
    await tick(40);
    order.push("first:end");
  });
  const second = exclusive("session-1", async () => {
    order.push("second:start");
  });
  const other = exclusive("session-2", async () => {
    order.push("other:start");
  });
  await Promise.all([first, second, other]);
  assert.deepEqual(order.slice(0, 2).sort(), ["first:start", "other:start"], "another session does not queue behind it");
  assert.deepEqual(order.slice(2), ["first:end", "second:start"], "the same session runs in order");
});

test("running: a turn that throws does not hold the next one back", async () => {
  const seen: string[] = [];
  await assert.rejects(
    exclusive("session-3", async () => {
      seen.push("failed");
      throw new Error("refused");
    }),
    /refused/,
  );
  await exclusive("session-3", async () => {
    seen.push("next");
  });
  assert.deepEqual(seen, ["failed", "next"]);
});
