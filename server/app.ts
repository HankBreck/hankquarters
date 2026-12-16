import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import index from "../ui/index.html";
import { openDb } from "./db.ts";
import { type GitHub, ghCli } from "./github.ts";
import { handleMcp } from "./mcp.ts";
import { buildRegistry } from "./ops/index.ts";
import { fireReminders } from "./ops/todos.ts";
import { OpError, type OpContext, type Registry } from "./ops/registry.ts";

export type AppOptions = {
  port: number;
  dataDir: string;
  release: string;
  dev?: boolean;
  migrationsDir?: string;
  github?: GitHub;
  /** Refresh the PR list from GitHub in the background. */
  pollGitHub?: boolean;
};

export type App = {
  server: Server<undefined>;
  db: Database;
  registry: Registry;
  url: string;
  stop: () => Promise<void>;
};

const STATUS: Record<OpError["code"], number> = {
  unknown_op: 404,
  not_found: 404,
  invalid_input: 400,
  conflict: 409,
};

export function startApp(opts: AppOptions): App {
  const db = openDb(opts.dataDir, opts.migrationsDir);
  const registry = buildRegistry();
  const startedAt = new Date().toISOString();

  let server: Server<undefined>;
  const ctx: OpContext = {
    db,
    emit: (topic, data) => {
      server.publish("events", JSON.stringify({ topic, data: data ?? null, ts: Date.now() }));
    },
    github: opts.github ?? ghCli(),
  };

  server = Bun.serve({
    port: opts.port,
    hostname: "127.0.0.1",
    development: opts.dev ? { hmr: true, console: true } : false,
    routes: {
      "/": index,
      "/api/health": () => Response.json({ ok: true, release: opts.release, startedAt }),
      "/api/ops": () => Response.json(registry.list()),
      "/api/ops/:name": {
        POST: async (req) => {
          const blocked = guard(req, server.port!, true);
          if (blocked) return blocked;
          let input: unknown;
          try {
            input = await req.json();
          } catch {
            return Response.json({ error: { code: "invalid_input", message: "body must be JSON" } }, { status: 400 });
          }
          try {
            return Response.json({ result: await registry.call(ctx, req.params.name, input) });
          } catch (err) {
            if (!(err instanceof OpError)) throw err;
            return Response.json({ error: { code: err.code, message: err.message } }, { status: STATUS[err.code] });
          }
        },
      },
      "/mcp": {
        POST: (req) => guard(req, server.port!, true) ?? handleMcp(req, registry, ctx, opts.release),
        GET: () => new Response(null, { status: 405, headers: { Allow: "POST" } }),
        DELETE: () => new Response(null, { status: 405, headers: { Allow: "POST" } }),
      },
    },
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/api/events") {
        const blocked = guard(req, server.port!, false);
        if (blocked) return blocked;
        if (srv.upgrade(req)) return;
        return new Response("expected a WebSocket upgrade", { status: 426 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open: (ws) => {
        ws.subscribe("events");
      },
      close: (ws) => {
        ws.unsubscribe("events");
      },
      message: () => {},
    },
    error(err) {
      console.error(err);
      return Response.json({ error: { code: "internal", message: String(err) } }, { status: 500 });
    },
  });

  // A failed background sync is kept for review.list to show; it must not take the daemon down.
  const pollSync = () => registry.call(ctx, "review.sync", {}).catch(() => undefined);
  const timers = opts.pollGitHub ? [setTimeout(pollSync, 3_000), setInterval(pollSync, 5 * 60_000)] : [];
  const sweepReminders = () => {
    try {
      fireReminders(ctx);
    } catch (err) {
      console.error("reminders:", err);
    }
  };
  sweepReminders();
  timers.push(setInterval(sweepReminders, 5_000));

  return {
    server,
    db,
    registry,
    url: `http://127.0.0.1:${server.port}`,
    stop: async () => {
      for (const t of timers) clearTimeout(t);
      // Let in-flight requests finish; open WebSockets would otherwise hold the stop forever.
      await Promise.race([server.stop(false), Bun.sleep(2000)]);
      await server.stop(true);
      db.close();
    },
  };
}

/**
 * Any web page Hank visits can send requests to localhost. Requiring a JSON content type forces a
 * CORS preflight this server never approves, the Origin check stops cross-site WebSockets, and the
 * Host check stops DNS rebinding.
 */
function guard(req: Request, port: number, requireJson: boolean): Response | undefined {
  const host = req.headers.get("host") ?? "";
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!allowedHosts.includes(host)) return new Response("forbidden host", { status: 403 });
  const origin = req.headers.get("origin");
  if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) {
    return new Response("forbidden origin", { status: 403 });
  }
  if (requireJson && !req.headers.get("content-type")?.startsWith("application/json")) {
    return new Response("content-type must be application/json", { status: 415 });
  }
  return undefined;
}
