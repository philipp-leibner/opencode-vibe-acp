import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discover, DiscoveryOutdated, DiscoveryRefused, type CatalogModel, type Discovery } from "../../src/provider/catalog.ts";
import type { Limits } from "../../src/provider/limits.ts";
import { catalogUpdate } from "../../index.ts";
import { CATALOG_VERSION } from "../../src/provider/config.ts";

const here = new URL(".", import.meta.url);
const FAKE_AGENT = fileURLToPath(new URL("../fake/provider-agent.mjs", here));
const scratch = mkdtempSync(join(tmpdir(), "vibe-catalog-"));

const MODELS = [
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["off", "low", "high", "max"] },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash", thinking: ["low", "high", "max"] },
];

test.after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** One scripted fake agent as a real child: its launch args, state dir and wire log. */
function fixture(script: unknown): { args: string[]; stateDir: string } {
  const stateDir = mkdtempSync(join(scratch, "run-"));
  const scriptPath = join(stateDir, "script.json");
  const logPath = join(stateDir, "fake.jsonl");
  writeFileSync(scriptPath, JSON.stringify(script), "utf8");
  writeFileSync(logPath, "", "utf8");
  return { stateDir, args: [FAKE_AGENT, scriptPath, logPath, stateDir] };
}

function log(stateDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(stateDir, "fake.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("discovery: it reports the ids, names and thinking levels Vibe advertises", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  const { models: catalog, image } = await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.deepEqual(catalog.map((m) => m.id), MODELS.map((m) => m.id));
  assert.equal(catalog[0]!.name, "DeepSeek V4.1 Flash");
  assert.equal(catalog[1]!.name, "GLM 5.3 Flash");
  assert.deepEqual(catalog[0]!.thinking, ["off", "low", "high", "max"]);
  assert.deepEqual(catalog[1]!.thinking, ["low", "high", "max"]);
  // The ids are never hardcoded: they came from the fake's advertisement.
  assert.ok(!catalog.some((m) => m.id === "test-model"));
  // No runtime image by default: a text-only `initialize`.
  assert.equal(image, false);
});

test("discovery: a model's window and vision come from the catalogue, and nothing is invented", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  const limits: Limits = {
    context: (id) => (id === "zai-glm-5-3-flash" ? 1_048_576 : undefined),
    vision: (id) => (id === "zai-glm-5-3-flash" ? true : undefined),
  };
  const { models: catalog } = await discover({ command: process.execPath, args: f.args, env: process.env, limits });
  const glm = catalog.find((m) => m.id === "zai-glm-5-3-flash")!;
  assert.equal(glm.context, 1_048_576);
  assert.equal(glm.vision, true);
  // ACP publishes no window: a model the catalogue does not establish carries no
  // `context` at all — the provider default is OpenCode's decision, not this one.
  const deepseek = catalog.find((m) => m.id === "deepseek-v4-1-flash-1017")!;
  assert.equal(deepseek.context, undefined);
  assert.equal("context" in deepseek, false);
  assert.equal(deepseek.vision, undefined);
  assert.equal("vision" in deepseek, false);
});

test("discovery: it reports what the runtime accepts in a prompt", async () => {
  const plain = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  assert.equal((await discover({ command: process.execPath, args: plain.args, env: process.env })).image, false);

  const vision = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], imageCapability: true });
  assert.equal((await discover({ command: process.execPath, args: vision.args, env: process.env })).image, true);
});

test("discovery: no prompt is ever sent", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.equal(log(f.stateDir).filter((entry) => entry.method === "session/prompt").length, 0);
});

test("discovery: the first advertisement predating the catalog is loaded with one write", async () => {
  // initialModels lists only the first model: the remote catalog is not loaded
  // until the first `model` write, which then reveals both.
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  await discover({ command: process.execPath, args: f.args, env: process.env });
  // The wire log shows the model writes: the load write (models[0]) plus one per
  // additional model (the second), which is the whole catalogue traversal, and
  // then the restore of the model the session opened with.
  const writes = log(f.stateDir).filter((entry) => entry.ev === "config" && entry.configId === "model");
  assert.deepEqual(
    writes.map((entry) => entry.value),
    [MODELS[0]!.id, MODELS[1]!.id, MODELS[0]!.id],
  );
});

/** The model and level the fake ends on: the last write of each, else the start. */
function finalSelection(stateDir: string, start: { model: string; thinking: string }) {
  const writes = log(stateDir).filter((entry) => entry.ev === "config");
  let { model, thinking } = start;
  for (const entry of writes) {
    if (entry.configId === "model") model = String(entry.value);
    if (entry.configId === "thinking") thinking = String(entry.value);
  }
  return { model, thinking, writes };
}

test("discovery: the user's model and thinking level are put back after the walk", async () => {
  // A model write persists to ~/.vibe/config.toml in Vibe 3.1.x, so the walk must
  // not leave the user's default on whichever model the catalogue listed last.
  // GLM's first level is `low`; the user had `high`, which a model write resets.
  const f = fixture({
    models: MODELS,
    initialModels: [MODELS[0]!.id],
    currentModel: MODELS[1]!.id,
    currentThinking: "high",
  });
  const { models: catalog } = await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.equal(catalog.length, 2);
  const { model, thinking, writes } = finalSelection(f.stateDir, { model: MODELS[1]!.id, thinking: "high" });
  assert.equal(model, MODELS[1]!.id);
  assert.equal(thinking, "high");
  // The level is written once, last, and only because the model write reset it.
  assert.equal(writes.at(-1)?.configId, "thinking");
  assert.equal(writes.at(-1)?.value, "high");
  assert.equal(writes.filter((entry) => entry.configId === "thinking").length, 1);
});

test("discovery: a level the model write already left in place is not written", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  await discover({ command: process.execPath, args: f.args, env: process.env });
  const { model, thinking, writes } = finalSelection(f.stateDir, { model: MODELS[0]!.id, thinking: "off" });
  assert.equal(model, MODELS[0]!.id);
  assert.equal(thinking, "off");
  assert.equal(writes.filter((entry) => entry.configId === "thinking").length, 0);
});

test("discovery: a walk that fails part-way still puts the user's model back", async () => {
  const f = fixture({
    models: MODELS,
    initialModels: [MODELS[0]!.id],
    currentModel: MODELS[0]!.id,
    rejectModel: MODELS[1]!.id,
  });
  await assert.rejects(discover({ command: process.execPath, args: f.args, env: process.env }));
  const writes = log(f.stateDir).filter((entry) => entry.ev === "config" && entry.configId === "model");
  assert.deepEqual(
    writes.map((entry) => entry.value),
    [MODELS[0]!.id, MODELS[1]!.id, MODELS[0]!.id],
  );
});

test("discovery: an agent with no models is never written to", async () => {
  const f = fixture({ models: [], initialModels: [] });
  await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.equal(log(f.stateDir).filter((entry) => entry.ev === "config").length, 0);
});

test("discovery: an agent that advertises no models yields an empty catalogue, not a failure", async () => {
  const f = fixture({ models: [], initialModels: [] });
  const { models: catalog } = await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.deepEqual(catalog, []);
});

test("discovery: a runtime older than 3.2.0 refuses before any session, as DiscoveryOutdated", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], version: "3.1.5" });
  await assert.rejects(
    discover({ command: process.execPath, args: f.args, env: process.env }),
    (err: Error) =>
      err instanceof DiscoveryOutdated &&
      /older than 3\.2\.0/.test(err.message) &&
      (err as DiscoveryOutdated).version === "3.1.5",
  );
  // The version gate fires after `initialize`, before any session is opened.
  assert.equal(log(f.stateDir).filter((entry) => entry.method === "session/new").length, 0);
});

test("discovery: a runtime newer than the pin is accepted", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], version: "3.3.0" });
  const { models } = await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.deepEqual(
    models.map((model) => model.id),
    MODELS.map((model) => model.id),
  );
});

test("discovery: an already-aborted discovery does not run", async () => {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] });
  const error = await discover({
    command: process.execPath,
    args: f.args,
    env: process.env,
    signal: AbortSignal.abort(),
  })
    .then(() => undefined)
    .catch((cause: unknown) => cause);
  assert.ok(error instanceof DiscoveryRefused && /stopped/.test(error.message));
  assert.equal(log(f.stateDir).filter((entry) => entry.method === "initialize").length, 0);
});

// ---------------------------------------------------------------------------
// The cache decision (catalogUpdate): the refresh's publish logic, in
// isolation. The refresh spawns a discovery child, so it is not unit-testable
// end to end — this exercises the pure decision it runs over the result.
// ---------------------------------------------------------------------------

test("catalogUpdate: an unchanged discovery refreshes the timestamp but does not reload", () => {
  const models: CatalogModel[] = [
    { id: "m-1", name: "Model 1", thinking: ["off", "high"] },
    { id: "m-2", name: "Model 2", thinking: ["off", "low", "high"] },
  ];
  const current = { models, image: true };
  // The regression this guards: an unchanged discovery used to return early and
  // skip the `fetched` write, so a past-TTL cache whose content never changes
  // re-discovered on every activation, forever. Now it always rewrites the
  // cache with a fresh `fetched` (the argument) — reload stays false.
  const first = catalogUpdate({ models, image: true }, current, 1_000, CATALOG_VERSION);
  assert.ok(first, "an unchanged discovery still publishes the cache");
  assert.equal(first.entry.fetched, 1_000, "fetched is the fresh timestamp, not the stale one");
  assert.equal(first.reload, false, "unchanged content does not republish the provider");
  // A second, later refresh on the SAME content still refreshes the timestamp.
  const second = catalogUpdate({ models: [...models], image: true }, first.entry, 2_000, CATALOG_VERSION)!;
  assert.equal(second.entry.fetched, 2_000, "a later unchanged discovery refreshes again");
  assert.equal(second.reload, false);
});

test("catalogUpdate: a changed discovery reloads, an image-only change reloads too", () => {
  const models: CatalogModel[] = [{ id: "m-1", name: "Model 1", thinking: ["off"] }];
  const other: CatalogModel[] = [{ id: "m-2", name: "Model 2", thinking: ["off"] }];
  assert.equal(catalogUpdate({ models: other, image: false }, { models, image: false }, 1)!.reload, true, "content change reloads");
  // An image-capability flip is a content change, even with identical models.
  assert.equal(catalogUpdate({ models, image: true }, { models, image: false }, 1)!.reload, true, "image change reloads");
  assert.equal(catalogUpdate({ models, image: false }, { models, image: false }, 1)!.reload, false);
});

test("catalogUpdate: an empty discovery publishes nothing", () => {
  const models: CatalogModel[] = [{ id: "m-1", name: "Model 1", thinking: ["off"] }];
  assert.equal(catalogUpdate({ models: [], image: false }, { models, image: false }, 1), undefined, "empty is not a catalogue");
  assert.equal(catalogUpdate({ models: [], image: false }, { models: [], image: false }, 1), undefined, "empty refresh publishes nothing either");
});

test("discovery: a model write that answers without configOptions publishes no borrowed thinking", async () => {
  // The regression this guards: the walk switched models with
  // set_config_option and fell back to the PREVIOUS snapshot whenever the reply
  // carried no configOptions, so the second model was published with the first
  // model's thinking levels. With no evidence of its own levels a model must be
  // published with none, not with borrowed ones (a wrong variant list publishes
  // a wrong Default effort).
  const f = fixture({ models: MODELS, initialModels: MODELS.map((m) => m.id), omitConfigOptions: true });
  const { models: catalog } = await discover({ command: process.execPath, args: f.args, env: process.env });
  assert.deepEqual(catalog.map((m) => m.id), MODELS.map((m) => m.id), "every advertised model is still discovered");
  // The model the session opened with is read from the advertisement: proven.
  assert.deepEqual(catalog[0]!.thinking, MODELS[0]!.thinking);
  // The model the walk wrote for, whose reply carried no configOptions, is
  // published without levels rather than with the first model's.
  assert.deepEqual(catalog[1]!.thinking, [], "an unverified model publishes no thinking levels");
});
