import { Redis } from "ioredis";
import type { Peer, ServerMessage } from "@pairpad/protocol";

// Fan-out between server instances. A browser is connected to ONE instance,
// but the people it edits with may be connected to others. Every instance
// with a document open subscribes to that document's channel; an instance
// that accepts an edit publishes it there, and the others apply it and
// forward it to their own connections.
//
// Presence (who is here, where their cursor is) is also kept in a shared
// registry, so someone joining via instance B sees people on instance A.

export type Handler = (msg: ServerMessage) => void;

export interface Bus {
  /** Resolves once messages are being delivered. Returns an unsubscribe function. */
  subscribe(docId: string, handler: Handler): Promise<() => Promise<void>>;
  /** Delivers to every OTHER instance subscribed to docId. */
  publish(docId: string, msg: ServerMessage): Promise<void>;
  setPresence(docId: string, peer: Peer): Promise<void>;
  removePresence(docId: string, conn: string): Promise<void>;
  listPresence(docId: string): Promise<Peer[]>;
  /** Called after the bus lost messages (a reconnect); the app must resync. */
  onReconnect?(fn: () => void): void;
  close(): Promise<void>;
}

/** Presence entries not refreshed for this long belong to a crashed instance. */
export const PRESENCE_TTL_MS = 60_000;

// ---------------------------------------------------------------------------
// In-process hub: a single server, or several "instances" inside one test.

export class LocalHub {
  subs = new Map<string, Set<{ instance: string; handler: Handler }>>();
  presence = new Map<string, Map<string, Peer>>();
}

export class LocalBus implements Bus {
  constructor(private hub: LocalHub, private instance: string) {}

  async subscribe(docId: string, handler: Handler) {
    let set = this.hub.subs.get(docId);
    if (!set) this.hub.subs.set(docId, (set = new Set()));
    const sub = { instance: this.instance, handler };
    set.add(sub);
    return async () => {
      set.delete(sub);
    };
  }

  async publish(docId: string, msg: ServerMessage) {
    const copy = JSON.stringify(msg); // same isolation as going over the network
    for (const s of this.hub.subs.get(docId) ?? []) {
      if (s.instance !== this.instance) queueMicrotask(() => s.handler(JSON.parse(copy)));
    }
  }

  async setPresence(docId: string, peer: Peer) {
    let m = this.hub.presence.get(docId);
    if (!m) this.hub.presence.set(docId, (m = new Map()));
    m.set(peer.conn, peer);
  }
  async removePresence(docId: string, conn: string) {
    this.hub.presence.get(docId)?.delete(conn);
  }
  async listPresence(docId: string) {
    return [...(this.hub.presence.get(docId)?.values() ?? [])];
  }
  async close() {}
}

// ---------------------------------------------------------------------------
// Redis: pub/sub channel per document, presence in a hash per document.

export class RedisBus implements Bus {
  private pub: Redis;
  private sub: Redis;
  private handlers = new Map<string, Set<Handler>>();

  constructor(url: string, private instance: string) {
    this.pub = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 3 });
    // A connection in subscriber mode can't run other commands: use two.
    this.sub = new Redis(url, { lazyConnect: false });
    this.sub.on("message", (channel: string, raw: string) => {
      const docId = channel.slice(CHANNEL.length);
      let env: { from: string; msg: ServerMessage };
      try {
        env = JSON.parse(raw);
      } catch {
        return;
      }
      if (env.from === this.instance) return; // our own message
      for (const h of this.handlers.get(docId) ?? []) h(env.msg);
    });
  }

  /** Called after the subscriber connection comes back from a disconnect. */
  onReconnect(fn: () => void) {
    let first = true;
    this.sub.on("ready", () => {
      if (first) first = false;
      else fn(); // ioredis has already re-subscribed our channels by now
    });
  }

  async subscribe(docId: string, handler: Handler) {
    let set = this.handlers.get(docId);
    if (!set) {
      this.handlers.set(docId, (set = new Set()));
      // SUBSCRIBE resolves when Redis confirms. Callers rely on this: they
      // read the database only AFTER this, so any edit committed after their
      // read is guaranteed to arrive on the channel.
      await this.sub.subscribe(CHANNEL + docId);
    }
    set.add(handler);
    return async () => {
      set.delete(handler);
      if (set.size === 0 && this.handlers.get(docId) === set) {
        this.handlers.delete(docId);
        await this.sub.unsubscribe(CHANNEL + docId);
      }
    };
  }

  async publish(docId: string, msg: ServerMessage) {
    await this.pub.publish(CHANNEL + docId, JSON.stringify({ from: this.instance, msg }));
  }

  async setPresence(docId: string, peer: Peer) {
    const k = PRESENCE + docId;
    await this.pub
      .multi()
      .hset(k, peer.conn, JSON.stringify({ peer, ts: Date.now() }))
      .pexpire(k, 24 * 3600_000)
      .exec();
  }

  async removePresence(docId: string, conn: string) {
    await this.pub.hdel(PRESENCE + docId, conn);
  }

  async listPresence(docId: string) {
    const all = await this.pub.hgetall(PRESENCE + docId);
    const now = Date.now();
    const peers: Peer[] = [];
    const stale: string[] = [];
    for (const [conn, raw] of Object.entries(all)) {
      const { peer, ts } = JSON.parse(raw) as { peer: Peer; ts: number };
      if (now - ts > PRESENCE_TTL_MS) stale.push(conn);
      else peers.push(peer);
    }
    if (stale.length) await this.pub.hdel(PRESENCE + docId, ...stale);
    return peers;
  }

  async close() {
    this.sub.disconnect();
    await this.pub.quit().catch(() => {});
  }
}

const CHANNEL = "pp:doc:";
const PRESENCE = "pp:presence:";
