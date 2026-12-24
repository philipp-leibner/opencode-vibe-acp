# opencode-vibe-acp

An OpenCode plugin for Mistral Vibe's own agent. It talks to Vibe over the [Agent Client Protocol](https://agentclientprotocol.com/) (`vibe-acp`) and gives OpenCode two ways to use it:

- **A provider called `vibe`.** It appears in the model picker next to your other providers. Pick a Vibe model and a reasoning-effort variant, and OpenCode runs the conversation through Vibe's agent as if Vibe were a normal model. Each OpenCode session gets one persistent `vibe-acp` session. Vibe's permission prompts go through OpenCode's own. Before the first prompt, a gate checks that the account is on a Vibe allowance and refuses the prompt if it is not.
- **A `vibe` tool.** It hands one self-contained task to Vibe for a single turn. The tool result is Vibe's final message and its token counts.

```text
opencode ─┬─ provider (primary turns) ──▶ one vibe-acp per session ──▶ Mistral models
          └─ vibe tool (one-shot) ──────▶ warm pooled vibe-acp ──────▶ Mistral models
```

## Why

From 1 December 2026, Mistral counts usage through "third-party coding tools or harnesses" against the small monthly **API** allowance instead of the **Vibe** allowance. According to Mistral support, sessions that Mistral's own agent serves still draw from the Vibe allowance, whichever client launches them. That covers `vibe-acp` (ACP) and headless `vibe -p`. What counts is that Vibe is the agent, not the ACP client name that the editor declares. Only a tool that calls the models directly with your Vibe key moves to the API allowance.

The provider lets OpenCode use Vibe's agent as a normal model backend. The `vibe` tool is the one-shot form for a self-contained task. Both keep the model calls inside Vibe, so both bill to the Vibe allowance.

Mistral classifies usage on its servers, so check your balances once a month anyway. After the metering reset, run one turn of known size and compare both balances. The provider's stream reports the usage of each turn as OpenCode's own usage, because that is what a provider does. The `vibe` tool reports its tokens in `metadata.usage` and not as the session's usage. This way a tool call never inflates the spend that OpenCode shows. These counts are what the monthly check needs.

## Requirements

- OpenCode v2 with the shared plugin server. The plugin source is TypeScript, and OpenCode loads it with its own runtime. The plugin never starts `node` itself. Its child process is `vibe-acp`, a Python script.
- macOS, Linux or Windows. CI runs the test suite on all three. On Windows, OpenCode's runtime (Bun) provides the Job Object containment described under "Limits to know". Without it, a stop falls back to `taskkill /T`.
- Node ≥ 22.18 for `npm test` and for type stripping of the `.ts` sources. Older 22.x versions need `--experimental-strip-types`.
- Mistral Vibe 3.2.0 or newer, installed so that `vibe-acp` is on `PATH`:

  ```bash
  uv tool install mistral-vibe
  ```

  Vibe 3.2 needs Python 3.12 or newer. Its `tree-sitter` 0.26 ships wheels for 3.14, so the old `--python 3.12` pin is no longer needed.

- A signed-in Vibe. Run `vibe --setup` once with your Vibe subscription account. The plugin uses Vibe's own credential store and never reads your key.

  Do **not** rely on `export MISTRAL_API_KEY`. The plugin removes `MISTRAL_API_KEY` from the environment before it starts `vibe-acp`, because a key in the environment would bill the turn to the API allowance. So an exported key alone still fails authentication. Sign in through Vibe's own store.

> **Runtime versions.** The plugin is verified against `vibe-acp` 3.2.1 and accepts any newer runtime. A build that reports 3.2.0 or later is used as it is, and the ACP handshake still has to agree on the protocol version. Anything older is refused with a clear message instead of quietly adapted to. `src/protocol.ts` holds the floor.

### When Vibe is missing or too old

The provider does not vanish from the picker. It shows one model, `Vibe not installed — read the fix` or `Vibe 3.1.5 is too old — read the fix`, and that model's reply names the command that fixes it: `uv tool install mistral-vibe`, or `uv tool upgrade mistral-vibe`. Nothing is sent to Vibe. The next start replaces the placeholder with the real models once the runtime is installed and current.

## Install

The plugin is a local directory. First install its one dependency, because OpenCode loads the `@opencode/plugin` SDK from the plugin's own `node_modules`. Then point OpenCode at the directory:

```bash
cd opencode-vibe-acp
npm install
```

```jsonc
// .opencode/opencode.jsonc  (project) or ~/.config/opencode/opencode.jsonc (global)
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./opencode-vibe-acp"]
}
```

You can also copy the folder into `.opencode/plugins/vibe-acp/`. OpenCode loads plugins there automatically. The object form takes optional settings:

```jsonc
{
  "plugins": [
    {
      "package": "./opencode-vibe-acp",
      "options": {
        "command": "vibe-acp",      // or a full path; also VIBE_ACP_BIN
        "maxProcesses": 2,          // warm processes to keep (each 160-280 MB)
        "idleMs": 1800000           // reclaim a warm process after this idle time
      }
    }
  ]
}
```

The OpenCode server's plugin watcher picks up changes to `opencode.jsonc`. A restart is the reliable way to apply them.

## Versions

Each release is tagged `vX.Y.Z` and listed under [Releases](https://github.com/philipp-leibner/opencode-vibe-acp/releases), with its changes in [CHANGELOG.md](CHANGELOG.md). To install a fixed version, check out its tag. The release notes name the Vibe version that each release supports.

## OpenChamber

[openchamber-vibe-status](https://github.com/philipp-leibner/openchamber-vibe-status) is a companion extension for OpenChamber. It shows your Vibe allowance on the Usage page, lets you pick Vibe's default model, and gives the `vibe` provider the Mistral logo. The plugin works without it.

## The `vibe` provider

With `vibe` as the provider, Vibe's agent is a normal model backend. OpenCode discovers the models from the running `vibe-acp` at startup. It discovers them again when the cache is older than six hours. So the picker shows the models that the installed runtime offers. Each model gets one reasoning-effort variant for every thinking level it advertises.

Each turn runs at the variant you pick. If you pick none, it runs at the model's strongest advertised level. You set the approval policy the same way, through the model's `mode` option.

The provider does several things that the tool does not.

### One session per OpenCode session

Each OpenCode session gets its own `vibe-acp` session, and that session lives across turns. This lets Vibe's agent keep the context of the conversation instead of reading it again every time. After a plugin reload, a cached model finds the new runtime through a generation id per activation. It never reaches a runtime that was shut down.

### Vibe's permission requests go through OpenCode

When Vibe wants to run something that it gates, the provider maps the request to OpenCode's own permission actions (`shell`, `edit`, `read`, `external_directory`, …). It checks them against OpenCode's policy, which can show OpenCode's normal approval prompt.

The provider only ever sends a one-time grant back to Vibe. It never sends the permanent, session-scoped or path-scoped option, so a relayed "always" cannot rewrite `~/.vibe/config.toml`. The provider refuses a request that it cannot map. It never allows one silently.

Vibe 3.2.8 and newer can ask for a one-time grant outside the workspace. The provider then also checks the folder of the real target against `external_directory`, even if the path that Vibe announced looks like it is inside the project. If the request does not name a readable target, the provider refuses it.

### Signed in through Vibe, connected once

The provider comes with a `vibe` integration. Its only sign-in method is "Vibe login (vibe --setup)". OpenCode stores no key, and the child uses Vibe's own credential store. The first activation connects this login for you. The provider is then active, and clients show it as connected, with its models.

If you remove that connection, the provider stays off until you connect the Vibe login again. The plugin does not create the connection a second time.

### OpenCode's tools for Vibe

The provider opens each Vibe session with a local MCP server called `opencode`. That server offers the tools that OpenCode has registered:

- your MCP servers (Zotero, …)
- OpenChamber's tools (`openchamber_render`, `openchamber_knowledge`, …)
- other plugins' tools

It does not offer this plugin's own `vibe` and `vibe_budget`, OpenCode's file and shell built-ins (`read`, `write`, `edit`, `patch`, `glob`, `grep`, `shell`) or `subagent`. Vibe has its own file and shell tools.

Vibe finds these tools with its tool search and calls them as `mcp_opencode.<tool>`. The chat shows each call under the tool's own name.

OpenCode's permission system checks every call once. It uses the tool's own permission name, or its id if it has none, and the tool id as the resource. The check happens when Vibe asks for permission. If Vibe does not ask, the check happens before the call runs. The call then runs in OpenCode with the session, the assistant message and Vibe's call id. OpenChamber uses these to attach pages and cards to the right part of the chat.

The server listens on 127.0.0.1 only. Each session's route needs its own random token, in the path and in the bearer header. The host's `execute.before` and `execute.after` hooks do not run for these calls.

### Vibe's subagents as child sessions

When Vibe starts a subagent (`agents.spawn`), the provider creates an OpenCode child session for it and gives it the task. The child sits under the session that spawned it, with the title `<agent>: <task>`. That is how OpenChamber lists it with that session's subagents.

The child never sends anything to Vibe. Its turn shows the subagent's work as it arrives: reasoning, tool calls with their results, and the report. The turn ends when the subagent ends, and it spends no tokens.

Vibe 3.2.x sends none of this over ACP, and it does not reopen a child session. So the provider reads the transcript from Vibe's own session store (`$VIBE_HOME/logs/session/unified/<child>`). That format is private. The reader accepts only `mistral.vibe.unified-session-store/v1`, and every chunk must match its checksum. In any other case the child ends with a note and does not guess.

When the child finishes, OpenCode passes its answer back to the parent as a new message. Vibe already has that report, so the provider records the message as delivered and does not prompt Vibe again. You cannot continue a finished child.

### A gate before the first prompt

Before a session's first turn, the provider reads the account over ACP. It refuses the account unless it is on a Vibe allowance with pay-as-you-go off. Otherwise the turn would use up the API allowance. This gate always runs, because nobody can answer a question in the middle of a turn. The `vibe` tool's gate accepts `VIBE_ALLOWANCE_GATE=0` for scripts.

### No turn deadline

A provider turn is a whole run of Vibe's agent, such as a build or a test suite. It runs until Vibe answers, you press stop, or the child dies. No client-side timeout cuts it off while Vibe still works.

A plugin reload does not end a running turn. Reloading replaces the activation, and the new one takes new requests; the turn the old activation was carrying keeps its child and its route to OpenCode's tools, and the next request of that session waits for it to finish. Editing this plugin while a Vibe session works therefore no longer looks like the model stopping. Only a stop you press, or the child dying, ends such a turn. A reload that lands while the request is still being prepared — reading the session's directory, the stored mapping — is the same: that turn was admitted first, so it finishes setting up and runs.

An approval prompt that was open at the reload goes away with the activation that showed it. The host refuses the pending request through its deny-all fallback, which the provider answers as cancelled rather than reading it as your rejection: the run continues without that tool, and its next call asks normally. A refusal that carries a reason — a rule, or your rejection with feedback — is untouched and ends the turn as it always did.

A reload is not a shutdown. A disposed activation ends its children when no successor activation registers within fifteen seconds, and the host's exit hook ends them when OpenCode quits: a Vibe agent is never left editing the repository with nobody watching. On Windows the child also sits in a Job Object that ends with the host.

Sometimes a previous turn was cut off, and Vibe still reports it as running. The provider then cancels that turn and sends the same prompt again, for up to five seconds, while Vibe stops the old turn. Vibe accepts nothing when it refuses a prompt this way, so the retry cannot send your message twice.

A turn can also outlive the child that ran it. When the Vibe desktop app is open, Vibe hosts sessions in the app's shared `vibe-app-server`, so a child that crashed or was ended mid-turn leaves its turn running there, and Vibe 3.2.2 makes the next prompt wait for it without saying so. Every time the provider reopens a session in a new child, it therefore cancels whatever turn Vibe still runs for it before sending your message. On an idle session the cancel does nothing.

### Session titles

A Vibe session gets its title from Vibe itself, so you need no second model for it. When the first message arrives, the session takes a short provisional title cut from that message. When the first turn ends, Vibe sends the title it generated, and the session is renamed to it. Vibe does not title every session. If it sends no title, the provisional one stays. A title you set yourself in the meantime stays too: the plugin renames only a session whose title is still the one it set. The title Vibe generates counts against the Vibe allowance, like everything else Vibe does.

If you set `agents.title.model` to a model that is not Vibe, that model titles the session instead, and the plugin leaves the title alone. A request for a *different* title (OpenCode's regenerate) is refused. It would need a second Vibe session.

### Steering

A message you send while Vibe works is delivered before the agent's next model call, not after the run. Because one Vibe turn is the whole run, the provider ends that turn as soon as your message arrives: it cancels the prompt softly, keeps the session and everything already reported, and lets the next step start at once with your message. The cancelled step reads as a normal stop, not a failure, and says `Paused to read your message.` when Vibe had not spoken yet.

Prompts that a tool or a schedule sends are not steering, and a finished subagent's report is not either: they do not cancel the turn they arrive in. A queued message waits for the turn; moving it to steer ends the turn at that point.

### Primary turns and native compaction

The provider serves primary turns and compaction with Vibe models; no second model is needed for compaction. When a Vibe session mapping exists, a compaction request sends Vibe's existing `/compact` command on the same ACP session and streams the returned summary back to OpenCode.

When the mapping is genuinely absent — a first compaction, a reload, or an earlier invalidation — the provider instead asks Vibe for a one-turn summary of OpenCode's visible transcript in a fresh session. The transcript is treated as untrusted historical data, the turn is forced to `ask` mode, tool permission requests and OpenCode tool calls are refused, tool output is never used as the summary, and generated titles are not relayed. A malformed mapping row still refuses rather than triggering this fallback. The fallback sends the whole visible transcript, so it can fail near the context limit; failure leaves OpenCode's original history intact.

OpenCode accepts a summary only if it contains at least one heading of its own template. Both paths therefore pass OpenCode's template on to Vibe. If Vibe still writes its own layout, the plugin keeps the text whole and puts it under `## Important Context`. Vibe before 3.2.2 does not return its summary, so `/compact` is refused there with a message that names the update command.

Compaction never advances the delivered-message markers. After an attempt, the plugin drops the old session mapping so the next primary turn reseeds from OpenCode's checkpoint, or from the original history when compaction failed. Title and generate utility requests remain refused.

### Limits to know

**A runtime replaced under a cached model list is noticed at the next discovery.** Discovery runs when the cache is missing or older than six hours, and a missing `vibe-acp` is checked on every start. A runtime downgraded below 3.2.0 while a fresh cache is served is therefore replaced by the placeholder at the next discovery, not at once.

**Picking a model or a thinking level writes to `~/.vibe/config.toml`.** In Vibe 3.2.x, ACP's `model` and `thinking` options do not apply to a single session. Vibe writes them to its shared config. It stays there for other Vibe clients, such as the CLI or another editor.

The provider writes the value that the turn needs, and it cannot avoid touching the file. If you depend on your Vibe config, expect the provider to have set the active model and thinking level in it.

Model discovery switches through every model the same way to read its thinking levels. When it is done, it restores the model and level it found. Discovery alone leaves your Vibe default as it was.

**How the plugin ends a child's process tree depends on the system.**

- **macOS and Linux:** each child runs in its own process group. A kill reaches the whole tree, not only the `vibe-acp` root. At startup, the tool's on-disk pid registry also reaps children that a crashed server left behind. Provider children are not in that registry.
- **Windows:** right after the start, the plugin puts each child in its own Job Object with kill-on-close. Every process the child starts joins the job. A stop ends the whole job and waits until the job is empty. If the OpenCode server dies, Windows ends the tree too, so the orphan sweep does not run on Windows. The Job Object needs Bun's FFI, which OpenCode's runtime has. Without it, a stop uses `taskkill /T /F`, which misses a process whose parent already exited.

A process group gives no guarantee about the tree, as a Job Object does. The plugin cannot prove that a finished turn left nothing running next to `vibe-acp`. So a stopped turn always ends the whole tree instead of keeping the child. For hard boundaries, use isolation at the OS level, such as a container or a throwaway checkout.

## The `vibe` tool

```jsonc
{
  "prompt": "In packages/api, find why the health check times out and fix it. Run the test suite when done.",
  "cwd": "packages/api",
  "mode": "smart-approve",
  "permission": "ask",
  "timeoutSeconds": 900
}
```

| Field | Required | Default | Meaning |
|---|---|---|---|
| `prompt` | yes | none | The task. Vibe cannot see the OpenCode conversation, so state the goal, the files or directories, and what counts as done. |
| `cwd` | no | session dir | Working directory for the Vibe session. A relative path resolves against the session directory. |
| `mode` | no | `smart-approve` | Vibe's approval policy: `ask`, `accept-edits`, `smart-approve` or `auto-approve`. It decides which actions create permission requests at all. |
| `permission` | no | `ask` | How the plugin answers Vibe's `request_permission` calls: `ask` (the normal OpenCode prompt), `approve` or `deny`. |
| `timeoutSeconds` | no | 900 | Time limit for the turn (5-3600). |

The tool has **no** `model` or `thinking` input on purpose. ACP has no model option for a single session, and Vibe's only session option is `mode`. A model or thinking change goes through Vibe's config, which **keeps** it in `~/.vibe/config.toml` and would overwrite your CLI defaults. Vibe runs on its config default.

While the call runs, it shows what Vibe is doing: `starting vibe-acp`, `thinking`, `replying`, `running: <tool>`, and `… (silent 12s)` when nothing has arrived for a while. The final result is the reply and a summary: tool count, files touched, applied mode, usage and duration. The final text has a limit of 60k characters. A longer text gets cut and carries a `truncated` flag.

### `vibe_budget`: the monthly allowance

A second tool with no inputs. It reads the monthly Vibe Code allowance from Mistral's billing API and returns it as text: plan, percentage used, initial budget, reset date and pay-as-you-go. For example:

```text
plan: EDU
Vibe allowance: 100.0% of 127.5
resets: 2026-12-01T00:00:00Z
pay-as-you-go: off
```

Use it to answer "how much Vibe budget is left?" or to explain a `Vibe budget exhausted` error. It only reads and costs no tokens. It runs the lookup inside Vibe's own venv, so Vibe's credential stack handles your sign-in, and the plugin never sees it. To use a specific interpreter, set `VIBE_PYTHON`. You need this, for example, for a wrapper `command` that has no venv of its own.

## Permissions: four layers

Vibe's own config (`~/.vibe/config.toml`) controls everything that `mode` and `permission` do not: its tool allowlists, the bash allow and deny lists, `outside_workdir` and the trusted folders.

1. **`mode`** (per call): Vibe's approval policy. The default is `smart-approve`. A classifier runs the calls it judges safe and holds back the risky ones. Use `accept-edits` if you want predictable behavior. Use `auto-approve` only in environments you can throw away.
2. **`permission`** (per call): how the plugin answers Vibe's `request_permission` calls. The default is `ask`. The plugin sends each request to OpenCode's normal permission UI (approve once, always, reject).

   You approve the action that Vibe named. The plugin encodes Vibe's tool title for that without loss and without wildcards. Two different actions never share a saved rule, and a saved rule never matches more than you approved.

   Two scopes apply. The grant that goes to **Vibe** is the session-scoped one, never the permanent one, which would rewrite `~/.vibe/config.toml`. OpenCode's "always" also saves the exact action pattern as a **lasting allow rule for the project**. You can review or remove it in your permission settings.

   A **rejection with feedback** is a deny rule, or a reason that you type into the prompt. It ends the Vibe turn and gives the reason back to the model as the result (`stopReason: "permission_rejected"`). A plain rejection cancels only that one request, and Vibe continues in its own way.
3. **OpenCode permission UI**: approve once, always or reject, live, while the turn runs.
4. **`~/.vibe/config.toml`**: lasting settings that you manage. They cover permissions per tool, the bash allow and deny lists, `outside_workdir` and the trusted folders.

Two limits apply here:

- **`permission: "deny"` only refuses requests. It does not make the session read-only.** The plugin offers Vibe no client-side file or terminal tools, so Vibe 3.2.x runs its own, with no sandbox. OpenCode's sandbox and diff view do not apply. Whatever Vibe's `mode` and config allow still happens. For hard boundaries, use isolation at the OS level, such as a container or a throwaway checkout.
- **The permission bridge loses detail.** Vibe's permissions do not match OpenCode's `bash` and `edit` rules. So the bridge uses a custom action (`vibe`) with a pattern over Vibe's tool title. Rules that match nothing resolve to `ask`, so the prompt still works. But you cannot pre-approve Vibe actions with your existing OpenCode permission rules.

A starting point for `~/.vibe/config.toml`:

```toml
[tools.bash]
permission = "ask"
allowlist = ["pytest", "npm test", "git status"]
denylist = ["rm -rf"]

outside_workdir = "deny"
```

Tip: point `[utility_models] smart_approve` at a small, fast model. Each classification is a separate model call.

## Lifecycle

- The tool keeps one warm `vibe-acp` per working directory and reuses it while it is idle. Each process uses 160-280 MB RSS, so the pool is small and evicts the least recently used process. Its default limit is 2. The tool closes each ACP session when its turn ends, so the warm process does not collect session history.
- Each process counts its active prompts. One call's cancel or idle timeout never kills another call on the same process.
- A prompt ends when the process exits, or when nothing arrives for a while (the silence timeout, 120s by default). It never ends by waiting out `timeoutSeconds` on a hung agent.

  The silence timer pauses while you answer a permission prompt, so a slow decision does not count as a hang. The pause applies per session, so it cannot hide a hang in another turn. The wait has a limit: after 15 minutes without an answer, the plugin cancels the request and Vibe decides what to do next.
- Each agent runs in its own process group, and teardown kills the group. When the plugin unloads, it kills every warm process.
- At startup, a sweep reaps `vibe-acp` children that a crashed OpenCode server left behind. It uses a pid registry on disk (`~/.local/share/opencode-vibe-acp/pids.<server-pid>-<run-id>.json`). Each server instance has its own file. So two servers never overwrite each other's rows, and a reused pid cannot take over a dead server's file.

  Before it kills a recorded pid, the sweep checks that the process still looks like `vibe-acp`. If the pid now belongs to an unrelated process, the sweep removes it from the registry and leaves the process alone. A `vibe-acp` that you started by hand is never in the registry, and the sweep never touches it.
- A cancel during the cold start of about 6.5s, or late in a quiet stretch, reports **cancelled**, not a timeout.

## License

MIT, see [LICENSE](LICENSE). Parts come from [opencode-vibe-agent](https://github.com/PVLPM/opencode-vibe-agent), also MIT. Its notice is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Development

```bash
npm install
npm run typecheck
npm test               # offline, against test/fake-agent.mjs — no tokens spent
npm run test:live      # real vibe-acp: a few minimal turns, spends Vibe allowance
```

The offline suite drives scripted ACP agents instead of Mistral, so it tests transport and permission failures without spending tokens. The agents can misbehave on purpose: frames that do not parse, a process that dies, a prompt that hangs, an unknown version. They send permission requests in the exact wire shape of the real agent, including the case without a `title`.

`test:live` costs a few turns and needs a directory that Vibe trusts:

```bash
VIBE_ACP_LIVE_CWD=/path/to/a/trusted/dir npm run test:live
```

It checks the three facts that the design depends on: the version handshake, a streamed short turn with usage, and a turn that really writes a file.

### Layout

```
index.ts                     Plugin entry: provider, integration, vibe + vibe_budget tools, cleanup
src/protocol.ts              ACP surface: methods, payload types, version gate, rejection type
src/acp-client.ts            JSON-RPC client over stdio: spawn, handshake, sessions, cancel, silence, frame cap
src/containment.ts           Windows: Job Object per child, taskkill /T fallback
src/pool.ts                  Warm process pool for the tool: LRU, refcount, idle teardown, pid registry, orphan sweep
src/vibe.ts                  Tool turns: streaming, progress, permission policy, result
src/budget.ts                Read the monthly Vibe allowance through Vibe's own billing stack
src/provider/sessions.ts     Provider sessions: one vibe-acp per OpenCode session, turns, persistence, fencing
src/provider/permission.ts   Map Vibe's permission requests to OpenCode actions
src/provider/catalog.ts      Model discovery
src/provider/gate.ts         Allowance gate before the first prompt
src/provider/mcp-server.ts   Loopback MCP server that offers OpenCode's tools to Vibe
src/provider/tool-bridge.ts  Which OpenCode tools are offered, and how a call runs
src/provider/subagents.ts    Read Vibe subagent transcripts from Vibe's session store
src/provider/*.ts            Conversion, prompt rendering, limits, locate, redaction, routing, config
scripts/vibe-budget.py       One-line JSON reader that runs inside Vibe's venv
test/fake-agent.mjs          Scripted ACP agent for the tool tests (incl. the no-title wire shape)
test/fake/provider-agent.mjs Scripted ACP agent for the provider tests
test/*.test.ts               Tool, client, budget, gate and orphan-sweep tests
test/provider/*.test.ts      Provider tests
test/windows-job.bun.ts      Job Object checks on Windows (run with Bun; CI does)
test/live-smoke.ts           Live checks against real vibe-acp
```
