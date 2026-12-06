// A minimal MCP server over streamable HTTP, on loopback, that hands OpenCode's
// own tools to Vibe (the tool bridge, see `tool-bridge.ts`).
//
// Vibe 3.2.x takes client-supplied MCP servers in `session/new` and `session/load`
// (`HttpMcpServer`: name, url, headers) and talks to them with plain JSON-RPC POSTs.
// A JSON response per request is enough: the server never streams, never pushes,
// and keeps no MCP session, so GET (the optional server-to-client stream) answers
// 405 and DELETE has nothing to end.
//
// Each OpenCode session gets its own route: an unguessable token that is both the
// path and the bearer header. A request without both reaches nothing, so another
// local process cannot call tools in someone else's session by guessing a port.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** One tool as MCP lists it. */
export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/** What a tool call returns to Vibe. */
export interface McpResult {
  readonly text: string;
  readonly isError: boolean;
}

/** One session's tools: what Vibe may list and call through its route. */
export interface McpHandler {
  list(): Promise<ReadonlyArray<McpTool>>;
  /** `signal` aborts when Vibe drops the request (its call was cancelled). */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpResult>;
}

/** What `session/new` and `session/load` carry for one route (ACP `HttpMcpServer`). */
export interface McpServerSpec {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

/** The name Vibe gives the server; its tools are announced as `mcp_<name>.<tool>`. */
export const SERVER_NAME = "opencode";
/** The prefix of a bridged tool's name in Vibe's `_meta.tool_name`. */
export const TOOL_PREFIX = `mcp_${SERVER_NAME}.`;

/** The protocol versions this server speaks; the newest is offered when the client's is unknown. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** A request body larger than this is refused: tool arguments are small. */
const MAX_BODY = 4 * 1024 * 1024;

export class McpServer {
  private readonly routes = new Map<string, McpHandler>();
  private server?: Server;
  private listening?: Promise<number>;
  private closed = false;

  /**
   * Opens a route for one handler and returns what Vibe must be given to reach it.
   * The server starts on the first route.
   */
  async open(handler: McpHandler): Promise<{ token: string; spec: McpServerSpec }> {
    if (this.closed) throw new Error("vibe: the tool bridge is shut down");
    const port = await this.start();
    const token = randomBytes(32).toString("base64url");
    this.routes.set(token, handler);
    return {
      token,
      spec: {
        type: "http",
        name: SERVER_NAME,
        url: `http://127.0.0.1:${port}/mcp/${token}`,
        headers: [{ name: "authorization", value: `Bearer ${token}` }],
      },
    };
  }

  /** Closes one route; a request already running finishes, a new one finds nothing. */
  close(token: string): void {
    this.routes.delete(token);
  }

  /** Stops the server and every route. */
  async dispose(): Promise<void> {
    this.closed = true;
    this.routes.clear();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private start(): Promise<number> {
    this.listening ??= new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handle(req, res);
      });
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("vibe: the tool bridge has no port"));
          return;
        }
        // The server must never be what keeps the host alive.
        server.unref();
        this.server = server;
        resolve(address.port);
      });
    });
    return this.listening;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const handler = this.route(req);
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end();
        return;
      }
      const body = await readBody(req);
      if (body === undefined) {
        res.writeHead(413).end();
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch {
        reply(res, null, undefined, { code: -32700, message: "Parse error" });
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        reply(res, null, undefined, { code: -32600, message: "Invalid Request" });
        return;
      }
      const request = message as { id?: unknown; method?: unknown; params?: unknown };
      const id = request.id;
      if (id === undefined || id === null) {
        // A notification or a response: nothing to answer.
        res.writeHead(202).end();
        return;
      }
      if (typeof id !== "string" && typeof id !== "number") {
        reply(res, null, undefined, { code: -32600, message: "Invalid Request" });
        return;
      }
      const params = (request.params && typeof request.params === "object" ? request.params : {}) as Record<string, unknown>;
      switch (request.method) {
        case "initialize": {
          const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
          reply(res, id, {
            protocolVersion: asked !== undefined && VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "opencode-vibe-bridge", version: "0.4.1" }, // x-release-please-version
          });
          return;
        }
        case "ping":
          reply(res, id, {});
          return;
        case "tools/list": {
          const tools = await handler.list();
          reply(res, id, { tools });
          return;
        }
        case "tools/call": {
          const name = params.name;
          const args = params.arguments ?? {};
          if (typeof name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) {
            reply(res, id, undefined, { code: -32602, message: "Invalid params" });
            return;
          }
          const abort = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) abort.abort();
          };
          res.on("close", onClose);
          try {
            const result = await handler.call(name, args as Record<string, unknown>, abort.signal);
            reply(res, id, { content: [{ type: "text", text: result.text }], isError: result.isError });
          } finally {
            res.off("close", onClose);
          }
          return;
        }
        default:
          reply(res, id, undefined, { code: -32601, message: "Method not found" });
      }
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      res.writeHead(500).end(String((error as Error)?.message ?? error).slice(0, 200));
    }
  }

  /** The handler a request reaches: its path token and its bearer must both match. */
  private route(req: IncomingMessage): McpHandler | undefined {
    const match = /^\/mcp\/([A-Za-z0-9_-]{43})$/.exec((req.url ?? "").split("?")[0] ?? "");
    const token = match?.[1];
    if (token === undefined) return undefined;
    const handler = this.routes.get(token);
    if (!handler) return undefined;
    const header = req.headers.authorization;
    if (typeof header !== "string" || !same(header, `Bearer ${token}`)) return undefined;
    return handler;
  }
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) over = true;
      if (!over) chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function reply(
  res: ServerResponse,
  id: string | number | null,
  result: unknown,
  error?: { code: number; message: string },
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result });
  res.writeHead(200, { "content-type": "application/json" }).end(body);
}
