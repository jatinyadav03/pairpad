import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyServerOptions } from "fastify";
import { authRoutes, COOKIE, readSession } from "./auth.ts";
import type { Bus } from "./bus.ts";
import type { Config } from "./config.ts";
import type { Pool } from "./db.ts";
import { docRoutes } from "./docs.ts";
import { Rooms } from "./rooms.ts";
import type { Runner } from "./runner.ts";
import { Store } from "./store.ts";
import { wsRoutes } from "./ws.ts";

export interface Deps {
  cfg: Config;
  db: Pool;
  bus: Bus;
  runner: Runner;
  /** How long an empty room stays in memory. */
  idleMs?: number;
  logger?: FastifyServerOptions["logger"];
}

export async function buildApp({ cfg, db, bus, runner, idleMs = 30_000, logger = true }: Deps) {
  const app = Fastify({ logger, trustProxy: true, bodyLimit: 1 << 20 });
  const store = new Store(db);
  const rooms = new Rooms(store, bus, app.log, { compactEvery: cfg.compactEvery, idleMs });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: 1 << 20 } });

  bus.onReconnect?.(() => {
    app.log.warn("pub/sub reconnected: resyncing open documents from the database");
    rooms.resync().catch((e) => app.log.error({ err: e }, "resync failed"));
  });

  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    req.user = await readSession(cfg, req.cookies[COOKIE]);
  });

  app.get("/api/health", async () => ({
    ok: true,
    instance: cfg.instanceId,
    rooms: rooms.openCount,
    ...rooms.stats,
    dbRows: store.appendStats.rows,
    dbCommits: store.appendStats.commits,
  }));
  // Public settings the page needs before it can do anything.
  app.get("/api/config", async () => ({ runner: runner.kind }));
  authRoutes(app, cfg, db);
  docRoutes(app, db, store, rooms, runner);
  const sockets = wsRoutes(app, cfg, store, rooms, bus);

  if (cfg.webDist) {
    // Serve the built frontend; unknown paths get index.html (client-side routing).
    await app.register(fastifyStatic, { root: cfg.webDist, wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/") || req.url.startsWith("/ws/")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  app.addHook("onClose", async () => {
    sockets.closeAll();
    await rooms.closeAll();
  });

  return { app, rooms, store };
}
