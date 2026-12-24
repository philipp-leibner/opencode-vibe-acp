// The permission relay (ARCHITECTURE §4.1, §4.2; A11).
//
// Two layers: `map()` decides what one ask means for OpenCode, and the session
// layer runs the assertion and answers Vibe. Both are deterministic — the fake
// agent asks exactly what the script says, and the assertion is a fake Effect.
//
// Ported from the MIT-licensed opencode-vibe-agent's `test/permission.test.ts`,
// adapted to this plugin's `map` (a `refuse` carries a `reason`) and wire shape
// (`{ outcome: "selected", optionId }` / `{ outcome: "cancelled" }`).

import assert from "node:assert/strict";
import { test } from "node:test";

import { answer, map, type AnnouncedCall, type Mapping } from "../../src/provider/permission.ts";
import type { AcpPermissionOption, AcpPermissionRequest } from "../../src/protocol.ts";
import {
  asking,
  denying,
  finish,
  harness,
  rejecting,
  userPrompt,
  waitFor,
} from "./harness.ts";

const WINDOWS = process.platform === "win32";
const CWD = WINDOWS ? "C:\\work\\tree" : "/work/tree";
const ABSENT = WINDOWS ? "C:\\elsewhere\\target.txt" : "/elsewhere/target.txt";
const ABSENT_SLASH = WINDOWS ? "C:/elsewhere/target.txt" : "/elsewhere/target.txt";

/** One announced call, as the stream delivers it before the ask. */
function call(id: string, tool: string, rawInput: unknown): Map<string, AnnouncedCall> {
  return new Map([[id, { id, tool, rawInput }]]);
}

function ask(id: string, options: AcpPermissionOption[] = [{ optionId: "allow_once" }]): AcpPermissionRequest {
  return { sessionId: "sess-1", toolCall: { toolCallId: id }, options };
}

function mapped(input: { tool: string; rawInput: unknown; options?: AcpPermissionOption[]; location?: string }): Mapping {
  const id = "c1";
  return map({
    request: ask(id, input.options ?? []),
    acpSessionId: "sess-1",
    calls: call(id, input.tool, input.rawInput),
    location: input.location ?? CWD,
  });
}

test("write_file and edit are the native edit action on a relative path", () => {
  assert.deepEqual(mapped({ tool: "write_file", rawInput: { filePath: "src/a.ts", content: "x" } }), {
    kind: "assert",
    tool: "write_file",
    checks: [{ action: "edit", resources: ["src/a.ts"] }],
  });
  assert.deepEqual(mapped({ tool: "edit", rawInput: { filePath: "src\\b.ts", oldString: "a", newString: "b" } }), {
    kind: "assert",
    tool: "edit",
    checks: [{ action: "edit", resources: ["src/b.ts"] }],
  });
});

test("bash, git_bash, powershell and process.start are the native shell action", () => {
  assert.deepEqual(mapped({ tool: "bash", rawInput: { command: "npm test" } }), {
    kind: "assert",
    tool: "bash",
    checks: [{ action: "shell", resources: ["npm test"] }],
  });
  // The three shell names a model's call carries, plus the runtime's own
  // `process.start`, all reach the one shell check.
  for (const tool of ["git_bash", "powershell"]) {
    assert.deepEqual(mapped({ tool, rawInput: { command: "git status" } }), {
      kind: "assert",
      tool,
      checks: [{ action: "shell", resources: ["git status"] }],
    });
  }
  assert.deepEqual(mapped({ tool: "process.start", rawInput: { command: "sleep 5 && rm -rf build" } }), {
    kind: "assert",
    tool: "process.start",
    checks: [{ action: "shell", resources: ["sleep 5 && rm -rf build"] }],
  });
});

test("grep, read, webfetch and websearch map to their own actions", () => {
  assert.deepEqual(mapped({ tool: "grep", rawInput: { pattern: "TODO", path: "." } }), {
    kind: "assert",
    tool: "grep",
    checks: [{ action: "grep", resources: ["TODO"] }],
  });
  assert.deepEqual(mapped({ tool: "read_file", rawInput: { filePath: "docs/ARCHITECTURE.md" } }), {
    kind: "assert",
    tool: "read_file",
    checks: [{ action: "read", resources: ["docs/ARCHITECTURE.md"] }],
  });
  assert.deepEqual(mapped({ tool: "web_fetch", rawInput: { url: "https://example.invalid/a" } }), {
    kind: "assert",
    tool: "web_fetch",
    checks: [{ action: "webfetch", resources: ["https://example.invalid/a"] }],
  });
  assert.deepEqual(mapped({ tool: "web_search", rawInput: { query: "acp schema" } }), {
    kind: "assert",
    tool: "web_search",
    checks: [{ action: "websearch", resources: ["acp schema"] }],
  });
});

test("any other tool is relayed as the generic vibe action with its name", () => {
  assert.deepEqual(mapped({ tool: "task", rawInput: { agent: "explore", task: "look" } }), {
    kind: "assert",
    tool: "task",
    checks: [{ action: "vibe", resources: ["task"] }],
  });
  assert.deepEqual(mapped({ tool: "mcp__docs__search", rawInput: {} }), {
    kind: "assert",
    tool: "mcp__docs__search",
    checks: [{ action: "vibe", resources: ["mcp__docs__search"] }],
  });
});

test("an outside_directory scope becomes external_directory first, for any tool", () => {
  const options: AcpPermissionOption[] = [
    { optionId: "allow_once" },
    {
      optionId: "allow_always",
      _meta: {
        required_permissions: [
          { scope: "outside_directory", invocation_pattern: "/etc/passwd", session_pattern: "/etc/*" },
        ],
      },
    },
  ];
  assert.deepEqual(mapped({ tool: "read_file", rawInput: { filePath: ABSENT }, options }), {
    kind: "assert",
    tool: "read_file",
    checks: [
      { action: "external_directory", resources: ["/etc/*"] },
      { action: "read", resources: [ABSENT_SLASH] },
    ],
  });
  // A relayed tool is not exempt: its scope is checked before the generic action.
  assert.deepEqual(mapped({ tool: "mcp__docs__search", rawInput: { query: "x" }, options }), {
    kind: "assert",
    tool: "mcp__docs__search",
    checks: [
      { action: "external_directory", resources: ["/etc/*"] },
      { action: "vibe", resources: ["mcp__docs__search"] },
    ],
  });
});

test("a path outside the session directory is external and absolute", () => {
  const absolute = ABSENT;
  assert.deepEqual(mapped({ tool: "edit", rawInput: { filePath: absolute }, location: CWD }), {
    kind: "assert",
    tool: "edit",
    checks: [
      { action: "external_directory", resources: [`${ABSENT_SLASH.replace(/\/[^/]+$/, "")}/*`] },
      { action: "edit", resources: [ABSENT_SLASH] },
    ],
  });
});

test("a known action with no resource is refused, never downgraded", () => {
  const missing = mapped({ tool: "bash", rawInput: {} });
  assert.equal(missing.kind, "refuse");
  assert.equal(mapped({ tool: "write_file", rawInput: { content: "x" } }).kind, "refuse");
  assert.equal(mapped({ tool: "process.start", rawInput: { cwd: "." } }).kind, "refuse");
  assert.equal(mapped({ tool: "web_fetch", rawInput: { url: "" } }).kind, "refuse");
});

test("another session, an unannounced call and a consumed call are refused", () => {
  const announced = call("c1", "bash", { command: "ls" });
  const binding = { acpSessionId: "sess-1", calls: announced, location: CWD };
  // The request names another ACP session.
  assert.equal(map({ request: { sessionId: "sess-2", toolCall: { toolCallId: "c1" }, options: [] }, ...binding }).kind, "refuse");
  assert.equal(
    map({ request: { sessionId: "sess-1", toolCall: { toolCallId: "other" }, options: [] }, ...binding }).kind,
    "refuse",
  );
  // A call an ask already consumed cannot be mapped again.
  announced.set("c1", { id: "c1", tool: "bash", rawInput: { command: "ls" }, consumed: true });
  assert.equal(map({ request: ask("c1"), ...binding }).kind, "refuse");
  announced.delete("c1");
  assert.equal(map({ request: ask("c1"), ...binding }).kind, "refuse");
});

test("a request whose tool name disagrees with the announcement is refused", () => {
  const announced = call("c1", "bash", { command: "ls" });
  const mismatched: AcpPermissionRequest = {
    sessionId: "sess-1",
    toolCall: { toolCallId: "c1", _meta: { tool_name: "write_file" } },
    options: [],
  };
  assert.equal(map({ request: mismatched, acpSessionId: "sess-1", calls: announced, location: CWD }).kind, "refuse");
});

const askCall = { call: { id: "c1", tool: "bash", input: { command: "npm test" } } };
const askPermission = { permission: { id: "c1" } };

test("an allowed ask is answered allow_once, with the session's own binding", async () => {
  const h = harness({ turns: [[askCall, askPermission, { text: "done" }]] });
  const sent = await h.drive({ prompt: userPrompt("run the tests"), agent: "build" });
  assert.ok(sent.length > 0);
  const assertion = h.assertions[0]!.input;
  assert.equal(assertion.sessionID, "session-1");
  assert.equal(assertion.agent, "build");
  assert.equal(assertion.action, "shell");
  assert.deepEqual(assertion.resources, ["npm test"]);
  assert.equal(answered(h, "c1"), "allow_once");
  await h.dispose();
});

test("a deny rule answers the reject option", async () => {
  const h = harness({ turns: [[askCall, askPermission, { text: "done" }]] }, { assert: denying });
  await h.drive({ prompt: userPrompt("run the tests") }).catch(() => undefined);
  assert.equal(answered(h, "c1"), "reject_once");
  await h.dispose();
});

test("a plain rejection answers the reject option and fences the step", async () => {
  const h = harness(
    { turns: [[askCall, askPermission, { afterMs: 5_000 }, { text: "done" }]] },
    { assert: rejecting, cancelSettleMs: 300 },
  );
  const result = await h.settle({ prompt: userPrompt("run the tests") });
  assert.equal(answered(h, "c1"), "reject_once");
  assert.ok(h.events.some((entry) => entry.event === "turn.fenced"));
  // A decision the user just made is a normal stop for the host, not an unknown
  // finish reason it reports as a provider failure.
  assert.equal(finish(result.parts)?.finishReason.raw, "cancelled");
  assert.equal(finish(result.parts)?.finishReason.unified, "stop");
  await h.dispose();
});

test("an abort while asking removes the pending request", async () => {
  // An assertion that never answers is what a pending OpenCode prompt is.
  const seen: Parameters<typeof asking>[0] = [];
  const h = harness(
    { turns: [[askCall, askPermission, { afterMs: 10_000 }, { text: "done" }]] },
    { assert: asking(seen), cancelSettleMs: 300 },
  );
  const abort = new AbortController();
  const turn = h.drive({ prompt: userPrompt("run the tests"), signal: abort.signal }).catch(() => undefined);
  // The ask is outstanding: the assertion was called and never returned.
  await waitFor(() => (seen.length > 0 ? true : undefined));
  abort.abort();
  await turn;
  assert.equal(answered(h, "c1"), "cancelled");
  await h.dispose();
});

test("no grant option is ever selected", async () => {
  // Every request offers the Vibe grant options; the relay may not pick one.
  const h = harness({
    turns: [
      [
        askCall,
        askPermission,
        { call: { id: "c2", tool: "write_file", input: { filePath: "a.txt", content: "x" } } },
        { permission: { id: "c2" } },
        { text: "done" },
      ],
    ],
  });
  await h.drive({ prompt: userPrompt("go") });
  const answers = h.entries("permission-answer");
  assert.equal(answers.length, 2);
  for (const entry of answers) {
    const option = (entry.answer as { outcome?: { optionId?: string; outcome?: string } }).outcome?.optionId;
    assert.equal(option, "allow_once");
    assert.ok(!option?.includes("always"));
  }
  await h.dispose();
});

test("a silent operation never reaches the relay", async () => {
  // Vibe runs reads and allowlisted commands without asking; nothing may appear
  // in OpenCode for them.
  const h = harness({
    turns: [
      [
        { call: { id: "s1", tool: "read_file", input: { filePath: "a.txt" } } },
        { update: { id: "s1", status: "completed", text: "contents" } },
        { call: { id: "s2", tool: "bash", input: { command: "ls" } } },
        { update: { id: "s2", status: "completed", text: "a.txt" } },
        { text: "done" },
      ],
    ],
  });
  await h.drive({ prompt: userPrompt("look around") });
  assert.equal(h.assertions.length, 0);
  assert.equal(h.entries("permission-answer").length, 0);
  await h.dispose();
});

test("an outside-directory ask asserts the directory before the action", async () => {
  const h = harness({
    turns: [
      [
        { call: { id: "c1", tool: "read_file", input: { filePath: "/elsewhere/target.txt" } } },
        { permission: { id: "c1", scope: ["outside_directory"] } },
        { text: "done" },
      ],
    ],
  });
  await h.drive({ prompt: userPrompt("read it") });
  assert.deepEqual(h.assertions.map((entry) => entry.input.action), ["external_directory", "read"]);
  assert.deepEqual(h.assertions[0]!.input.resources, ["/elsewhere/*"]);
  assert.equal(h.assertions[1]!.input.action, "read");
  await h.dispose();
});

test("an ask with no announced call is cancelled without an assertion", async () => {
  const h = harness({ turns: [[{ permission: { id: "ghost" } }, { text: "done" }]] });
  await h.drive({ prompt: userPrompt("go") });
  assert.equal(h.assertions.length, 0);
  assert.equal(answered(h, "ghost"), "cancelled");
  assert.ok(h.events.some((entry) => entry.event === "permission.refused"));
  await h.dispose();
});

test("a second ask for one call is cancelled instead of asserted twice", async () => {
  const h = harness({
    turns: [
      [
        askCall,
        // Two asks for the same announcement: one maps, the other cannot.
        { permissions: [{ id: "c1" }, { id: "c1" }] },
        { text: "done" },
      ],
    ],
  });
  await h.drive({ prompt: userPrompt("run it") });
  assert.equal(h.assertions.length, 1);
  const outcomes = h
    .entries("permission-answer")
    .map((entry) => (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome);
  assert.equal(outcomes.filter((outcome) => outcome?.optionId === "allow_once").length, 1);
  assert.equal(outcomes.filter((outcome) => outcome?.outcome === "cancelled").length, 1);
  await h.dispose();
});

/** The option id the fake was answered with for one call. */
function answered(h: ReturnType<typeof harness>, id: string): string | undefined {
  const entry = h.entries("permission-answer").find((candidate) => candidate.id === id);
  if (!entry) return undefined;
  const outcome = (entry.answer as { outcome?: { outcome?: string; optionId?: string } }).outcome;
  return outcome?.optionId ?? outcome?.outcome;
}

/** What Vibe 3.2.8+ offers for a file call that leaves the workspace. */
function outside(path: string): AcpPermissionOption[] {
  return [
    { optionId: "allow_once_outside_workspace", name: `Allow once (outside the workspace: ${path})`, kind: "allow_once" },
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];
}
const ABSENT_GLOB = `${ABSENT_SLASH.replace(/\/[^/]+$/, "")}/*`;

test("an outside-workspace grant checks the real target, even behind a link inside the project", () => {
  assert.deepEqual(mapped({ tool: "edit", rawInput: { filePath: "link/target.txt" }, options: outside(ABSENT) }), {
    kind: "assert",
    tool: "edit",
    checks: [
      { action: "external_directory", resources: [ABSENT_GLOB] },
      { action: "edit", resources: ["link/target.txt"] },
    ],
  });
  // The announced path already says so: one check, not two.
  assert.deepEqual(mapped({ tool: "read_file", rawInput: { filePath: ABSENT }, options: outside(ABSENT) }), {
    kind: "assert",
    tool: "read_file",
    checks: [
      { action: "external_directory", resources: [ABSENT_GLOB] },
      { action: "read", resources: [ABSENT_SLASH] },
    ],
  });
  assert.deepEqual(mapped({ tool: "other", rawInput: {}, options: outside(ABSENT) }), {
    kind: "assert",
    tool: "other",
    checks: [
      { action: "external_directory", resources: [ABSENT_GLOB] },
      { action: "vibe", resources: ["other"] },
    ],
  });
});

test("an outside-workspace grant without a readable target is refused", () => {
  const rawInput = { filePath: "link/target.txt" };
  const [allow, deny] = outside(ABSENT);
  for (const options of [
    outside("relative/target.txt"),
    [{ ...allow!, name: "Allow once" }, deny!],
    [{ ...allow!, name: undefined }, deny!],
    [allow!, allow!, deny!],
    ...(WINDOWS ? [] : [outside("/allowed\\x0adir/target.txt")]),
  ]) {
    assert.equal(mapped({ tool: "edit", rawInput, options }).kind, "refuse", JSON.stringify(options));
  }
});

test("only a one-time grant is ever answered", () => {
  const options = outside(ABSENT);
  assert.deepEqual(answer(options, "allowed"), { optionId: "allow_once_outside_workspace" });
  assert.deepEqual(answer(options, "denied"), { optionId: "reject_once" });
  assert.equal(answer(options, "interrupted"), "cancelled");
  assert.equal(answer([{ optionId: "allow_always" }, { optionId: "allow_session_exact" }], "allowed"), "cancelled");
  assert.equal(answer([{ optionId: "allow_once" }, ...options], "allowed"), "cancelled", "an ambiguous grant is not guessed");
});

test("an approved outside-workspace ask reaches Vibe, and a denied one does not", async () => {
  for (const [options, expected] of [
    [{}, "allow_once_outside_workspace"],
    [{ assert: denying }, "reject_once"],
  ] as const) {
    const h = harness(
      {
        turns: [
          [
            { call: { id: "c1", tool: "edit", input: { filePath: "link/target.txt" } } },
            { permission: { id: "c1", options: outside(ABSENT) } },
            { text: "done" },
          ],
        ],
      },
      options,
    );
    try {
      await h.settle({ prompt: userPrompt("edit it") });
      assert.equal(answered(h, "c1"), expected);
      if (expected.startsWith("allow")) {
        assert.deepEqual(h.assertions.map((entry) => entry.input.action), ["external_directory", "edit"]);
      }
    } finally {
      await h.dispose();
    }
  }
});
