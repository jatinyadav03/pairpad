import { Doc, type Op } from "@pairpad/crdt";
import type { Cursor, DocMeta, ServerMessage, UserInfo } from "@pairpad/protocol";
import type { FastifyBaseLogger } from "fastify";
import type { Bus } from "./bus.ts";
import type { Store } from "./store.ts";

/** One browser tab connected to this server. */
export interface Conn {
  id: string;
  user: UserInfo;
  clientId: number;
  cursor: Cursor | null;
  send(msg: ServerMessage): void;
}

/** A document that has at least one connection on THIS server. */
export class Room {
  /** This server's replica. Client id 0 is reserved for it; it never edits. */
  readonly doc = new Doc(0);
  readonly conns = new Set<Conn>();
  unsubscribe: () => Promise<void> = async () => {};
  sinceCompact = 0;
  idleTimer: NodeJS.Timeout | undefined;
  constructor(readonly id: string, public meta: DocMeta, readonly ownerId: number) {}
}

export class NotFoundError extends Error {}

export interface RoomOptions {
  compactEvery: number;
  /** How long an empty room stays loaded (reconnects are common). */
  idleMs: number;
}

export class Rooms {
  private rooms = new Map<string, Promise<Room>>();
  readonly stats = { updates: 0, opsApplied: 0, compactions: 0, resyncs: 0 };

  constructor(
    private store: Store,
    private bus: Bus,
    private log: FastifyBaseLogger,
    private opts: RoomOptions,
  ) {}

  get openCount() {
    return this.rooms.size;
  }

  async open(docId: string): Promise<Room> {
    let p = this.rooms.get(docId);
    if (!p) {
      p = this.load(docId);
      this.rooms.set(docId, p);
      p.catch(() => {
        if (this.rooms.get(docId) === p) this.rooms.delete(docId);
      });
    }
    const room = await p;
    clearTimeout(room.idleTimer);
    room.idleTimer = undefined;
    return room;
  }

  /**
   * Loading without losing edits made concurrently on other servers:
   *   1. subscribe to the document's channel and BUFFER what arrives;
   *   2. read the state from the database;
   *   3. apply the buffer.
   * An edit committed before step 2 is in the database; one committed after
   * it is published after it, so it arrives on the channel (subscribed in
   * step 1). Overlap is harmless because applying an op twice is a no-op.
   */
  private async load(docId: string): Promise<Room> {
    const meta = await this.store.meta(docId);
    if (!meta) throw new NotFoundError(docId);
    const { ownerId, ...docMeta } = meta;
    const room = new Room(docId, docMeta, ownerId);
    const buffered: ServerMessage[] = [];
    let ready = false;
    room.unsubscribe = await this.bus.subscribe(docId, (msg) => {
      if (ready) this.onRemote(room, msg);
      else buffered.push(msg);
    });
    try {
      room.doc.apply(await this.store.loadOps(docId));
    } catch (e) {
      await room.unsubscribe();
      throw e;
    }
    ready = true;
    for (const m of buffered) this.onRemote(room, m);
    return room;
  }

  /** A message from another server. */
  private onRemote(room: Room, msg: ServerMessage) {
    if (msg.t === "update") room.doc.apply(msg.ops);
    if (msg.t === "meta") room.meta = msg.meta;
    this.broadcast(room, msg);
  }

  broadcast(room: Room, msg: ServerMessage, except?: Conn) {
    for (const c of room.conns) if (c !== except) c.send(msg);
  }

  /**
   * Accepts edits: durable first, then visible. The author's ack is sent by
   * the caller after this resolves, so an acknowledged edit is never lost.
   */
  async submit(room: Room, ops: Op[], from?: Conn): Promise<void> {
    await this.store.append(room.id, ops);
    room.doc.apply(ops);
    this.stats.updates++;
    this.stats.opsApplied += ops.length;
    const msg: ServerMessage = { t: "update", ops };
    this.broadcast(room, msg, from);
    this.bus.publish(room.id, msg).catch((e) => this.log.warn({ err: e }, "publish failed"));
    if (++room.sinceCompact >= this.opts.compactEvery) {
      room.sinceCompact = 0;
      this.compact(room.id);
    }
  }

  /** Sends to local connections and to every other server. */
  async announce(room: Room, msg: ServerMessage, except?: Conn) {
    this.broadcast(room, msg, except);
    await this.bus.publish(room.id, msg).catch((e) => this.log.warn({ err: e }, "publish failed"));
  }

  /** Sends to a document's connections whether or not it's open on this server. */
  async announceDoc(docId: string, msg: ServerMessage) {
    const p = this.rooms.get(docId);
    const room = p ? await p.catch(() => null) : null;
    // Settings changed through this instance must update this instance's
    // room too, not only the others (which do it in onRemote). Missing this
    // let edits through after the owner made a link view-only.
    if (room && msg.t === "meta") room.meta = msg.meta;
    if (room) this.broadcast(room, msg);
    await this.bus.publish(docId, msg).catch((e) => this.log.warn({ err: e }, "publish failed"));
  }

  leave(room: Room, conn?: Conn) {
    if (conn) room.conns.delete(conn);
    if (room.conns.size > 0) return;
    clearTimeout(room.idleTimer);
    room.idleTimer = setTimeout(() => void this.unload(room), this.opts.idleMs);
  }

  private async unload(room: Room) {
    const p = this.rooms.get(room.id);
    if (!p || (await p) !== room || room.conns.size > 0) return;
    this.rooms.delete(room.id);
    await room.unsubscribe().catch(() => {});
    if (room.sinceCompact > 0) await this.compact(room.id);
  }

  async compact(docId: string) {
    try {
      const n = await this.store.compact(docId);
      if (n > 0) this.stats.compactions++;
    } catch (e) {
      this.log.error({ err: e, docId }, "compaction failed");
    }
  }

  /**
   * Redis pub/sub is at-most-once: messages published while our subscriber
   * connection was down are lost. After a reconnect, re-read every open
   * document from the database (the source of truth) and push anything new
   * to our connections.
   */
  async resync() {
    this.stats.resyncs++;
    for (const p of this.rooms.values()) {
      const room = await p.catch(() => null);
      if (!room) continue;
      const before = room.doc.itemCount;
      const changes = room.doc.apply(await this.store.loadOps(room.id));
      if (changes.length > 0 || room.doc.itemCount !== before) {
        this.broadcast(room, { t: "update", ops: room.doc.encodeState() });
      }
    }
  }

  /** Graceful shutdown: compact everything we have open. */
  async closeAll() {
    for (const p of [...this.rooms.values()]) {
      const room = await p.catch(() => null);
      if (!room) continue;
      clearTimeout(room.idleTimer);
      await room.unsubscribe().catch(() => {});
      if (room.sinceCompact > 0) await this.compact(room.id);
    }
    this.rooms.clear();
  }
}
