import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";

import { AcpClient, killGroup } from "./acp-client.ts";
import {
  type AcpInitializeResult,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionUpdate,
  isCompatibleAgentVersion,
  MIN_AGENT_VERSION_LABEL,
} from "./protocol.ts";

/**
 * Vibe approval policies. These are Vibe's own concept (its agent decides which
 * actions run without asking the client); the plugin only passes them through
 * and never interprets them.
 */
export const VIBE_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type VibeMode = (typeof VIBE_MODES)[number];

export const VIBE_PERMISSIONS = ["deny", "ask", "approve"] as const;
export type VibePermission = (typeof VIBE_PERMISSIONS)[number];

export const CLIENT_NAME = "opencode";
export const PLUGIN_VERSION = "0.4.1"; // x-release-please-version

const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_PROCESSES = 2;
const SWEEP_INTERVAL_MS = 60 * 1000;

interface Entry {
  client: AcpClient;
  cwd: string;
  /** Active prompts; 0 means the idle timer may reclaim the process. */
  active: number;
  idleTimer?: NodeJS.Timeout;
  lastUsedAt: number;
  init: AcpInitializeResult;
}

/** Per-session routing for a shared (warm) agent process. */
interface SessionHandlers {
  onUpdate?: (update: AcpSessionUpdate) => void;
  onPermission?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
}

/** A warm agent plus the handshake result the pool already obtained. */
export interface AcquiredAgent {
  client: AcpClient;
  init: AcpInitializeResult;
  /**
   * Drop this caller's ref. Call exactly once when the turn ends; when the
   * last ref goes and nothing else is running, the idle timer reclaims the
   * process.
   */
  release: () => void;
}

export interface PoolOptions {
  command?: string;
  args?: string[];
  maxProcesses?: number;
  idleMs?: number;
  clientName?: string;
  clientVersion?: string;
  /** Test hook: skip the on-disk pid registry and the startup sweep. */
  ephemeral?: boolean;
}

/**
 * Where the pid registry lives. One file per server INSTANCE: a server only
 * ever reads and writes its own file, so two servers (or the startup sweep
 * and a concurrent register on the same server) can never clobber each
 * other's rows through a read-modify-write race. The name carries a
 * per-startup suffix, not just the pid, because a recycled pid must not let
 * a new server adopt a previous (dead) server's file and delete its rows. A
 * registry entry is proof that a given `vibe-acp` process was spawned by
 * this plugin for a given server, which is what the startup sweep needs to
 * reap orphans without ever touching a process the user started by hand.
 */
export function registryBaseDir(): string {
  return process.env.VIBE_ACP_REGISTRY_DIR || join(homedir(), ".local", "share", "opencode-vibe-acp");
}

function registryFileFor(): string {
  return join(registryBaseDir(), `pids.${process.pid}-${randomBytes(3).toString("hex")}.json`);
}

interface RegistryRecord {
  pid: number;
  serverPid: number;
  cwd: string;
  createdAt: number;
}

function readRegistryFile(path: string): Record<string, RegistryRecord> {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    // The file is user-writable; validate every field that later reaches
    // process.kill or ps. A bad row is dropped, never trusted.
    const out: Record<string, RegistryRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Partial<RegistryRecord>;
      const pid = typeof record.pid === "number" && Number.isInteger(record.pid) ? record.pid : NaN;
      const serverPid =
        typeof record.serverPid === "number" && Number.isInteger(record.serverPid)
          ? record.serverPid
          : NaN;
      if (pid <= 1 || serverPid <= 1) continue;
      out[key] = {
        pid,
        serverPid,
        cwd: typeof record.cwd === "string" ? record.cwd : "",
        createdAt: Number.isFinite(record.createdAt) ? (record.createdAt as number) : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeRegistryFile(path: string, records: Record<string, RegistryRecord>): void {
  if (Object.keys(records).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(records, null, 2));
  try {
    // Rename directly over the existing file: atomic on POSIX, and no window
    // in which a concurrent reader sees the file missing. (Deleting first
    // would turn an atomic replace into a delete+create.)
    renameSync(tmp, path);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function readRegistry(path: string): Record<string, RegistryRecord> {
  return readRegistryFile(path);
}

function writeRegistry(path: string, records: Record<string, RegistryRecord>): void {
  writeRegistryFile(path, records);
}

/** Every registry file in the directory, this server's and other servers'. */
function registryFiles(): string[] {
  try {
    const dir = registryBaseDir();
    return readdirSync(dir)
      // The optional per-startup suffix also matches the pre-suffix format,
      // so files written by an older plugin version are still swept.
      .filter((name) => /^pids\.\d+(-[0-9a-f]{6})?\.json$/.test(name))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when the process at `pid` still looks like a `vibe-acp` we spawned.
 * A pid can be recycled by the OS for an unrelated process after the agent
 * dies; verifying the command line before killing is what makes reaping a
 * crashed server's orphans safe. Unknown/undecodable answers are "no".
 *
 * Runs in a worker-friendly spawn so a sweep row never blocks the server's
 * event loop; `ps` is POSIX-only, on Windows the check simply fails safe.
 */
function isVibeProcess(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean) => {
      if (!done) {
        done = true;
        resolve(value);
      }
    };
    const child = spawn("ps", ["-o", "command=", "-p", String(pid)], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => {
      child.kill("SIGKILL");
      finish(false);
    });
    // A wedged `ps` must not strand the startup sweep: kill it and fail safe.
    const watchdog = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, 5_000);
    watchdog.unref?.();
    // 'close' passes (code, signal) — the command line comes from stdout.
    child.on("close", (code) => {
      clearTimeout(watchdog);
      finish(code === 0 && /vibe[\s-]acp|vibe_acp|acp\.entrypoint|mistral_vibe/i.test(out));
    });
  });
}

/**
 * A pool of warm `vibe-acp` processes, one per working directory.
 *
 * A process is 160-280 MB, so the pool is small and LRU: the least recently
 * used one goes when a new cwd needs a process. While any prompt is running
 * (refcount > 0) the idle timer is paused, so one call's cancel or its idle
 * expiry can never kill a sibling call on the same process.
 */
export class VibeAgentPool {
  private readonly entries = new Map<string, Entry>();
  /**
   * Per-ACP-session routing. One process serves many concurrent sessions, so
   * the client-level `onSessionUpdate` / `onPermissionRequest` callbacks must
   * fan out to the handler that owns the session id in flight.
   */
  private readonly sessionHandlers = new Map<string, SessionHandlers>();
  /**
   * In-flight creations per cwd, so concurrent acquires share one spawn. The
   * creation resolves to the entry so each caller can take its own ref.
   */
  private readonly creating = new Map<
    string,
    Promise<{ client: AcpClient; init: AcpInitializeResult; entry: Entry }>
  >();
  private sweepTimer?: NodeJS.Timeout;
  /**
   * Set by `disposeAll` before it tears anything down. `acquire` checks it
   * first: a turn that starts while the plugin is unloading would spawn a
   * process nobody reaps (the sweep timer is already cleared and the pool is
   * being dropped), and its registry row would outlive the crash: the next
   * startup's orphan sweep sees the server pid still alive and keeps the row
   * forever, so the 160-280 MB process becomes a permanent orphan.
   */
  private closed = false;
  private readonly options: PoolOptions;
  /**
   * This server instance's registry file (per-instance name; empty for
   * ephemeral pools). A recycled pid must not let a new server adopt a dead
   * server's file, hence the random suffix.
   */
  private readonly registryFile: string;

  constructor(options: PoolOptions) {
    this.options = options;
    this.registryFile = options.ephemeral ? "" : registryFileFor();
    // Not on Windows: there is no `ps` to prove a recorded pid is still `vibe-acp`,
    // and a child held in a Job Object dies with the server that held the handle.
    if (!options.ephemeral && process.platform !== "win32") {
      // Async and after the first tick: the sweep shells out to `ps` per stale
      // row, and a server startup must not stall on it. Best-effort
      // bookkeeping must never crash the server either.
      setTimeout(() => void this.sweepOrphansAtStartup().catch(() => undefined), 0);
    }
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private get maxProcesses(): number {
    return this.options.maxProcesses ?? DEFAULT_MAX_PROCESSES;
  }

  private get idleMs(): number {
    return this.options.idleMs ?? DEFAULT_IDLE_MS;
  }

  /**
   * Get a warm, initialized agent for `cwd`, creating one if needed. Returns
   * the client plus the handshake result the pool already obtained (so callers
   * do not re-run `initialize`).
   *
   * The caller is given a ref for the duration of its turn: the returned
   * `release` must be called exactly once, when the turn ends (success,
   * failure, or cancel). While a ref is held the idle timer and LRU eviction
   * can never take the process, so one call's end can never kill a sibling
   * call on the same process.
   *
   * Concurrent acquires for the same cold cwd share one in-flight creation
   * instead of each spawning a process.
   */
  async acquire(cwd: string): Promise<AcquiredAgent> {
    if (this.closed) {
      // The plugin is unloading (or already unloaded): starting another agent
      // would spawn a process the teardown has no way to see and reap.
      throw new Error("vibe: the pool is shutting down; retry the call in a fresh session");
    }
    this.sweep();
    const key = resolvePath(cwd);
    const existing = this.entries.get(key);
    if (existing && !existing.client.isExited) {
      existing.lastUsedAt = Date.now();
      this.hold(existing);
      return { client: existing.client, init: existing.init, release: () => this.release(key, existing) };
    }
    if (existing) this.remove(key);

    const inFlight = this.creating.get(key);
    if (inFlight) {
      const acquired = await inFlight;
      this.hold(acquired.entry);
      return { client: acquired.client, init: acquired.init, release: () => this.release(key, acquired.entry) };
    }

    const creation = (async (): Promise<{ client: AcpClient; init: AcpInitializeResult; entry: Entry }> => {
      let client: AcpClient | undefined;
      try {
        // The LRU cap is soft: concurrent cold starts each see only settled
        // entries at the top of their own creation, so count the in-flight
        // creations too (this one is not in the map yet — it is set right
        // after the IIFE is created, in the same tick). Without this, N
        // concurrent cold acquires at the cap would each skip the eviction
        // and overshoot by N-1 processes (160-280 MB each).
        if (this.entries.size + this.creating.size >= this.maxProcesses) this.evictLru();

        client = this.spawn(key);
        let init: AcpInitializeResult;
        try {
          init = await client.initialize({
            name: this.options.clientName ?? CLIENT_NAME,
            title: "OpenCode",
            version: this.options.clientVersion ?? PLUGIN_VERSION,
          });
        } catch (error) {
          // A spawn failure (ENOENT) or a handshake timeout must not leave a
          // half-created process behind; the outer catch handles it.
          throw error;
        }

        // The protocol is young and client-side behavior changes fast (tool
        // delegation went inert in 3.1.5). An older runtime is a
        // silent-behavior-change risk, so refuse it loudly instead of guessing; a
        // newer one is accepted, because the handshake still has to agree on the
        // protocol version.
        const version = init.agentInfo?.version;
        if (!isCompatibleAgentVersion(version)) {
          throw new Error(
            `vibe-acp version ${version ?? "unknown"} is not supported by this plugin ` +
              `(needs ${MIN_AGENT_VERSION_LABEL} or newer). Upgrade Vibe with \`uv tool upgrade mistral-vibe\`.`,
          );
        }

        const entry: Entry = {
          client,
          cwd: key,
          active: 0,
          lastUsedAt: Date.now(),
          init,
        };
        this.register(client.pid, key);
        this.entries.set(key, entry);
        this.creating.delete(key);
        if (this.closed) {
          // The plugin was unloaded between the spawn and this line: disposeAll
          // captured its key list before this entry existed, so it will never
          // see it. Tear the entry down here, or the process (and its registry
          // row) outlives the unload as an unowned orphan. Dispose BEFORE
          // unregister so a crash mid-teardown leaves the row (and thus a
          // reapable record) rather than an unowned live process.
          this.entries.delete(key);
          await client.dispose().catch(() => undefined);
          this.unregister(client.pid);
          throw new Error("vibe: the pool is shutting down; retry the call in a fresh session");
        }
        return { client, init, entry };
      } catch (error) {
        // EVERY failure path (eviction, spawn ENOENT, handshake timeout,
        // version gate, or anything unexpected): drop the in-flight creation
        // and kill the half-created process, so a later acquire starts fresh
        // instead of awaiting a promise that is already dead — which would
        // otherwise wedge this cwd for the server's lifetime and leak the
        // process.
        this.creating.delete(key);
        if (client) await client.dispose().catch(() => undefined);
        throw error;
      }
    })();

    this.creating.set(key, creation);
    const created = await creation;
    this.hold(created.entry);
    return {
      client: created.client,
      init: created.init,
      release: () => this.release(key, created.entry),
    };
  }

  private spawn(cwd: string): AcpClient {
    return new AcpClient({
      command: this.options.command,
      args: this.options.args,
      cwd,
      detached: true,
      onSessionUpdate: (sessionId, update) => {
        this.sessionHandlers.get(sessionId)?.onUpdate?.(update);
      },
      onPermissionRequest: (request) => {
        const handler = request.sessionId
          ? this.sessionHandlers.get(request.sessionId)?.onPermission
          : undefined;
        if (!handler) return { outcome: "cancelled" };
        return handler(request);
      },
      onExit: () => {
        // The process is gone; drop its registry row so a later sweep does not
        // try to kill a recycled pid.
        for (const entry of this.entries.values()) {
          if (entry.client.pid && entry.client.isExited) this.unregister(entry.client.pid);
        }
      },
    });
  }

  /** Attach per-session handlers to a session on a shared process. */
  registerSession(sessionId: string, handlers: SessionHandlers): void {
    this.sessionHandlers.set(sessionId, handlers);
  }

  /** Detach per-session handlers; called when the turn ends. */
  unregisterSession(sessionId: string): void {
    this.sessionHandlers.delete(sessionId);
  }

  /** Take one ref for an in-flight turn on this entry. */
  private hold(entry: Entry): void {
    entry.active += 1;
    entry.lastUsedAt = Date.now();
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  /**
   * Drop one ref. When the last ref goes and the process is otherwise idle,
   * the idle timer starts; when it fires, the process is torn down.
   */
  private release(key: string, entry: Entry): void {
    if (this.entries.get(key) !== entry) return; // entry already torn down
    entry.active = Math.max(0, entry.active - 1);
    entry.lastUsedAt = Date.now();
    if (entry.active === 0) this.armIdle(key, entry);
  }

  /** Tear down one warm process (and drop its entry), if present. */
  async disposeCwd(cwd: string): Promise<void> {
    const key = resolvePath(cwd);
    const entry = this.entries.get(key);
    if (!entry) return;
    await this.teardown(key, entry);
  }

  /** Tear down every warm process; called on plugin unload. */
  async disposeAll(): Promise<void> {
    if (this.closed) return;
    // Fence BEFORE the first await: anything that calls acquire after this
    // point must fail, not spawn a process the teardown cannot see.
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    const keys = [...this.entries.keys()];
    await Promise.all(keys.map((key) => this.teardown(key, this.entries.get(key)!)));
    this.sessionHandlers.clear();
    // We are unloading; our rows were dropped by each teardown's unregister,
    // so the file is (or should be) empty. No blanket delete: an acquire that
    // landed before the fence has a LIVE process and a fresh row that must
    // survive (the fence only stops NEW spawns), and deleting our file would
    // wipe it — leaving that process an unregistered orphan. A stale file is
    // inert: its rows are kept (server alive) until our crash, then swept
    // like any other.
  }

  /** Number of warm processes, for diagnostics. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Record a spawned process. The registry is best-effort bookkeeping: a
   * disk/permission failure degrades to a possible future orphan, never to a
   * broken cold start or a leaked, untracked process.
   */
  private register(pid: number | undefined, cwd: string): void {
    if (!pid || !this.registryFile) return;
    try {
      const records = readRegistry(this.registryFile);
      records[String(pid)] = { pid, serverPid: process.pid, cwd, createdAt: Date.now() };
      writeRegistry(this.registryFile, records);
    } catch {
      // See above: never throw from here.
    }
  }

  /** Drop a process's row (also called from event-loop callbacks: never throw). */
  private unregister(pid: number | undefined): void {
    if (!pid || !this.registryFile) return;
    try {
      const records = readRegistry(this.registryFile);
      if (records[String(pid)]?.serverPid === process.pid) {
        delete records[String(pid)];
        writeRegistry(this.registryFile, records);
      }
    } catch {
      // Best-effort; a stale row is reclaimed by the next startup's sweep.
    }
  }

  private armIdle(key: string, entry: Entry): void {
    if (entry.idleTimer) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      // Only reclaim if nothing started in the meantime and the process is
      // still ours. A new prompt holds a ref before it can race this.
      if (entry.active === 0) void this.teardown(key, entry).catch(() => undefined);
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  private async teardown(key: string, entry: Entry): Promise<void> {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.entries.delete(key);
    // Dispose FIRST, then unregister: the registry row is the proof a
    // crashed process can still be reaped at the next startup. If we dropped
    // the row before the process was actually dead, a process that survived
    // the kill ladder (or whose exit we raced) would be an unowned orphan
    // that no sweep can find. (Clean exits are covered by the exit handler
    // and the 60 s sweep, which also unregister.)
    await entry.client.dispose();
    this.unregister(entry.client.pid);
  }

  private evictLru(): void {
    let oldest: { key: string; entry: Entry } | undefined;
    for (const [key, entry] of this.entries) {
      if (entry.active > 0) continue; // Never evict a process mid-prompt.
      if (!oldest || entry.lastUsedAt < oldest.entry.lastUsedAt) oldest = { key, entry };
    }
    if (oldest) void this.teardown(oldest.key, oldest.entry).catch(() => undefined);
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
  }

  /**
   * Periodic: drop entries whose process has exited, so the map never holds a
   * dead client, and enforce the soft LRU cap — concurrent cold starts can
   * overshoot it by more than the top-of-creation eviction can correct (when
   * every settled entry is busy, nothing is evictable yet). This tick runs on
   * every acquire, so an overshoot is trimmed at the next call. The orphan
   * reaping itself only happens at startup, against the pid registry.
   */
  private sweep(): void {
    for (const [key, entry] of [...this.entries]) {
      if (entry.client.isExited) {
        this.remove(key);
        this.unregister(entry.client.pid);
      }
    }
    if (this.entries.size > this.maxProcesses) this.evictLru();
  }

  /**
   * Reap `vibe-acp` processes whose owning OpenCode server crashed or was
   * killed before its cleanup ran.
   *
   * Each server owns one registry file (its own pid + a per-startup suffix in
   * the name — a recycled pid must not adopt a dead server's file), and a
   * server only ever reads/writes that file, so no two servers interleave a
   * read-modify-write on shared rows. This sweep visits the OTHER servers'
   * files. A record is actionable when the owning server is dead, the agent
   * pid is still alive, and the process at that pid still looks like a
   * `vibe-acp` (guarding against a recycled pid now belonging to an unrelated
   * process). Every dead row is deleted from its file right away (with a
   * fresh read per deletion), so a row written after the sweep's initial read
   * — e.g. by a server that started milliseconds earlier — survives. A
   * `vibe-acp` the user started by hand never appears in the registry and is
   * never touched.
   */
  private async sweepOrphansAtStartup(): Promise<void> {
    for (const file of registryFiles()) {
      if (this.closed) return; // the pool is unloading; do not act on shared
      // files (or hold `ps` children) after the plugin announced it is gone —
      // the next server startup will finish the sweep.
      if (file === this.registryFile) continue; // our own file: we manage its lifetime
      const records = readRegistryFile(file);
      for (const [key, record] of Object.entries(records)) {
        if (this.closed) return; // can take a while (one `ps` per dead row)
        if (pidAlive(record.serverPid)) continue; // that server is alive; it owns the row
        // The owning server is gone: the row is garbage, and the agent may
        // have outlived the crash. Only kill it when we can still prove it is
        // one of ours.
        if (pidAlive(record.pid) && (await isVibeProcess(record.pid))) {
          killGroup(record.pid, "SIGKILL");
        }
        deleteRow(file, key);
      }
    }
  }
}

/** Remove one row from one registry file, re-reading first (no whole-file clobber). */
function deleteRow(path: string, key: string): void {
  const records = readRegistryFile(path);
  if (!(key in records)) return;
  delete records[key];
  writeRegistryFile(path, records); // deletes the file when it becomes empty
}
