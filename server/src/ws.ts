import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { validateOps } from "@pairpad/crdt";
import { canEdit, Close, type ClientMessage, type Peer, type ServerMessage } from "@pairpad/protocol";
import { checkClientSig, clientSig } from "./auth.ts";
import type { Bus } from "./bus.ts";
import type { Config } from "./config.ts";
import { NotFoundError, type Conn, type Room, type Rooms } from "./rooms.ts";
import type { Store } from "./store.ts";

const MAX_BUFFERED = 4 << 20; // a client this far behind is dropped (it will reconnect and resync)
const HELLO_TIMEOUT_MS = 10_000;
const PING_EVERY_MS = 25_000;
const PRESENCE_REFRESH_MS = 20_000;

/** Token bucket: `rate` messages/second, bursts up to `burst`. */
class Bucket {
  private tokens: number;
  private last = Date.now();
  constructor(private rate: number, private burst: number) {
    this.tokens = burst;
  }
  take(): boolean {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}

/**
 * Rejects cross-site WebSocket hijacking: browsers send cookies on WebSocket
 * upgrades from ANY site, and the same-origin policy doesn't apply to
 * WebSockets. Checking Origin is what stops evil.example from opening a
 * socket with the victim's session.
 */
export function originAllowed(cfg: Config, req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (CLI, load tester) send none
  if (cfg.allowedOrigins.includes(origin)) return true;
  const host = req.headers.host;
  return !!host && (origin === `http://${host}` || origin === `https://${host}`);
}

export function wsRoutes(app: FastifyInstance, cfg: Config, store: Store, rooms: Rooms, bus: Bus) {
  const live = new Set<WebSocket>();

  app.get<{ Params: { id: string } }>(
    "/ws/docs/:id",
    {
      websocket: true,
      // Runs BEFORE the upgrade, so a rejected request gets a plain HTTP error.
      preValidation: async (req, reply) => {
        if (!originAllowed(cfg, req)) return reply.code(403).send({ error: "origin not allowed" });
        if (!req.user) return reply.code(401).send({ error: "not logged in" });
        if (!(await store.meta(req.params.id))) return reply.code(404).send({ error: "no such document" });
      },
    },
    (socket, req) => {
      const user = req.user!;
      const docId = req.params.id;
      live.add(socket);
      const conn: Conn = {
        id: randomBytes(6).toString("base64url"),
        user,
        clientId: 0,
        cursor: null,
        send(msg: ServerMessage) {
          if (socket.readyState !== socket.OPEN) return;
          if (socket.bufferedAmount > MAX_BUFFERED) {
            socket.close(Close.SlowConsumer, "too slow");
            return;
          }
          socket.send(JSON.stringify(msg));
        },
      };
      const peer = (): Peer => ({ conn: conn.id, user: conn.user, cursor: conn.cursor });
      const bucket = new Bucket(40, 200);
      let room: Room | null = null;
      let closed = false;

      // Messages are handled strictly one after another, so acks go out in
      // the order edits were sent.
      let chain = Promise.resolve();
      const fail = (code: number, reason: string) => {
        closed = true;
        socket.close(code, reason);
      };

      const helloTimer = setTimeout(() => fail(Close.BadMessage, "expected hello"), HELLO_TIMEOUT_MS);
      let alive = true;
      socket.on("pong", () => (alive = true));
      const pinger = setInterval(() => {
        if (!alive) return socket.terminate(); // dead TCP connection (laptop lid closed, NAT dropped it)
        alive = false;
        socket.ping();
      }, PING_EVERY_MS);
      const presenceTimer = setInterval(() => {
        if (room) bus.setPresence(docId, peer()).catch(() => {});
      }, PRESENCE_REFRESH_MS);

      const handle = async (msg: ClientMessage) => {
        if (closed) return;
        if (!room) {
          if (msg.t !== "hello") return fail(Close.BadMessage, "expected hello");
          clearTimeout(helloTimer);
          let r: Room;
          try {
            r = await rooms.open(docId);
          } catch (e) {
            if (e instanceof NotFoundError) return fail(Close.NotFound, "no such document");
            throw e;
          }
          // Keep the client id across reconnects if the client proves it was ours.
          const reuse =
            typeof msg.clientId === "number" &&
            typeof msg.sig === "string" &&
            msg.clientId > 0 &&
            checkClientSig(cfg, docId, user.id, msg.clientId, msg.sig);
          conn.clientId = reuse ? msg.clientId! : await store.allocClientId(docId);
          await store.touchMember(docId, user.id);
          const peers = (await bus.listPresence(docId)).filter((p) => p.conn !== conn.id);
          if (closed) return;
          // No `await` from here until init is sent: joining the room and
          // snapshotting its state must be one step. (With an await between
          // them, edits broadcast in the gap reached the client BEFORE its
          // snapshot; found by the "joiner while typing" test.)
          room = r;
          room.conns.add(conn);
          conn.send({
            t: "init",
            clientId: conn.clientId,
            sig: clientSig(cfg, docId, user.id, conn.clientId),
            conn: conn.id,
            state: room.doc.encodeState(),
            peers,
            meta: room.meta,
            isOwner: user.id === room.ownerId,
          });
          await bus.setPresence(docId, peer());
          await rooms.announce(room, { t: "presence", peer: peer() }, conn);
          return;
        }
        if (msg.t === "update") {
          // Checked on every message against the CURRENT settings (the owner
          // can switch the link to view-only at any moment). The client
          // resyncs on reconnect and drops the rejected edits.
          if (!canEdit(room.meta, user.id === room.ownerId)) return fail(Close.Forbidden, "view only");
          const err = validateOps(msg.ops, conn.clientId);
          if (err || !Number.isSafeInteger(msg.ref)) return fail(Close.BadMessage, err ?? "bad ref");
          await rooms.submit(room, msg.ops, conn);
          conn.send({ t: "ack", ref: msg.ref });
        } else if (msg.t === "presence") {
          conn.cursor = msg.cursor ?? null;
          await bus.setPresence(docId, peer());
          await rooms.announce(room, { t: "presence", peer: peer() }, conn);
        }
      };

      socket.on("message", (raw, isBinary) => {
        if (closed) return;
        if (!bucket.take()) return fail(Close.RateLimited, "too many messages");
        let msg: ClientMessage;
        try {
          if (isBinary) throw new Error("binary");
          msg = JSON.parse(raw.toString());
          if (typeof msg !== "object" || msg === null || typeof msg.t !== "string") throw new Error("shape");
        } catch {
          return fail(Close.BadMessage, "bad message");
        }
        chain = chain.then(() =>
          handle(msg).catch((e) => {
            req.log.error({ err: e }, "ws message failed");
            // The edit was not acknowledged; the client resends it after reconnecting.
            fail(1011, "server error");
          }),
        );
      });

      socket.on("close", () => {
        closed = true;
        live.delete(socket);
        clearTimeout(helloTimer);
        clearInterval(pinger);
        clearInterval(presenceTimer);
        chain = chain.then(async () => {
          if (!room) return;
          rooms.leave(room, conn);
          await bus.removePresence(docId, conn.id).catch(() => {});
          await rooms.announce(room, { t: "leave", conn: conn.id });
        });
      });
    },
  );

  return {
    /** Close every socket; clients reconnect (possibly to another instance). */
    closeAll() {
      for (const s of live) s.close(Close.ServerShutdown, "server restarting");
    },
  };
}
