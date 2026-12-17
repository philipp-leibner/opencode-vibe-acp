// A scripted fake ACP agent for the provider tests.
//
// Ported from the MIT-licensed opencode-vibe-agent's `test/fake/agent.ts`,
// node-ified: `Bun.file` becomes a `readFileSync`, `Bun.spawn` a `child_process`
// spawn, and the TypeScript is dropped (a `.mjs` runs as plain JavaScript). It
// speaks ACP JSON-RPC over stdio for the methods this provider uses, and it is
// deterministic: no model, no network. Every received method is appended to the
// log, and the child environment is recorded for **named variables only** — a
// credential scrub is asserted by name, never by dumping what the child received.
//
// Usage: node provider-agent.mjs <script.json> <log.jsonl> <stateDir>
//
// Script shape (all fields optional):
//   {
//     "models": [{ "id": "m1", "name": "Model 1", "thinking": ["low","high"] }],
//     "initialModels": ["m1"],        // advertised before the first model write
//     "version": "3.2.1",             // agentInfo.version (default 3.2.1)
//     "identity": { "id": "user-1" }, // _identity/read answer
//     "account": { "status": "ready", "plan": { "kind": "chat", ... }, ... },
//     "accountByModel": { "m1": { ... } },  // _account/read answer for the *current* model
//     "failIdentity": true,           // _identity/read answers an error
//     "failAccount": true,            // _account/read answers an error
//     "switchOnAccount": "m2",        // switch model, push, before answering account
//     "onCancel": "hang" | "answer",  // what a running prompt does when cancelled
//     "stallInitializeMs": 50,        // delay the handshake (fence during startup)
//     "modeSelectsModel": "m2",       // a mode write also selects this model
//     "inheritForeign": { "model": "m2", "thinking": "high" },
//                                     // what another process saved in the shared
//                                     // configuration, reported to a session that
//                                     // has not written that field itself
//     "silent": true,                  // take a prompt without echoing it: Vibe echoes
//                                      // every prompt as `user_message_chunk` before it
//                                      // runs anything, and only a silent fake can model
//                                      // the window where no acceptance evidence exists
//     "load": { "error": "...", "replay": [ step, ... ], "usageAfterReply": true },
//     "rejectMode": true,              // answer a mode write with an error
//     "rejectModel": "m2",             // answer a write of this model with an error
//     "currentModel": "m2",            // the model the user's config selects at start
//     "currentThinking": "high",       // the level the user's config selects at start
//     "stickyMode": true,              // log a mode write but keep the old value
//     "omitConfigOptions": true,       // answer a config write with no configOptions
//     "imageCapability": true,         // advertise promptCapabilities.image on initialize
//     "usage": { "promptTokens": 10, "completionTokens": 2 },
//     "usages": [ { ... } ],           // one PromptResponse.usage per prompt, in order
//     "turns": [[ step, ... ], ...]   // one step list per session/prompt, in order
//     "titlesAfter": ["Title", ...]    // a session_info_update after that turn's reply
//   }
//
// Step shape:
//   { "text": "..." } | { "thought": "..." }
//   { "sessionTitle": "..." }          // a session_info_update; "$preview" sends the start
//                                     // of the prompt received, as Vibe's preview does
//   { "accept": "...", "messageId": "u1" }  // the user's own message, as Vibe
//                                     journals it when it accepts a prompt and
//                                     replays it on `session/load`
//   { "call": { "id": "c1", "tool": "read_file", "input": { "filePath": "a" },
//               "status": "completed", "text": "ok", "rawOutput": { "output": "..." } } }
//   { "update": { "id": "c1", "status": "completed", "text": "ok" } }
//   { "compact": { "id": "compact-1", "summary": "A summary" } }
//   { "compact": { "id": "compact-1", "error": "compaction failed" } }
//   { "profile": { "model": "m2", "mode": "auto-approve" } }  // unsolicited switch
//   { "usage": { "promptTokens": 10, "completionTokens": 2 } }
//   { "permission": { "id": "c1", "scope": ["outside_directory"] } }
//   { "permissions": [{ "id": "c1" }, { "id": "c2" }] }   // concurrent asks
//   { "backgroundPermission": { "id": "c1" } }            // ask, without waiting
//   { "failPrompt": "message", "failCode": -32603 }  // answer the in-flight prompt with
//                                  // an error carrying that code (default -32000)
//   { "spawn": { "id": "c1", "agent": "generic", "task": "...", "child": "child-abc12345" } }
//                                  // a subagent started with `agents.spawn`
//   { "mcpCall": { "id": "c1", "tool": "zotero_search", "input": { ... }, "ask": false } }
//                                  // a call to the session's MCP server, as Vibe makes it
//   { "spawnDescendant": "pid-file" }  // start a grandchild that outlives this one
//   { "exit": 1 }                   // die now, as a crashed runtime does
//   { "afterMs": 20 } | { "stop": "cancelled" }

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

/** The only environment names this file ever records. */
const LOGGED_ENV = ["MISTRAL_API_KEY", "VIBE_HOME", "PATH"];

const [scriptArg, logArg, stateArg] = process.argv.slice(2);
if (!scriptArg || !logArg || !stateArg) {
  process.stderr.write("usage: provider-agent.mjs <script.json> <log.jsonl> <stateDir>\n");
  process.exit(2);
}
// Rebound as constants, so the helpers below see three strings, not three options.
const scriptPath = scriptArg;
const logPath = logArg;
const stateDir = stateArg;

const script = JSON.parse(readFileSync(scriptPath, "utf8"));
const env = {};
for (const name of LOGGED_ENV) env[name] = process.env[name] === undefined ? null : "set";
writeFileSync(join(stateDir, "child-env.json"), JSON.stringify(env), "utf8");

// `models` absent uses the default test model; an explicit `[]` advertises none.
const models = script.models === undefined
  ? [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
  : [...script.models];
let currentModel = script.currentModel ?? models[0]?.id;
let currentThinking = script.currentThinking ?? models.find((m) => m.id === currentModel)?.thinking?.[0];
let currentMode = "accept-edits";
let catalogLoaded = false;
/** The MCP servers the current session was opened with (Vibe's `HttpMcpServer`s). */
let mcpServers = [];
let cancelled = false;
/** Sessions that wrote their own model or level, as Vibe scopes them per session. */
const wroteModel = new Set();
const wroteThinking = new Set();

function nextSessionId() {
  return `sess-${counter("session-index") + 1}`;
}

/** The next 0-based value of one counter in the state directory. */
function counter(name) {
  // Each fake agent is its own process and two sessions may prompt at the same
  // moment, so a slot is claimed by creating it exclusively: exactly one process
  // can create `<name>.<n>`, and the first slot it wins is its index. A
  // read-modify-write on one file let two processes read the same value and both
  // serve the same scripted turn.
  const prefix = join(stateDir, name);
  for (let index = 0; ; index += 1) {
    try {
      writeFileSync(`${prefix}.${index}`, "", { flag: "wx" });
      return index;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function log(entry) {
  appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...entry }) + "\n");
}

let nextId = 1;
const waiting = new Map();

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

function notify(method, params) {
  // Logged as it leaves, so a test can wait for the exact notification the plugin is
  // meant to have seen instead of sleeping on it.
  const update = params?.update?.sessionUpdate;
  log({ ev: "send", method, ...(typeof update === "string" ? { update } : {}) });
  send({ method, params });
}

function update(payload, sessionId) {
  notify("session/update", { sessionId, update: payload });
}

function requestClient(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method} timed out`));
    }, 10_000);
    timer.unref?.();
    waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
  });
}

/** The text of the last `session/prompt`, for a scripted preview. */
let lastPromptText = "";

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Waits until `path` holds a value, polling it instead of assuming how long the
 * writer's cold start takes. Answers `false` at `capMs`, so a writer that never
 * arrives fails loudly rather than waits forever.
 */
async function waitForFile(path, capMs) {
  const until = Date.now() + capMs;
  for (;;) {
    try {
      if (readFileSync(path, "utf8").trim() !== "") return true;
    } catch {
      // Not written yet.
    }
    if (Date.now() >= until) return false;
    await delay(5);
  }
}

/** The `configOptions` Vibe advertises: model, thinking and the session mode. */
function configOptions() {
  const model = models.find((candidate) => candidate.id === currentModel) ?? models[0];
  const visible = catalogLoaded
    ? models
    : models.filter((candidate) => (script.initialModels ?? []).includes(candidate.id));
  const options = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: currentModel,
      options: (visible.length > 0 ? visible : models).map((candidate) => ({
        value: candidate.id,
        name: candidate.name ?? candidate.id,
      })),
    },
  ];
  const thinking = model?.thinking ?? [];
  if (thinking.length > 0) {
    options.push({
      type: "select",
      id: "thinking",
      name: "Thinking",
      category: "thinking",
      currentValue: currentThinking ?? thinking[0],
      options: thinking.map((level) => ({ value: level, name: level })),
    });
  }
  options.push({
    type: "select",
    id: "mode",
    name: "Session Mode",
    category: "mode",
    currentValue: currentMode,
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "smart-approve", name: "Smart approve" },
      { value: "auto-approve", name: "Auto approve" },
    ],
  });
  return options;
}

/** A prompt that is cancelled either answers cancelled or is only ended by a kill. */
async function runSteps(steps, sessionId, promptId) {
  for (const step of steps) {
    if (cancelled && script.onCancel !== "hang") return "cancelled";
    if (step.spawnDescendant !== undefined) {
      // A grandchild in the same process group as the fake itself: the runtime's
      // own tree, which a crash of this process must not leave running. It is
      // deliberately NOT detached, so it joins the fake's group and the provider's
      // group kill can reach it. Node -e writes its own pid to the file the test
      // polls, then idles.
      const pidFile = step.spawnDescendant;
      const child = spawn(
        process.execPath,
        ["-e", `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setInterval(()=>{},1000)`],
        { stdio: "ignore" },
      );
      child.unref();
      // Wait for the pid the grandchild writes instead of for a guess at how long
      // its cold start takes. This process must not exit, and let the containment
      // under test retire the grandchild, before that pid exists to be read.
      if (!(await waitForFile(pidFile, 5_000))) {
        log({ ev: "descendant-timeout", path: pidFile });
        process.exit(3);
      }
    }
    if (step.exit !== undefined) {
      log({ ev: "exit", code: step.exit });
      process.exit(step.exit);
    }
    if (step.afterMs !== undefined) {
      // A cancel during a step ends the turn here, as the real runtime does, so
      // the wait is polled instead of being one long sleep.
      const until = Date.now() + step.afterMs;
      while (Date.now() < until) {
        if (cancelled && script.onCancel !== "hang") return "cancelled";
        await delay(Math.min(20, Math.max(1, until - Date.now())));
      }
    }
    if (step.text !== undefined) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId);
      continue;
    }
    if (step.thought !== undefined) {
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } }, sessionId);
      continue;
    }
    if (step.sessionTitle !== undefined) {
      // "$preview" is what Vibe shows before it has a title: the start of the prompt it got.
      const title =
        step.sessionTitle === "$preview"
          ? `${lastPromptText.replace(/\s+/g, " ").trim().slice(0, 60)}…`
          : step.sessionTitle;
      update({ sessionUpdate: "session_info_update", title, updatedAt: new Date().toISOString() }, sessionId);
      continue;
    }
    if (step.accept !== undefined) {
      emitAccept(step, sessionId);
      continue;
    }
    if (step.compact) {
      const compact = step.compact;
      const id = compact.id ?? "compact-1";
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: id,
          title: "Compacting conversation history...",
          kind: "other",
          status: "in_progress",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "Automatic context management, no approval required. This may take some time...",
              },
            },
          ],
        },
        sessionId,
      );
      if (compact.error !== undefined) {
        update(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            title: "Compaction failed",
            status: "failed",
            rawOutput: compact.error,
          },
          sessionId,
        );
      } else {
        update(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            title: "Compacted conversation history",
            status: "completed",
            content: [
              { type: "content", content: { type: "text", text: compact.summary ?? "" } },
            ],
          },
          sessionId,
        );
      }
      continue;
    }
    if (step.call) {
      const call = step.call;
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: call.tool,
          kind: "other",
          status: call.status ?? "in_progress",
          rawInput: call.input ?? {},
          ...(call.text === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: call.text } }] }),
          ...(call.rawOutput === undefined ? {} : { rawOutput: call.rawOutput }),
          _meta: { tool_name: call.tool },
        },
        sessionId,
      );
      continue;
    }
    if (step.spawn) {
      // Vibe 3.1.5's `agents.spawn`: announced in progress, then completed at once
      // with the child session id; the child runs on in the background.
      const spawn = step.spawn;
      const meta = { tool_name: "agents.spawn", effect_kind: "subagent", agent: spawn.agent, task: spawn.task };
      const rawInput = { task: spawn.task, agent: spawn.agent };
      update(
        { sessionUpdate: "tool_call", toolCallId: spawn.id, title: `Starting ${spawn.agent}`, kind: "think", status: "in_progress", rawInput, _meta: meta },
        sessionId,
      );
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: spawn.id,
          kind: "think",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `Started ${spawn.agent}` } }],
          rawInput,
          _meta: { ...meta, child_session_id: spawn.child },
        },
        sessionId,
      );
      continue;
    }
    if (step.mcpCall) {
      // Vibe's own MCP client against the server the session was opened with: the
      // call is announced (with its arguments), asked about unless the mode skips
      // asks, then sent as `tools/call` — which carries no ACP call id.
      const call = step.mcpCall;
      const name = `mcp_${call.server ?? "opencode"}.${call.tool}`;
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: name,
          kind: "other",
          status: "in_progress",
          rawInput: call.input ?? {},
          _meta: { tool_name: name, effect_kind: "tool" },
        },
        sessionId,
      );
      if (call.ask !== false) {
        const answer = await ask({ id: call.id }, sessionId);
        const chosen = answer?.outcome?.optionId;
        if (chosen !== "allow_once") {
          update({ sessionUpdate: "tool_call_update", toolCallId: call.id, status: "failed", rawOutput: "denied" }, sessionId);
          continue;
        }
      }
      let result;
      try {
        const server = mcpServers[0];
        const response = await fetch(call.url ?? server.url, {
          method: "POST",
          headers: Object.fromEntries([
            ["content-type", "application/json"],
            ...(call.headers ?? server.headers ?? []).map((h) => [h.name, h.value]),
          ]),
          body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: call.tool, arguments: call.args ?? call.input ?? {} } }),
        });
        result = response.status === 200 ? (await response.json()).result : { status: response.status };
      } catch (error) {
        result = { error: String(error) };
      }
      log({ ev: "mcp-result", id: call.id, result });
      const text = result?.content?.[0]?.text ?? JSON.stringify(result);
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          status: result?.isError === false ? "completed" : "failed",
          content: [
            { type: "content", content: { type: "text", text } },
            { type: "content", content: { type: "text", text: name } },
          ],
          _meta: { tool_name: name, effect_kind: "tool" },
        },
        sessionId,
      );
      continue;
    }
    if (step.profile) {
      const change = step.profile;
      if (change.model !== undefined) {
        currentModel = change.model;
        currentThinking = models.find((m) => m.id === change.model)?.thinking?.[0];
      }
      if (change.mode !== undefined) currentMode = change.mode;
      // Vibe re-pushes the whole selector when its own agent changes, on its own
      // initiative: no reply is pending, so the client must notice the conflict.
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, sessionId);
      continue;
    }
    if (step.update) {
      const change = step.update;
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: change.id,
          status: change.status ?? "in_progress",
          ...(change.withInput
            ? { rawInput: change.withInput.input, _meta: { tool_name: change.withInput.tool } }
            : {}),
          ...(change.text === undefined && change.error === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: change.text ?? change.error ?? "" } }] }),
          ...(change.error === undefined ? {} : { rawOutput: { error: change.error } }),
        },
        sessionId,
      );
      continue;
    }
    if (step.usage) {
      // `used` is Vibe's measurement of that call (input + output); the counters are
      // the cumulative `_meta`. A scripted step that omits `used` reports no measured
      // call, which is what Vibe sends before any call has run.
      const { used, ...meta } = step.usage;
      update(
        {
          sessionUpdate: "usage_update",
          used: typeof used === "number" ? used : 0,
          size: 200_000,
          _meta: meta,
        },
        sessionId,
      );
      continue;
    }
    if (step.permission) {
      await ask(step.permission, sessionId);
      continue;
    }
    if (step.backgroundPermission) {
      // Deliberately not awaited: the ask must still be outstanding when the next
      // step ends the prompt, which is the overlap under test.
      void ask(step.backgroundPermission, sessionId);
      continue;
    }
    if (step.failPrompt !== undefined) {
      send({ id: promptId, error: { code: step.failCode ?? -32000, message: step.failPrompt } });
      continue;
    }
    if (step.permissions) {
      await Promise.all(step.permissions.map((permission) => ask(permission, sessionId)));
      continue;
    }
    if (step.stop !== undefined) return step.stop;
  }
  return "end_turn";
}

/**
 * The `user_message_chunk` one step stands for: the journal entry Vibe holds for a
 * message the user sent, emitted when it accepts the prompt and replayed by
 * `session/load`. Both a prompt and a replay go through this one step.
 */
function emitAccept(step, sessionId) {
  if (step.accept === undefined) return false;
  update(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: step.accept },
      messageId: step.messageId ?? "u1",
    },
    sessionId,
  );
  return true;
}

/** One `session/request_permission`, answered or logged as failed. */
async function ask(permission, sessionId) {
  // Vibe sends the call id and nothing else: the client must have seen the
  // announcement to know what the request means.
  const required = (permission.scope ?? []).map((scope) => ({
    scope,
    invocation_pattern: "/elsewhere/target.txt",
    session_pattern: "/elsewhere/target.txt",
    label: `${scope} (/elsewhere/target.txt)`,
  }));
  const meta = required.length === 0 ? undefined : { required_permissions: required };
  const params = {
    sessionId,
    toolCall: { toolCallId: permission.id ?? "call-1" },
    options: permission.options ?? [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      {
        optionId: "allow_always",
        name: "Allow for remainder of this session",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : {}),
      },
      {
        optionId: "allow_always_permanent",
        name: "Always allow",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : {}),
      },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  };
  try {
    const answer = await requestClient("session/request_permission", params);
    log({ ev: "permission-answer", id: permission.id, answer });
    return answer;
  } catch (error) {
    log({ ev: "permission-error", id: permission.id, error: String(error) });
    return undefined;
  }
}

async function handle(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const method = message.method;
  const id = message.id;
  const params = message.params ?? {};

  if (method === undefined && id !== undefined) {
    const waiter = waiting.get(id);
    if (!waiter) return;
    waiting.delete(id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
    return;
  }

  switch (method) {
    case "initialize": {
      log({ ev: "recv", method, clientInfo: params.clientInfo, capabilities: params.clientCapabilities });
      if (script.stallInitializeMs) await delay(script.stallInitializeMs);
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: {
              image: script.imageCapability === true,
              audio: false,
              embeddedContext: false,
            },
            // A session can be reopened, which is what §3.1 relies on.
            loadSession: true,
          },
          authMethods: [],
          agentInfo: { name: "fake-vibe", version: script.version ?? "3.2.1" },
        },
      });
      return;
    }
    case "session/new": {
      cancelled = false;
      const sessionId = nextSessionId();
      log({ ev: "recv", method, cwd: params.cwd, mcpServers: params.mcpServers, sessionId });
      mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      // A new session starts on Vibe's own default mode, not on this provider's.
      currentMode = "accept-edits";
      update({ sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 0, completionTokens: 0 } }, sessionId);
      send({ id, result: { sessionId, configOptions: configOptions() } });
      return;
    }
    case "session/load": {
      cancelled = false;
      const sessionId = String(params.sessionId);
      log({ ev: "recv", method, cwd: params.cwd, mcpServers: params.mcpServers, sessionId });
      mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
      if (script.load?.error) {
        send({ id, error: { code: -32000, message: script.load.error } });
        return;
      }
      const usage = () =>
        update(
          { sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 900, completionTokens: 100 } },
          sessionId,
        );
      // The cumulative counters and the history replay both arrive *during* the
      // load, which is what the client has to suppress. `usageAfterReply` moves the
      // counters past the reply, which is the other legal order.
      if (script.load?.usageAfterReply !== true) usage();
      for (const step of script.load?.replay ?? []) {
        if (emitAccept(step, sessionId)) continue;
        if (step.text !== undefined) {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId);
        }
        if (step.call) {
          update(
            {
              sessionUpdate: "tool_call",
              toolCallId: step.call.id,
              title: step.call.tool,
              kind: "other",
              status: "completed",
              rawInput: step.call.input ?? {},
              _meta: { tool_name: step.call.tool },
            },
            sessionId,
          );
        }
      }
      send({ id, result: { configOptions: configOptions() } });
      if (script.load?.usageAfterReply === true) usage();
      return;
    }
    case "session/set_config_option": {
      const configId = String(params.configId);
      const value = String(params.value);
      const sessionId = String(params.sessionId);
      log({ ev: "config", configId, value });
      if (configId === "model" && script.rejectModel === value) {
        send({ id, error: { code: -32602, message: "invalid model" } });
        return;
      }
      if (configId === "model") {
        catalogLoaded = true;
        currentModel = value;
        currentThinking = models.find((m) => m.id === value)?.thinking?.[0];
        wroteModel.add(sessionId);
      }
      if (configId === "thinking") {
        currentThinking = value;
        wroteThinking.add(sessionId);
      }
      if (configId === "mode") {
        if (script.rejectMode) {
          send({ id, error: { code: -32602, message: "invalid mode" } });
          return;
        }
        if (!script.stickyMode) currentMode = value;
        // A profile carries its own model, so switching the mode re-selects one:
        // the reply's full snapshot is what a client must verify.
        if (script.modeSelectsModel !== undefined) {
          currentModel = script.modeSelectsModel;
          currentThinking = models.find((m) => m.id === currentModel)?.thinking?.[0];
        }
      }
      // Vibe keeps model and thinking in the shared user configuration, so a pick
      // another process saved becomes this session's effective value the moment it
      // writes anything -- unless it has written that field itself.
      const foreign = script.inheritForeign;
      if (foreign?.model !== undefined && configId !== "model" && !wroteModel.has(sessionId)) {
        currentModel = foreign.model;
        currentThinking = models.find((m) => m.id === currentModel)?.thinking?.[0];
      } else if (foreign?.thinking !== undefined && configId !== "thinking" && !wroteThinking.has(sessionId)) {
        currentThinking = foreign.thinking;
      }
      send({ id, result: script.omitConfigOptions === true ? {} : { configOptions: configOptions() } });
      return;
    }
    case "session/prompt": {
      cancelled = false;
      const sessionId = String(params.sessionId);
      log({ ev: "recv", method, sessionId, prompt: params.prompt });
      if (script.silent !== true) {
        // What Vibe does on acceptance, before any work: the user message becomes a
        // journal entry and is streamed back as its own chunk.
        const text = (params.prompt ?? []).map((block) => block.text ?? "").join("");
        update(
          {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId: `u${counter("user-message")}`,
          },
          sessionId,
        );
      }
      lastPromptText = (params.prompt ?? []).map((block) => block.text ?? "").join("\n");
      const turn = counter("turn-index");
      const stopReason = await runSteps(script.turns?.[turn] ?? [], sessionId, id);
      if (script.onCancel === "hang" && cancelled) {
        // The fixture Vibe never answers and never exits: only the tree kill ends
        // it, which is what the cancel and abort tests measure.
        log({ ev: "hang" });
        await new Promise(() => {});
      }
      const scripted = script.usages === undefined ? script.usage : script.usages[turn];
      const usage =
        scripted === null ? undefined : (scripted ?? { inputTokens: 11, outputTokens: 3, totalTokens: 14 });
      send({ id, result: { stopReason, ...(usage === undefined ? {} : { usage }) } });
      // Vibe 3.2 announces its generated title right after the turn has ended.
      const titled = script.titlesAfter?.[turn];
      if (typeof titled === "string") {
        await delay(10);
        update({ sessionUpdate: "session_info_update", title: titled, updatedAt: new Date().toISOString() }, sessionId);
      }
      return;
    }
    case "session/cancel": {
      cancelled = true;
      log({ ev: "cancel" });
      return;
    }
    case "session/close": {
      log({ ev: "recv", method, sessionId: params.sessionId });
      send({ id, result: {} });
      return;
    }
    case "_identity/read": {
      log({ ev: "recv", method, sessionId: params.sessionId });
      if (script.failIdentity) {
        send({ id, error: { code: -32000, message: "identity unavailable" } });
        return;
      }
      send({
        id,
        result: script.identity ?? { id: "user-1", email: "user@example.invalid", workspace: null, organization: null },
      });
      return;
    }
    case "_account/read": {
      log({ ev: "recv", method, sessionId: params.sessionId, model: currentModel });
      if (script.switchOnAccount !== undefined && currentModel !== script.switchOnAccount) {
        currentModel = script.switchOnAccount;
        currentThinking = models.find((m) => m.id === script.switchOnAccount)?.thinking?.[0];
        update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, String(params.sessionId));
      }
      if (script.failAccount) {
        send({ id, error: { code: -32000, message: "account unavailable" } });
        return;
      }
      // Vibe builds the view from the session's *active* model, so a per-model
      // answer is what a stale lookup would read from the previous selection.
      const byModel = script.accountByModel?.[currentModel];
      send({
        id,
        result: byModel ??
          script.account ?? {
            status: "ready",
            plan: { kind: "chat", name: "PRO", title: "Pro" },
            apiKey: null,
            budget: { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false },
          },
      });
      return;
    }
    default: {
      // A bare extension name is not an extension method on the wire: the ACP
      // router only routes `_`-prefixed methods, so this is what a wrong wire name
      // gets — a logged rejection, never an answer.
      log({ ev: "unsupported", method });
      if (id !== undefined) send({ id, error: { code: -32601, message: `fake agent does not implement ${method}` } });
    }
  }
}

log({ ev: "start", pid: process.pid });
let buffer = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  buffer += String(chunk);
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) void handle(line);
    index = buffer.indexOf("\n");
  }
}
log({ ev: "stdin-eof" });
process.exit(0);
