import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { VibeAgentPool, type VibeMode, type VibePermission } from "../src/pool.ts";
import { runVibeTask, VibeAcpError, pathFromTitle, decidePermission, explainTurnError, type PermissionAsk } from "../src/vibe.ts";
import { AcpError } from "../src/acp-client.ts";
import { isCompatibleAgentVersion, parseSemver, type AcpPermissionRequest } from "../src/protocol.ts";
import { vibeResource, askViaPermission, resolveSessionCwd } from "../index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_AGENT = join(here, "fake-agent.mjs");

const scratch = mkdtempSync(join(tmpdir(), "vibe-acp-test-"));

interface RunOverrides {
  prompt?: string;
  mode?: string;
  permission?: string;
  timeoutSeconds?: number;
  silenceMs?: number;
  ask?: (ask: PermissionAsk) => Promise<boolean>;
  askResult?: boolean;
  /** When set, the ask callback rejects with this error (a rejection). */
  askError?: Error;
  /** When set, the ask callback resolves only after this many ms. */
  askDelayMs?: number;
  signal?: AbortSignal;
  cwd?: string;
  /** Extra fake-agent arguments (behavior modifiers). */
  agentArgs?: string[];
}

function makePool(behavior?: string, opts: RunOverrides = {}) {
  const cwd = opts.cwd ?? mkdtempSync(join(scratch, `${behavior ?? "default"}-`));
  const { cwd: _ignore, agentArgs, ...rest } = opts;
  const pool = new VibeAgentPool({
    command: "node",
    args: [FAKE_AGENT, behavior ?? "default", ...(agentArgs ?? [])],
    ephemeral: true,
    idleMs: 0,
    maxProcesses: 2,
    ...rest,
  });
  return { pool, cwd };
}

function run(behavior?: string, overrides: RunOverrides & { cwd?: string } = {}) {
  const created = makePool(behavior, overrides);
  const pool = created.pool;
  const dir = created.cwd;
  const progress: string[] = [];
  const askCalls: PermissionAsk[] = [];
  const promise = runVibeTask({
    pool,
    cwd: dir,
    prompt: overrides.prompt ?? "Say hello to the test harness.",
    mode: (overrides.mode as VibeMode | undefined) ?? "smart-approve",
    permission: (overrides.permission as VibePermission | undefined) ?? "approve",
    timeoutSeconds: overrides.timeoutSeconds ?? 30,
    silenceMs: overrides.silenceMs,
    onProgress: (p) => progress.push(p.status),
    ask: overrides.ask
      ? overrides.ask
      : (ask) => {
          askCalls.push(ask);
          const delay = overrides.askDelayMs
            ? (fn: () => void) => setTimeout(fn, overrides.askDelayMs)
            : (fn: () => void) => fn();
          if (overrides.askError) {
            return new Promise((_, reject) => delay(() => reject(overrides.askError)));
          }
          return new Promise((resolve) => delay(() => resolve(overrides.askResult ?? true)));
        },
    signal: overrides.signal,
  });
  return { pool, cwd: dir, progress, askCalls, promise };
}

test.after(() => rmSync(scratch, { recursive: true, force: true }));

test("happy path: trivial prompt, streamed progress, correct final text", async () => {
  const { pool, progress, promise } = run("default");
  const result = await promise;
  assert.match(result.text, /Echo:/);
  assert.ok(result.stopReason === "end_turn");
  assert.equal(result.cancelled, false);
  assert.ok(result.usage && result.usage.totalTokens > 0, "usage reported");
  assert.ok(progress.length > 0, "progress streamed");
  assert.ok(progress.some((s) => s.includes("starting")));
  await pool.disposeAll();
});

test("unparsable frames: a non-JSON line on stdout does not break the turn", async () => {
  // Agents occasionally print diagnostics on stdout; the client must skip
  // unusable lines rather than fail the turn over them.
  const { pool, promise } = run("garbage");
  const result = await promise;
  assert.match(result.text, /Survived the banner/);
  assert.equal(result.stopReason, "end_turn");
  await pool.disposeAll();
});

test("file-writing prompt: file exists, progress showed the tool stage", async () => {
  const dir = mkdtempSync(join(scratch, "tool-file-"));
  const marker = join(dir, "marker.txt");
  const { pool, progress, promise } = run("tool-file", {
    cwd: dir,
    prompt: `Write the marker file at ${marker} with any content.`,
  });
  const result = await promise;
  assert.ok(result.toolCount >= 1, "at least one tool call");
  assert.ok(progress.some((s) => s.startsWith("running:")), "progress showed a tool stage");
  assert.ok(result.filesTouched.length >= 1, "files touched reported");
  assert.ok(existsSync(marker), "marker file was written");
  await pool.disposeAll();
});

test("cancel mid-turn: no orphan, reported as cancelled", async () => {
  const controller = new AbortController();
  const { pool, promise } = run("slow", { permission: "approve", signal: controller.signal });
  await new Promise((r) => setTimeout(r, 400)); // turn is well underway
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.stopReason, "cancelled");
  await pool.disposeAll();
  assert.equal(pool.size, 0, "no warm process left after dispose");
});

test("cancel during cold start: reported as cancelled, not timed out", async () => {
  const controller = new AbortController();
  const { pool, promise } = run("coldstart", { prompt: "cancel me early", signal: controller.signal });
  // Abort right away: session/new is still pending (800ms), so the abort hits
  // the handshake, not the prompt.
  await new Promise((r) => setTimeout(r, 100));
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true, "reported as cancelled");
  assert.ok(!/timeout|stall/i.test(result.stopReason), "not reported as a timeout");
  await pool.disposeAll();
});

test("process killed mid-turn: prompt settles with an error, no hang", async () => {
  const { pool, promise } = run("crash");
  const started = Date.now();
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /exited before answering/);
    return true;
  });
  assert.ok(Date.now() - started < 10_000, "settled quickly, did not wait out the budget");
  await pool.disposeAll();
});

test("auth not set up (spawn fails): error names the setup step", async () => {
  const pool = new VibeAgentPool({
    command: "/nonexistent/vibe-acp-binary",
    ephemeral: true,
    idleMs: 0,
  });
  await assert.rejects(
    runVibeTask({
      pool,
      cwd: scratch,
      prompt: "hi",
      timeoutSeconds: 5,
      silenceMs: 2000,
    }),
    (error) => {
      assert.ok(error instanceof VibeAcpError);
      // The message must tell the user how to fix it: install or sign in.
      assert.match(error.message, /vibe-acp is not installed|vibe --setup|MISTRAL_API_KEY/i);
      return true;
    },
  );
  await pool.disposeAll();
});

test("JSON-RPC error mid-turn: clean failure, no crash", async () => {
  const { pool, promise } = run("rpc-error");
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /boom: agent internal error/);
    return true;
  });
  await pool.disposeAll();
});

test("silence timeout path triggers", async () => {
  const { pool, promise } = run("silent", { silenceMs: 300, timeoutSeconds: 30 });
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /no update from the agent/i);
    return true;
  });
  await pool.disposeAll();
});

test("budget timeout on a chatty turn says the budget ran out, not silence", async () => {
  // The absolute budget fires while the agent is actively streaming (a
  // genuinely slow task): the error must not claim the agent went quiet,
  // and must point at raising the budget or splitting the task.
  const { pool, progress, promise } = run("chatty", { timeoutSeconds: 5 });
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VibeAcpError);
    assert.match(error.message, /budget ran out/i);
    assert.doesNotMatch(error.message, /no update from the agent/i);
    return true;
  });
  // The turn really was chatty: chunks streamed before the budget fired.
  assert.ok(progress.length > 1, "progress was streaming when the budget ran out");
  await pool.disposeAll();
});

test("two concurrent calls on the same cwd: refcount holds, no cross-kill", async () => {
  const { pool, cwd, promise: slow } = run("slow");
  // Second call on the same warm process while the first is still running.
  // Both are "slow" turns (same agent behavior); the point is they run
  // concurrently on one process without either killing it.
  const fast = runVibeTask({
    pool,
    cwd,
    prompt: "second concurrent call",
    permission: "approve",
    timeoutSeconds: 30,
  });
  const [slowResult, fastResult] = await Promise.all([slow, fast]);
  assert.match(slowResult.text, /chunk 16/);
  assert.match(fastResult.text, /chunk 16/);
  // Two distinct ACP sessions on the same process: the warm pool multiplexes.
  assert.ok(slowResult.sessionId && fastResult.sessionId);
  assert.notEqual(slowResult.sessionId, fastResult.sessionId, "distinct sessions");
  // One shared warm process served both; the first call's end() must not have
  // killed it while the second was mid-prompt.
  assert.equal(pool.size, 1, "one shared warm process remained");
  await pool.disposeAll();
});

test("two concurrent calls on different cwds: two processes, independent", async () => {
  const a = run("default", { prompt: "call A" });
  const b = run("default", { prompt: "call B" });
  const [ra, rb] = await Promise.all([a.promise, b.promise]);
  assert.match(ra.text, /Echo: call A/);
  assert.match(rb.text, /Echo: call B/);
  await a.pool.disposeAll();
  await b.pool.disposeAll();
});

test("acquire after disposeAll is refused instead of spawning an orphan", async () => {
  // Unloading the plugin must fence the pool: a call that lands during or
  // after the teardown would otherwise spawn a process nobody reaps (the
  // sweep timer is already cleared), leaving 160-280 MB and a registry row
  // the next startup's orphan sweep keeps forever (the server pid is still
  // alive, so the row "belongs" to it).
  const { pool, promise } = run("default");
  await promise;
  await pool.disposeAll();
  await assert.rejects(pool.acquire(scratch), /shutting down/);
  assert.equal(pool.size, 0, "no process was started for the late call");
  // A second unload is a no-op, not an error.
  await pool.disposeAll();
});

test("a creation that finishes after disposeAll is torn down by itself", async () => {
  // The fence must cover the in-flight cold start, not just new acquire
  // calls: a spawn that resolves AFTER disposeAll captured its key list would
  // otherwise be invisible to the teardown. (The default 30-minute idle
  // window is deliberate: a leaked entry must not get away with being
  // reclaimed by its own idle timer — that is the bug under test.)
  const cold = new VibeAgentPool({
    command: "node",
    args: [FAKE_AGENT, "slowinit"],
    ephemeral: true,
  });
  const creating = cold.acquire(scratch);
  await new Promise((r) => setTimeout(r, 50)); // handshake (300ms) is in flight
  await cold.disposeAll(); // captures an empty key list; the creation is in `creating`
  const acquired = await creating.then(
    (agent) => agent,
    (error) => {
      assert.match(String(error), /shutting down/);
      return undefined;
    },
  );
  if (acquired) acquired.release();
  // Give the self-teardown (the dispose ladder) a moment to land.
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(cold.size, 0, "the late creation did not leave a warm process");
  await cold.disposeAll();
});

test("cancelling one call on a shared process does not kill the sibling", async () => {
  // The refcount invariant from the plan: one call's cancel (and its end-of-
  // turn release) must not tear down the process a sibling is still using.
  const controller = new AbortController();
  const first = run("slow", { permission: "approve", signal: controller.signal });
  // Wait until the first turn is well underway on its warm process.
  await new Promise((r) => setTimeout(r, 600));
  const second = runVibeTask({
    pool: first.pool,
    cwd: first.cwd,
    prompt: "sibling call",
    permission: "approve",
    timeoutSeconds: 30,
  });
  // Cancel the first while the second is mid-prompt on the same process.
  controller.abort();
  const [firstResult, secondResult] = await Promise.all([first.promise, second]);
  assert.equal(firstResult.cancelled, true, "the first call reported its cancel");
  assert.match(secondResult.text, /chunk 16/, "the sibling finished its own turn");
  assert.equal(first.pool.size, 1, "the shared process survived the sibling's turn");
  await first.pool.disposeAll();
});

test("a late cancel after a quiet stretch reports cancelled, not a timeout", async () => {
  // M2: the agent goes silent (no chunks), the user cancels near the end of
  // the silence window. The silence timer must not beat the abort grace into
  // reporting a hang for what the user did on purpose.
  const controller = new AbortController();
  const { pool, promise } = run("slow", {
    permission: "approve",
    signal: controller.signal,
    silenceMs: 1_200,
    timeoutSeconds: 30,
  });
  // Let the turn start streaming, then wait until most of the silence window
  // has elapsed since the last update, and cancel.
  await new Promise((r) => setTimeout(r, 900));
  controller.abort();
  const result = await promise;
  assert.equal(result.cancelled, true, "reported as cancelled");
  assert.equal(result.stopReason, "cancelled");
  await pool.disposeAll();
});

test("permission flow: ask -> prompt -> session grant; permanent never selected", async () => {
  const { pool, askCalls, promise } = run("permission", { permission: "ask" });
  const result = await promise;
  assert.ok(askCalls.length >= 1, "the permission prompt was invoked");
  assert.match(result.text, /Selected allow_always/, "session-scoped grant selected");
  assert.doesNotMatch(result.text, /allow_always_permanent/, "permanent grant never selected");
  await pool.disposeAll();
});

test("permission flow (no-title wire shape): action named from option labels", async () => {
  // The real vibe-acp 3.1.x sends only a toolCallId in the request (null
  // fields are dropped on the wire). The bridge must still show the user what
  // they are approving, from the option's required_permissions labels.
  const { pool, askCalls, promise } = run("permission", {
    permission: "ask",
    agentArgs: ["no-title"],
  });
  const result = await promise;
  assert.equal(askCalls.length, 1, "the permission prompt was invoked");
  assert.match(askCalls[0]!.message, /bash: git status/, "action named from the option labels");
  assert.match(result.text, /Selected allow_always/, "session-scoped grant selected");
  await pool.disposeAll();
});

test("permission request without a sessionId is refused; the turn survives", async () => {
  // ACP makes sessionId required (the real agent always sends it). An
  // off-spec request must be answered with an error — not a pause of the
  // hang detector for the whole process — and the turn must continue after
  // the refusal.
  const { pool, askCalls, promise } = run("permission", {
    permission: "ask",
    agentArgs: ["no-session"],
  });
  const result = await promise;
  assert.equal(askCalls.length, 0, "the off-spec request never reached the user");
  assert.match(result.text, /Denied by the user/, "the agent saw the refusal and moved on");
  assert.equal(result.cancelled, false, "the turn completed, it was not a cancellation");
  await pool.disposeAll();
});

test("permission deny: request cancelled, the turn continues and completes", async () => {
  const { pool, askCalls, promise } = run("permission", { permission: "deny" });
  const result = await promise;
  assert.equal(askCalls.length, 0, "no prompt under the deny policy");
  assert.match(result.text, /Denied by the user/, "the agent reported the refusal");
  assert.equal(result.cancelled, false, "the turn completed, it was not a cancellation");
  await pool.disposeAll();
});

test("permission flow: a session grant means the same pattern is not asked twice", async () => {
  const { pool, askCalls, promise } = run("permission-twice", { permission: "ask" });
  const result = await promise;
  assert.equal(askCalls.length, 1, "the second same-pattern action did not ask again");
  assert.match(result.text, /without asking again/, "the agent ran the second action on the grant");
  assert.match(result.text, /selected allow_always/, "session-scoped grant selected");
  await pool.disposeAll();
});

test("permission flow: with only an once grant, the same pattern is asked again", async () => {
  const { pool, askCalls, promise } = run("permission-twice", {
    permission: "ask",
    agentArgs: ["once-only"],
  });
  const result = await promise;
  assert.equal(askCalls.length, 2, "an once grant does not cover the second action");
  assert.match(result.text, /Second action/, "the second action ran after its own approval");
  await pool.disposeAll();
});

test("a slow permission answer does not trip the silence timeout", async () => {
  // The agent is quiet for the whole time the user decides; the 1s silence
  // window must be paused for it, not let the turn die at 1s.
  const { pool, askCalls, promise } = run("permission-slow", {
    permission: "ask",
    askDelayMs: 2_500,
    silenceMs: 1_000,
    timeoutSeconds: 30,
  });
  const started = Date.now();
  const result = await promise;
  assert.equal(askCalls.length, 1);
  assert.ok(Date.now() - started >= 2_500, "the ask really waited for the user");
  assert.match(result.text, /Done\./, "the turn completed after the slow answer");
  assert.equal(result.cancelled, false);
  await pool.disposeAll();
});

test("a rejection with feedback ends the turn and reaches the model", async () => {
  // OpenCode's contract: a rejection with feedback (or a deny rule) rejects
  // assert with a Tool.Error. The reason must land in the result, not be
  // dropped while the Vibe turn limps on.
  const feedback = new Error("no — use the staging database, not prod");
  feedback.name = "Tool.Error";
  const { pool, promise } = run("permission-slow", {
    permission: "ask",
    askError: feedback,
  });
  const result = await promise;
  assert.equal(result.stopReason, "permission_rejected", "the turn was ended by the rejection");
  assert.match(result.text, /staging database/, "the feedback reached the model-facing text");
  await pool.disposeAll();
});

test("a plain rejection cancels the request; Vibe continues with its own policy", async () => {
  const plain = new Error("denied");
  const { pool, askCalls, promise } = run("permission", { permission: "ask", askError: plain });
  const result = await promise;
  assert.equal(askCalls.length, 1);
  assert.match(result.text, /Denied by the user/, "the agent saw the refusal and moved on");
  assert.notEqual(result.stopReason, "permission_rejected", "no feedback, no forced end");
  await pool.disposeAll();
});

test("version gate: unknown agent version is refused loudly", async () => {
  const { pool, promise } = run("version-mismatch");
  await assert.rejects(promise, /not supported by this plugin/);
  await pool.disposeAll();
});

test("isCompatibleAgentVersion: 3.2.0 and newer, nothing older", () => {
  assert.equal(isCompatibleAgentVersion("3.2.0"), true);
  assert.equal(isCompatibleAgentVersion("3.2.1"), true);
  assert.equal(isCompatibleAgentVersion("3.3.0"), true);
  assert.equal(isCompatibleAgentVersion("4.0.0"), true);
  assert.equal(isCompatibleAgentVersion("3.1.5"), false);
  assert.equal(isCompatibleAgentVersion("3.0.4"), false);
  assert.equal(isCompatibleAgentVersion("2.9.9"), false);
  assert.equal(isCompatibleAgentVersion(undefined), false);
  assert.equal(isCompatibleAgentVersion("not-a-version"), false);
  assert.deepEqual(parseSemver("3.1.5"), [3, 1, 5]);
});

test("a budget-exhausted error is made actionable (points at vibe_budget)", () => {
  // The agent answers a turn with its own "Vibe budget exhausted" when the
  // monthly allowance is spent (verified live at 100% budget). The model must
  // get an actionable message, not the bare line: check the allowance with
  // vibe_budget, hold for the reset, or split the work.
  const err = new AcpError("Vibe budget exhausted.");
  const translated = explainTurnError(err, 0);
  assert.ok(translated instanceof VibeAcpError);
  assert.match(translated.message, /budget exhausted/i);
  assert.match(translated.message, /vibe_budget/, "points at the budget tool");
  assert.match(translated.message, /reset/i, "mentions the reset");
  // A different exhaustion phrasing from the agent is caught the same way.
  assert.match(explainTurnError(new AcpError("Error: quota exceeded for this plan"), 0).message, /vibe_budget/);
});

test("pathFromTitle: pulls the path out of edit/write titles only", () => {
  assert.equal(pathFromTitle("edit", "Edit src/foo.py"), "src/foo.py");
  assert.equal(pathFromTitle("edit", "Write /abs/path/marker.txt"), "/abs/path/marker.txt");
  assert.equal(pathFromTitle("edit", "write_file: ~/notes/todo.md"), "~/notes/todo.md");
  assert.equal(pathFromTitle("edit", "Replace config.json"), "config.json");
  assert.equal(pathFromTitle("edit", "Edit the main module"), undefined);
  assert.equal(pathFromTitle("execute", "Edit src/foo.py"), undefined, "non-edit kinds ignored");
  assert.equal(pathFromTitle("read", "Open src/foo.py"), undefined, "read kinds ignored");
});

test("vibeResource: distinct actions never share a resource (injective, wildcard-free)", () => {
  // The regression this guards: the resource used to strip `*` and `?` from the
  // title, which is NOT injective — distinct actions mapped to the SAME
  // resource, and since "always" saves the resource as a durable rule, one
  // "always" pre-approved the distinct other action. The resource must be a
  // lossless, wildcard-free encoding of the full title, so two distinct raw
  // titles ALWAYS produce two distinct resources, and no wildcard survives
  // (a saved rule can never widen past the approved action).
  const titles = [
    "bash: git status",
    "bash: git status ?", // old code: both stripped to "vibe: bash: git status"
    "bash: npm test",
    "bash: npm test *", // old code: both stripped to "vibe: bash: npm test"
    "bash: npm test ?", // old code: same resource as the "*" variant too
    "bash: *",
    "bash: git status?",
    "bash: *?*",
    "bash: pip install requests",
    "bash: rm -rf node_modules *",
    "Vibe wants to act",
    "fetching from C:\\corp\\share",
    "fetching from C:/corp/share", // a backslash and a slash are distinct actions
    "edit /a/b\\c.txt",
    "\\",
    "*",
    "****??",
    " ",
    "  ", // distinct raw inputs (upstream trims before calling) — distinct resources
    "",
  ];
  // The mapping is injective over the set.
  const resources = new Set(titles.map(vibeResource));
  assert.equal(resources.size, new Set(titles).size, "distinct titles give distinct resources");
  // The exact colliding pairs the old wildcard-strip merged:
  assert.notEqual(vibeResource("bash: git status"), vibeResource("bash: git status ?"));
  assert.notEqual(vibeResource("bash: npm test"), vibeResource("bash: npm test *"));
  assert.notEqual(vibeResource("bash: npm test *"), vibeResource("bash: npm test ?"));
  // No OpenCode wildcard (or the normalized backslash) survives into the
  // resource, so a saved rule cannot widen; and no resource is empty.
  for (const title of titles) {
    const resource = vibeResource(title);
    assert.match(resource, /^vibe:/, "stable, recognizable prefix");
    assert.doesNotMatch(resource, /[*?]/, `wildcard-free resource for ${JSON.stringify(title)}`);
    assert.doesNotMatch(resource, /[\\/]/, `no slash or backslash in resource for ${JSON.stringify(title)}`);
  }
  // The encoding is stable for stable input: the same title re-encodes to the
  // same resource, so a re-ask after a restart matches the saved rule.
  assert.equal(vibeResource("bash: git status"), vibeResource("bash: git status"));
});

test("the permission resource keeps full long actions distinct (not display-truncated)", () => {
  // The display title is truncated at 240 chars for the UI. The RESOURCE must
  // NOT be that truncated string: two distinct long actions sharing a 240-char
  // prefix would otherwise merge into one resource, and a single "always"
  // would pre-approve both. decidePermission now passes the full name (capped
  // well above the display limit) as resourceTitle.
  const prefix = "bash: npm install " + "x".repeat(237);
  const a = `${prefix}-alpha`;
  const b = `${prefix}-beta`;
  // The full-name resource distinguishes them…
  assert.notEqual(vibeResource(a), vibeResource(b));
  // …but the old display-truncation (240) would have merged them.
  const trunc = (s: string) => (s.length > 240 ? `${s.slice(0, 237)}...` : s);
  assert.equal(trunc(a), trunc(b));
  assert.equal(vibeResource(trunc(a)), vibeResource(trunc(b)));
});

test("askViaPermission: a Tool.Error rejection is rethrown, a plain one is not", async () => {
  // The bridge's contract (verified against the SDK's assert docstring): a
  // rejection *with feedback* (deny rule, or typed reason) rejects with a
  // Tool.Error and must be rethrown so the run ends and the model reads the
  // reason; a plain rejection resolves to false (cancel this request).
  const feedback = new Error("no — not the prod database");
  feedback.name = "Tool.Error";

  // 1) feedback → rethrown (same error, so the message survives).
  await assert.rejects(
    askViaPermission(
      { permission: { assert: async () => { throw feedback; } } } as never,
      { sessionID: "s", agent: "a", messageID: "m", id: "i" },
      "bash: git push",
      "bash: git push",
      "Vibe wants to act",
    ),
    (error: unknown) => error === feedback,
  );

  // 2) plain rejection → false.
  const plain = await askViaPermission(
    { permission: { assert: async () => { throw new Error("denied"); } } } as never,
    { sessionID: "s", agent: "a", messageID: "m", id: "i" },
    "bash: git push",
    "bash: git push",
    "Vibe wants to act",
  );
  assert.equal(plain, false);

  // 3) approval → true.
  const ok = await askViaPermission(
    { permission: { assert: async () => {} } } as never,
    { sessionID: "s", agent: "a", messageID: "m", id: "i" },
    "bash: git push",
    "bash: git push",
    "Vibe wants to act",
  );
  assert.equal(ok, true);
});

test("resolveSessionCwd: absolute, relative, @-strip, and Windows rejection", async () => {
  // A minimal ctx: sessionDirectory falls back to ctx.location.directory when
  // the session lookup fails (the offline case).
  const ctx = {
    location: { directory: "/proj/root" },
    session: { get: async () => { throw new Error("no session"); } },
  } as unknown as Parameters<typeof resolveSessionCwd>[0];

  // Absolute path: used as-is.
  assert.equal(await resolveSessionCwd(ctx, "s", "/abs/path"), "/abs/path");
  // Relative path: resolved against the session (fallback) directory.
  assert.equal(await resolveSessionCwd(ctx, "s", "sub/dir"), "/proj/root/sub/dir");
  // A leading @ is stripped (built-in tools accept it; a custom tool must not).
  assert.equal(await resolveSessionCwd(ctx, "s", "@abs"), "/proj/root/abs");
  // A Windows drive path can never exist on POSIX: rejected loudly.
  await assert.rejects(resolveSessionCwd(ctx, "s", "C:\\repo"), /Windows path/i);
  // No path: the session (fallback) directory.
  assert.equal(await resolveSessionCwd(ctx, "s", undefined), "/proj/root");
});

test("permission ask: the title the bridge sees is the action, not the heading", async () => {
  // End-to-end through runVibeTask: decidePermission must hand the bridge the
  // action title (here from the option label, the real no-title wire shape),
  // and the message carries the heading. A regression to a constant heading
  // as title would re-blanket "always" approvals.
  const { pool, askCalls, promise } = run("permission", {
    permission: "ask",
    agentArgs: ["no-title"],
  });
  await promise;
  assert.equal(askCalls.length, 1);
  assert.equal(askCalls[0]!.title, "bash: git status", "title is the action");
  assert.match(askCalls[0]!.message, /^Vibe wants to act/, "heading is in the message");
  await pool.disposeAll();
});

test("permission ask: with no wire title and no labels, the streamed tool title names the action", async () => {
  // The real agent publishes the tool (title streamed) before it asks for
  // permission. When neither the wire request nor the option labels carry a
  // name, the streamed title is the only source — and it must be what the
  // user sees and what "always" would save.
  const { pool, askCalls, promise } = run("permission", {
    permission: "ask",
    agentArgs: ["no-title,no-labels"],
  });
  const result = await promise;
  assert.equal(askCalls.length, 1, "the permission prompt was invoked");
  assert.equal(askCalls[0]!.title, "bash: git status", "the streamed tool title names the action");
  assert.match(result.text, /Selected allow_always/, "the turn completed on the approval");
  await pool.disposeAll();
});

test("a permission request packed with the final response is not asked to the user", async () => {
  // The agent packs the turn's final prompt response and a fresh
  // request_permission (same session) into one pipe read — off-spec, but the
  // client must not open a real host permission prompt for a run that is one
  // microtask from done: the run's unregister must land first, and the packed
  // request must be answered "cancelled" without reaching the user.
  const { pool, askCalls, promise } = run("permission-packturn", { permission: "ask" });
  const result = await promise;
  assert.match(result.text, /Wrapping up/, "the turn completed normally");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(askCalls.length, 0, "the packed request never reached the host prompt");
  await pool.disposeAll();
});

test("decidePermission: long actions keep their full name in the resource, not the display cut", async () => {
  // The display title is truncated at 240 for the UI. The RESOURCE must be
  // the full action name (decidePermission passes it as resourceTitle, capped
  // well above the display limit): two distinct long actions sharing a 240
  // char prefix must not merge into one resource, or one "always" would
  // pre-approve both.
  const long = `bash: npm install ${"x".repeat(300)}`; // 316 chars, past the 240 display cut
  const asks: PermissionAsk[] = [];
  const request: AcpPermissionRequest = {
    sessionId: "s",
    toolCall: { toolCallId: "tc-1", title: long },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      {
        optionId: "allow_always",
        name: "Allow for remainder of this session",
        kind: "allow_always",
        _meta: { required_permissions: [{ label: long }] },
      },
    ],
  };
  const outcome = await decidePermission(
    request,
    "ask",
    (ask) => {
      asks.push(ask);
      return Promise.resolve(true);
    },
    () => undefined,
  );
  assert.equal(outcome.outcome, "selected");
  assert.equal(asks.length, 1);
  assert.equal(asks[0]!.resourceTitle, long, "the resource keeps the full name");
  assert.ok(asks[0]!.title!.length <= 240, "the display title is truncated");
  assert.notEqual(asks[0]!.title, asks[0]!.resourceTitle);
});

test("decidePermission: a call leaving the workspace names its target and gets its own resource", async () => {
  const asks: PermissionAsk[] = [];
  const decide = (options: Array<{ optionId: string; name: string; kind: string }>) =>
    decidePermission(
      { sessionId: "s", toolCall: { toolCallId: "tc-1", title: "Edit link/a.txt" }, options },
      "ask",
      (ask) => {
        asks.push(ask);
        return Promise.resolve(true);
      },
      () => undefined,
    );
  await decide([{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }]);
  const outcome = await decide([
    {
      optionId: "allow_once_outside_workspace",
      name: "Allow once (outside the workspace: /elsewhere/a.txt)",
      kind: "allow_once",
    },
  ]);
  assert.deepEqual(outcome, { outcome: "selected", optionId: "allow_once_outside_workspace" });
  assert.equal(asks[0]!.resourceTitle, "Edit link/a.txt");
  assert.match(asks[1]!.title!, /\/elsewhere\/a\.txt/);
  assert.notEqual(asks[1]!.resourceTitle, asks[0]!.resourceTitle);
});

test("a long permission decision does not burn the absolute turn budget", async () => {
  // The agent asks permission, then is quiet while the user takes 5.3 s to
  // decide — past the 5 s turn budget (handshake + ask overhead ~0.1 s),
  // while the post-approval step alone (0.5 s) fits comfortably under a
  // fresh budget. The budget must pause for the decision (the agent is
  // waiting on the user, not hung): before the fix it fired at ~5.1 s,
  // mid-decision, killing a turn that had done nothing wrong — and the error
  // would have claimed the agent was "still working".
  const { pool, askCalls, promise } = run("permission-park", {
    permission: "ask",
    prompt: "post-approval 500",
    askDelayMs: 5_300,
    timeoutSeconds: 5,
  });
  const started = Date.now();
  const result = await promise;
  assert.equal(askCalls.length, 1, "the ask was answered");
  assert.ok(Date.now() - started >= 5_300, "the decision really took the full time");
  assert.match(result.text, /Finished the long step/, "the turn completed after the slow decision");
  assert.equal(result.cancelled, false);
  await pool.disposeAll();
});

test("a second permission ask after a feedback rejection is cancelled without a new host prompt", async () => {
  // A feedback rejection aborts the run, but the agent — still inside the
  // cancel grace — may try a different action in the same session and ask
  // again. The run is already dead: the client must cancel that second ask
  // instead of opening a fresh host permission prompt nobody can act on.
  const feedback = new Error("no — the test database, not prod");
  feedback.name = "Tool.Error";
  const { pool, askCalls, promise } = run("permission-postcancel", {
    permission: "ask",
    askError: feedback,
  });
  const result = await promise;
  assert.equal(askCalls.length, 1, "the second ask never reached the host prompt");
  assert.equal(result.stopReason, "permission_rejected", "the turn ended on the feedback");
  assert.match(result.text, /test database/, "the feedback reached the model-facing text");
  await pool.disposeAll();
});

test("an HTML error page is shortened before any hint is chosen, so a 404 page is not read as a missing binary", () => {
  const page = 'API error occurred: Status 404 Content-Type "text/html". Body: <!DOCTYPE html><html><head><title>404 Not Found</title></head><body>not found</body></html>';
  const explained = explainTurnError(new AcpError(page), 0);
  assert.equal(explained.message, 'API error occurred: Status 404 with an HTML error page instead of an answer ("404 Not Found").');
  assert.ok(!/not installed/.test(explained.message));
});
