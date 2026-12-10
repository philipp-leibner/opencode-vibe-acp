// The tool bridge: OpenCode's own tools, offered to Vibe over a loopback MCP
// server (src/provider/mcp-server.ts, tool-bridge.ts, and the session wiring).

import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Schema, SchemaAST } from "effect";

import { CallMessages } from "../../index.ts";
import { McpServer, SERVER_NAME, type McpHandler } from "../../src/provider/mcp-server.ts";
import { EXCLUDED, jsonSchema, offer, resultText, run, type HostTool, type HostToolContext } from "../../src/provider/tool-bridge.ts";
import { sameJson, type Bridge } from "../../src/provider/sessions.ts";
import { finish, harness, text, toolCalls, toolResults, userPrompt, waitFor, type Assertion } from "./harness.ts";
import type { Assert } from "../../src/provider/permission.ts";

// ------------------------------------------------------------------ mcp server

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function post(url: string, token: string | undefined, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function rpc(url: string, token: string, body: unknown): Promise<Json> {
  return (await (await post(url, token, body)).json()) as Json;
}

const echoHandler: McpHandler = {
  list: async () => [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
  call: async (name, args) => ({ text: `${name}:${String(args.q)}`, isError: false }),
};

test("mcp: a route answers initialize, tools/list and tools/call", async () => {
  const server = new McpServer();
  try {
    const { token, spec } = await server.open(echoHandler);
    assert.equal(spec.name, SERVER_NAME);
    assert.match(spec.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{43}$/);
    const init = await rpc(spec.url, token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
    const note = await post(spec.url, token, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(note.status, 202);
    const list = await rpc(spec.url, token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), ["echo"]);
    const call = await rpc(spec.url, token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { q: "hi" } } });
    assert.deepEqual(call.result, { content: [{ type: "text", text: "echo:hi" }], isError: false });
    const unknown = await rpc(spec.url, token, { jsonrpc: "2.0", id: 4, method: "resources/list" });
    assert.equal(unknown.error.code, -32601);
    assert.equal((await fetch(spec.url, { headers: { authorization: `Bearer ${token}` } })).status, 405);
  } finally {
    await server.dispose();
  }
});

test("mcp: a request needs the route's token in both the path and the bearer", async () => {
  const server = new McpServer();
  try {
    const first = await server.open(echoHandler);
    const second = await server.open(echoHandler);
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    assert.equal((await post(first.spec.url, undefined, body)).status, 404, "no bearer");
    assert.equal((await post(first.spec.url, second.token, body)).status, 404, "another route's bearer");
    const base = first.spec.url.replace(/\/mcp\/.*$/, "");
    assert.equal((await post(`${base}/mcp/nope`, first.token, body)).status, 404, "no such route");
    server.close(first.token);
    assert.equal((await post(first.spec.url, first.token, body)).status, 404, "a closed route");
    assert.equal((await post(second.spec.url, second.token, body)).status, 200);
  } finally {
    await server.dispose();
  }
});

// ------------------------------------------------------------------ tool bridge

function hostTool(id: string, input: unknown, options?: { permission?: string }, reply = (value: unknown) => `ran ${JSON.stringify(value)}`): HostTool {
  return {
    id,
    name: id,
    description: `${id} tool`,
    input,
    ...(options ? { options } : {}),
    execute: (value) => Effect.succeed({ content: reply(value) }),
  };
}

const objectInput = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };

test("bridge: every tool is offered except this plugin's own and the file and shell built-ins", () => {
  const tools = [
    ...[...EXCLUDED].map((id) => hostTool(id, objectInput)),
    hostTool("zotero_search", objectInput),
    hostTool("openchamber_render", objectInput),
    hostTool("opencode_worktree_remove", objectInput, { permission: "edit" }),
  ];
  const offered = offer(tools);
  assert.deepEqual([...offered.keys()], ["zotero_search", "openchamber_render", "opencode_worktree_remove"]);
  assert.equal(offered.get("zotero_search")!.action, "zotero_search", "a tool with no permission name asks under its id");
  assert.equal(offered.get("opencode_worktree_remove")!.action, "edit", "a tool's own permission name is its action");
});

test("bridge: an Effect Schema input is compiled to JSON Schema; a non-object one is not offered", () => {
  const compiled = jsonSchema(Schema.Struct({ name: Schema.String, count: Schema.optional(Schema.Number) }));
  assert.equal(compiled?.type, "object");
  assert.deepEqual(Object.keys((compiled?.properties as object) ?? {}).sort(), ["count", "name"]);
  assert.equal(jsonSchema({ type: "string" }), undefined);
  assert.equal(jsonSchema(undefined), undefined);
  assert.equal(offer([hostTool("scalar", { type: "string" })]).size, 0);
});

test("bridge: a schema this build can decode is validated; a host schema's arguments pass through", async () => {
  const context: HostToolContext = {
    sessionID: "session-1",
    agent: "build",
    messageID: "msg_1",
    id: "c1",
    progress: () => Effect.void,
  };
  const offered = (input: unknown) => offer([hostTool("host_tool", input)]).get("host_tool")!;
  // A schema built here: decoded, its default applied.
  const own = Schema.Struct({
    url: Schema.String,
    format: Schema.Literals(["text", "markdown", "html"]).pipe(Schema.withDecodingDefault(Effect.succeed("markdown" as const))),
  });
  const decoded = await Effect.runPromise(run(offered(own), { url: "https://example.com" }, context));
  assert.equal(decoded.text, 'ran {"url":"https://example.com","format":"markdown"}');

  // A schema built here that refuses the arguments: the tool must not run, and the
  // reason is the one `execute` would have been refused with.
  const refused = await Effect.runPromise(run(offered(own), { url: 30 }, context));
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^invalid input: /);
  assert.match(refused.text, /Expected string/);

  // The host builds a tool's schema with its own Effect build, whose transforms run
  // on that runtime: `webfetch` rejected every call with "Missing key at [\"format\"]".
  // The schema carries the same process-wide TypeId, so only its AST tells the two
  // builds apart: an AST from another copy is the same shape behind a different
  // prototype chain, which is what this proxy stands in for.
  const foreignAst = new Proxy(own.ast, { getPrototypeOf: () => Object.prototype });
  const foreign = Object.create(own, { ast: { value: foreignAst, enumerable: true } });
  assert.equal(Schema.isSchema(foreign), true, "the host's schema passes the same test as this build's");
  assert.equal(foreignAst instanceof SchemaAST.Objects, false, "its AST is none of this build's classes");
  const kept = await Effect.runPromise(run(offered(foreign), { url: "https://example.com", timeout: 30 }, context));
  assert.equal(kept.isError, false);
  assert.equal(kept.text, 'ran {"url":"https://example.com","timeout":30}');
});

test("bridge: a result's content, else its output, is the text", () => {
  assert.equal(resultText({ content: "plain" }), "plain");
  assert.equal(resultText({ content: [{ type: "text", text: "a" }, { type: "file", uri: "file:///x", name: "x.png" }] }), "a\n[file x.png]");
  assert.equal(resultText({ output: { ok: true } }), '{"ok":true}');
  assert.equal(resultText({}), "");
});

test("sameJson: key order is ignored, everything else is compared", () => {
  assert.ok(sameJson({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }));
  assert.ok(!sameJson({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!sameJson([1, 2], [2, 1]));
  assert.ok(!sameJson({ a: "1" }, { a: 1 }));
});

test("CallMessages: a waiter is answered by a later record, and times out otherwise", async () => {
  const calls = new CallMessages(2);
  const pending = calls.wait("s", "c1", 1_000);
  calls.record("s", "c1", "msg_1");
  assert.equal(await pending, "msg_1");
  assert.equal(await calls.wait("s", "c1", 10), "msg_1", "a known call answers at once");
  assert.equal(await calls.wait("s", "c9", 20), undefined);
  calls.record("s", "c2", "m2");
  calls.record("s", "c3", "m3");
  assert.equal(await calls.wait("s", "c1", 10), undefined, "bounded: the oldest is dropped");
});

test("CallMessages: the table is the process's, so a kept bridge and the next generation meet", () => {
  // A reload loads a fresh copy of the plugin. The bridge of the generation that was
  // replaced keeps answering, and the `session.tool.called` events that name the call's
  // message are recorded by the copy that replaced it: both must read one table, and the
  // only place that survives a reload is `globalThis`.
  const shared = (globalThis as Record<symbol, unknown>)[Symbol.for("opencode-vibe-acp.call-messages.v1")];
  assert.ok(shared instanceof CallMessages, "the call table lives on globalThis");
});

// ---------------------------------------------------------- through a session

interface Rig {
  readonly bridge: Bridge;
  readonly server: McpServer;
  readonly contexts: HostToolContext[];
  readonly inputs: unknown[];
}

/** A bridge over a real MCP server, with one tool and a host that records each call at once. */
function rig(tool?: HostTool): Rig {
  const server = new McpServer();
  const contexts: HostToolContext[] = [];
  const inputs: unknown[] = [];
  const base = tool ?? hostTool("zotero_search", objectInput);
  const recorded: HostTool = {
    ...base,
    execute: (input, context) => {
      contexts.push(context);
      inputs.push(input);
      return base.execute(input, context);
    },
  };
  const bridge: Bridge = {
    open: (handler) => server.open(handler),
    close: (token) => server.close(token),
    tools: async () => offer([recorded, hostTool("vibe", objectInput)]),
    messageOf: async (_sessionID, callID) => `msg_for_${callID}`,
  };
  return { bridge, server, contexts, inputs };
}

test("session: Vibe is given the route, and a call it was granted runs once with Vibe's call id", async () => {
  const r = rig();
  const h = harness(
    { turns: [[{ mcpCall: { id: "c1", tool: "zotero_search", input: { q: "rail" } } }, { text: "done" }]] },
    { bridge: r.bridge },
  );
  try {
    const parts = await h.drive({ prompt: userPrompt("search") });
    const opened = h.entries("recv").find((entry) => entry.method === "session/new")!;
    const servers = opened.mcpServers as Array<{ type: string; name: string; url: string }>;
    assert.equal(servers.length, 1);
    assert.equal(servers[0]!.type, "http");
    assert.equal(servers[0]!.name, "opencode");

    // Asked once, through the relay, under the tool's own action and its id.
    const asked = h.assertions.map((a: Assertion) => a.input);
    assert.deepEqual(asked.map((a) => [a.action, a.resources]), [["zotero_search", ["zotero_search"]]]);
    // Run once, with Vibe's call id and the assistant message the host recorded.
    assert.equal(r.contexts.length, 1);
    assert.equal(r.contexts[0]!.id, "c1");
    assert.equal(r.contexts[0]!.messageID, "msg_for_c1");
    assert.equal(r.contexts[0]!.sessionID, "session-1");
    assert.deepEqual(r.inputs, [{ q: "rail" }]);
    const result = h.entries("mcp-result")[0]!.result as { content: Array<{ text: string }>; isError: boolean };
    assert.equal(result.isError, false);
    assert.equal(result.content[0]!.text, 'ran {"q":"rail"}');

    // Shown under the OpenCode tool's own name, without Vibe's trailing name block.
    assert.deepEqual(toolCalls(parts).map((call) => call.toolName), ["zotero_search"]);
    const results = toolResults(parts);
    assert.equal(results[0]!.toolName, "zotero_search");
    assert.equal(JSON.stringify(results[0]!.result).includes("mcp_opencode.zotero_search"), false);
    assert.equal(text(parts), "done");
  } finally {
    await h.dispose();
    await r.server.dispose();
  }
});

test("session: a call no ask preceded is asserted before it runs", async () => {
  const r = rig();
  const h = harness(
    { turns: [[{ mcpCall: { id: "c1", tool: "zotero_search", input: { q: "x" }, ask: false } }, { text: "ok" }]] },
    { bridge: r.bridge },
  );
  try {
    await h.drive({ prompt: userPrompt("go") });
    assert.deepEqual(h.assertions.map((a) => [a.input.action, a.input.resources]), [["zotero_search", ["zotero_search"]]]);
    assert.equal(r.contexts.length, 1);
  } finally {
    await h.dispose();
    await r.server.dispose();
  }
});

test("session: a refused call never runs", async () => {
  const r = rig();
  const refuse: Assert = () => Effect.fail(new Error("denied by a rule"));
  const h = harness(
    { turns: [[{ mcpCall: { id: "c1", tool: "zotero_search", input: { q: "x" }, ask: false } }, { text: "ok" }]] },
    { bridge: r.bridge, assert: refuse },
  );
  try {
    await h.settle({ prompt: userPrompt("go") });
    assert.equal(r.contexts.length, 0);
    const result = h.entries("mcp-result")[0]!.result as { isError: boolean };
    assert.equal(result.isError, true);
  } finally {
    await h.dispose();
    await r.server.dispose();
  }
});

test("session: a request whose call Vibe never announced is not run", async () => {
  const r = rig();
  // The request names arguments the announcement does not carry.
  const h = harness(
    { turns: [[{ mcpCall: { id: "c1", tool: "zotero_search", input: { q: "x" }, args: { q: "other" }, ask: false } }, { text: "ok" }]] },
    { bridge: r.bridge },
  );
  try {
    await h.drive({ prompt: userPrompt("go") });
    assert.equal(r.contexts.length, 0);
    const result = h.entries("mcp-result")[0]!.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /not announced/);
  } finally {
    await h.dispose();
    await r.server.dispose();
  }
});

test("session: this plugin's own tools are not reachable through the bridge", async () => {
  const r = rig();
  const h = harness(
    { turns: [[{ mcpCall: { id: "c1", tool: "vibe", input: { q: "x" }, ask: false } }, { text: "ok" }]] },
    { bridge: r.bridge },
  );
  try {
    await h.drive({ prompt: userPrompt("go") });
    const result = h.entries("mcp-result")[0]!.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /no tool named vibe/);
  } finally {
    await h.dispose();
    await r.server.dispose();
  }
});

test("session: without a bridge, Vibe is given no MCP servers", async () => {
  const h = harness({ turns: [[{ text: "ok" }]] });
  try {
    await h.drive({ prompt: userPrompt("go") });
    const opened = h.entries("recv").find((entry) => entry.method === "session/new")!;
    assert.deepEqual(opened.mcpServers, []);
  } finally {
    await h.dispose();
  }
});

test("session: a call that lands after the plugin is disposed still reaches the host", async () => {
  const r = rig();
  // A reload is not the user asking to stop: the turn it caught mid-call keeps its
  // route to OpenCode's tools, and the call it was already making still runs.
  const h = harness(
    {
      turns: [
        [
          { text: "one" },
          { afterMs: 250 },
          { mcpCall: { id: "c1", tool: "zotero_search", input: { q: "rail" }, ask: false } },
          { afterMs: 150 },
          { text: "two" },
        ],
      ],
    },
    { bridge: r.bridge },
  );
  const closed: string[] = [];
  try {
    const turn = h.settle({ prompt: userPrompt("search") });
    await waitFor(() => (h.prompts().length === 1 ? true : undefined));
    const closing = h.sessions.closeBridge(async () => {
      closed.push("bridge");
    });
    const started = Date.now();
    await h.dispose();
    assert.ok(Date.now() - started < 200, "dispose returns at once, without waiting for the turn");
    assert.deepEqual(closed, [], "the bridge stays open for the turn still running");

    const done = await turn;
    assert.equal(done.error, undefined);
    assert.equal(text(done.parts), "onetwo");
    assert.equal(finish(done.parts)?.finishReason.raw, "end_turn");
    assert.deepEqual(r.inputs, [{ q: "rail" }], "the call ran once, with what Vibe announced");
    assert.equal(h.entries("mcp-result").length, 1);
    assert.ok(!h.entries("recv").some((entry) => entry.method === "session/cancel"), "the reload sent no cancel");
    assert.ok(!h.events.some((entry) => entry.event === "turn.fenced"), "the turn was not fenced");

    await closing;
    assert.deepEqual(closed, ["bridge"], "the bridge closes once the turn it kept open ends");
  } finally {
    await h.sessions.orphanSettled();
    await h.dispose();
    await r.server.dispose();
  }
});
