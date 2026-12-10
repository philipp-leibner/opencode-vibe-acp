// The `vibe` integration's one-time connection (index.ts `connectOnce`).
//
// A provider whose integration has no connection is inactive in OpenCode, and
// OpenChamber hides its models; the plugin connects the Vibe login once. A
// connection the user removes must stay removed, and the many activations of one
// server must not each create one.

import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";

import { connectOnce } from "../../index.ts";
import { LOGIN_METHOD_ID, PROVIDER_ID, STORAGE_CONNECTED } from "../../src/provider/config.ts";

const CONNECTING = Symbol.for("opencode-vibe-acp.connect-once.v1");

interface Fake {
  readonly ctx: never;
  readonly connects: Array<Record<string, unknown>>;
  readonly storage: Map<string, unknown>;
  connections: number;
  registered: boolean;
}

function fake(options: { connections?: number; registered?: boolean; flag?: boolean } = {}): Fake {
  const state: Fake = {
    ctx: undefined as never,
    connects: [],
    storage: new Map(options.flag ? [[STORAGE_CONNECTED, true]] : []),
    connections: options.connections ?? 0,
    registered: options.registered ?? true,
  };
  const ctx = {
    storage: {
      get: (key: string) => Effect.sync(() => state.storage.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void state.storage.set(key, value)),
    },
    integration: {
      get: (input: { integrationID: string }) =>
        Effect.sync(() => {
          assert.equal(input.integrationID, PROVIDER_ID);
          return {
            location: { directory: "/" },
            data: {
              id: PROVIDER_ID,
              name: "Vibe",
              methods: state.registered ? [{ id: LOGIN_METHOD_ID, type: "external", label: "x" }] : [],
              connections: Array.from({ length: state.connections }, (_, i) => ({ id: `cred_${i}` })),
            },
          };
        }),
      connect: {
        external: (input: Record<string, unknown>) =>
          Effect.sync(() => {
            state.connects.push(input);
            state.connections += 1;
          }),
      },
    },
  };
  return Object.assign(state, { ctx: ctx as never });
}

function reset(): void {
  delete (globalThis as Record<symbol, unknown>)[CONNECTING];
}

test("the first activation connects the Vibe login and records it", async () => {
  reset();
  const f = fake();
  await Effect.runPromise(connectOnce(f.ctx));
  assert.equal(f.connects.length, 1);
  assert.equal(f.connects[0]!.integrationID, PROVIDER_ID);
  assert.equal(f.connects[0]!.methodID, LOGIN_METHOD_ID);
  assert.equal(f.storage.get(STORAGE_CONNECTED), true);
});

test("a connection the user removed is not recreated", async () => {
  reset();
  const f = fake({ flag: true });
  await Effect.runPromise(connectOnce(f.ctx));
  assert.equal(f.connects.length, 0);
});

test("an existing connection is kept and only recorded", async () => {
  reset();
  const f = fake({ connections: 1 });
  await Effect.runPromise(connectOnce(f.ctx));
  assert.equal(f.connects.length, 0);
  assert.equal(f.storage.get(STORAGE_CONNECTED), true);
});

test("the activations of one server connect once between them", async () => {
  reset();
  const f = fake();
  await Effect.runPromise(Effect.all([connectOnce(f.ctx), connectOnce(f.ctx), connectOnce(f.ctx)], { concurrency: "unbounded" }));
  assert.equal(f.connects.length, 1);
});

test("a method that never registers records nothing, and a later activation tries again", async () => {
  reset();
  const f = fake({ registered: false });
  await Effect.runPromise(connectOnce(f.ctx));
  assert.equal(f.connects.length, 0);
  assert.equal(f.storage.has(STORAGE_CONNECTED), false);
  f.registered = true;
  await Effect.runPromise(connectOnce(f.ctx));
  assert.equal(f.connects.length, 1);
});
