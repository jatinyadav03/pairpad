// The client side of the sync protocol. Used by the browser editor, the
// server's integration tests and the load tester.
//
// Edits are applied locally IMMEDIATELY (no waiting for the server: typing
// never lags), queued, and sent in small batches. Each batch stays in
// `unacked` until the server confirms it is stored. After a disconnect the
// client reconnects, merges the server's state into its own and resends
// everything unacknowledged. That is safe because applying an op twice is
// a no-op, which is why the CRDT's idempotence matters.
import { Doc, type Change, type Id, type Op } from "@pairpad/crdt";
import {
  canEdit as canEditMeta,
  FATAL_CLOSE_CODES,
  type ClientMessage,
  type Cursor,
  type DocMeta,
  type Peer,
  type RunResult,
  type ServerMessage,
} from "@pairpad/protocol";

/** The subset of the browser WebSocket API we use (so `ws` works in Node). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type Status = "connecting" | "online" | "offline" | "closed";

export interface SyncOptions {
  url: string;
  createSocket: (url: string) => SocketLike;
  /** Keystrokes typed within this window go out as one message. */
  batchMs?: number;
  onReady?(doc: Doc): void;
  /** Remote edits (or the result of a merge after reconnecting), to apply to the editor. */
  onRemoteChanges?(changes: Change[]): void;
  /** Raw remote ops as received (instrumentation: the load tester times them). */
  onRemoteOps?(ops: Op[]): void;
  /** The local document had to be replaced wholesale (rare; see init). */
  onReset?(doc: Doc): void;
  onStatus?(status: Status): void;
  onPeers?(peers: ReadonlyMap<string, Peer>): void;
  onMeta?(meta: DocMeta): void;
  onRunStart?(runId: string, by: string): void;
  onRunResult?(result: RunResult): void;
  onSavedChange?(saved: boolean): void;
  onFatal?(code: number, reason: string): void;
}

const OPEN = 1;
/** Give up on a handshake that doesn't complete (e.g. a proxy waiting on a dead backend). */
const CONNECT_TIMEOUT_MS = 10_000;
/** Stay well under the server's per-message limit (DEFAULT_LIMITS.maxOps). */
const MAX_OPS_PER_MESSAGE = 200;

/**
 * Typing "hello" makes five inserts, each right after the previous one.
 * Merge such an insert into the previous op: same author, next clock, and
 * its origin is the previous op's last character. Same meaning, one op.
 */
function tryMerge(prev: Op | undefined, op: Op): boolean {
  if (!prev || prev.t !== "i" || op.t !== "i" || !op.o) return false;
  const [client, clock] = prev.id;
  const last = clock + prev.s.length - 1;
  if (op.id[0] !== client || op.id[1] !== last + 1 || op.o[0] !== client || op.o[1] !== last) return false;
  prev.s += op.s;
  return true;
}

export class SyncClient {
  doc: Doc | null = null;
  status: Status = "connecting";
  meta: DocMeta | null = null;
  connId = "";
  isOwner = false;
  readonly peers = new Map<string, Peer>();
  /** Batches sent but not yet confirmed durable, by ref, in send order. */
  private unacked = new Map<number, Op[]>();
  private outbox: Op[] = [];
  private nextRef = 1;
  private clientId?: number;
  private sig?: string;
  private socket: SocketLike | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private stopped = false;
  private cursor: Cursor | null = null;
  private cursorTimer: ReturnType<typeof setTimeout> | undefined;
  private wasSaved = true;
  private readonly batchMs: number;

  constructor(private opts: SyncOptions) {
    this.batchMs = opts.batchMs ?? 20;
    this.connect();
  }

  /** Whether this user may edit right now (the owner can change it at any time). */
  get canEdit(): boolean {
    return !!this.meta && canEditMeta(this.meta, this.isOwner);
  }

  /** True when every local edit is stored on the server. */
  get saved(): boolean {
    return this.unacked.size === 0 && this.outbox.length === 0;
  }

  get pendingBatches(): number {
    return this.unacked.size + (this.outbox.length ? 1 : 0);
  }

  // ------------------------------------------------------------------ edits

  /** Returns the op's id (for instrumentation), or null for empty text. */
  insert(index: number, text: string): Id | null {
    const op = this.requireDoc().insert(index, text);
    if (!op) return null;
    const id = op.id; // read before enqueue: the op may be merged into the previous one
    this.enqueue(op);
    return id;
  }

  delete(index: number, length: number) {
    const op = this.requireDoc().delete(index, length);
    if (op) this.enqueue(op);
  }

  /** Cursor/selection as text indexes; sent as relative positions, throttled. */
  setCursor(sel: { anchor: number; head: number } | null) {
    const doc = this.doc;
    if (!doc) return;
    this.cursor = sel ? { anchor: doc.relPos(sel.anchor), head: doc.relPos(sel.head) } : null;
    if (this.cursorTimer) return;
    this.cursorTimer = setTimeout(() => {
      this.cursorTimer = undefined;
      this.send({ t: "presence", cursor: this.cursor });
    }, 40);
  }

  /** Resolves when everything typed so far is durable on the server. */
  whenSaved(timeoutMs = 10_000): Promise<void> {
    this.flush();
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (this.saved) return resolve();
        if (Date.now() - start > timeoutMs) return reject(new Error("timed out waiting for acks"));
        setTimeout(check, 5);
      };
      check();
    });
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.flushTimer);
    clearTimeout(this.cursorTimer);
    this.socket?.close(1000, "bye");
    this.setStatus("closed");
  }

  /** Testing hook: drop the connection as if the network failed. */
  dropConnection() {
    this.socket?.close(4000, "simulated network failure");
  }

  // ------------------------------------------------------------------ internals

  private requireDoc(): Doc {
    if (!this.doc) throw new Error("document not loaded yet");
    return this.doc;
  }

  private enqueue(op: Op) {
    if (!tryMerge(this.outbox[this.outbox.length - 1], op)) this.outbox.push(op);
    this.savedChanged();
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.batchMs);
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.status !== "online" || this.outbox.length === 0) return; // sent after reconnecting
    const ops = this.outbox;
    this.outbox = [];
    // Edits made while offline can pile up: split them so no message
    // exceeds the server's limit (an oversized message is rejected, and
    // resending it after reconnecting would be rejected again, forever).
    for (let i = 0; i < ops.length; i += MAX_OPS_PER_MESSAGE) {
      const ref = this.nextRef++;
      const chunk = ops.slice(i, i + MAX_OPS_PER_MESSAGE);
      this.unacked.set(ref, chunk);
      this.send({ t: "update", ref, ops: chunk });
    }
  }

  private send(msg: ClientMessage) {
    if (this.socket?.readyState === OPEN) this.socket.send(JSON.stringify(msg));
  }

  private setStatus(s: Status) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  private savedChanged() {
    const now = this.saved;
    if (now !== this.wasSaved) {
      this.wasSaved = now;
      this.opts.onSavedChange?.(now);
    }
  }

  private connect() {
    if (this.stopped) return;
    this.setStatus(this.doc ? "offline" : "connecting");
    const ws = this.opts.createSocket(this.opts.url);
    this.socket = ws;
    // Without this, a handshake that never completes leaves the client
    // waiting forever instead of retrying (found in the failover test).
    const connectTimer = setTimeout(() => ws.close(), CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(connectTimer);
      this.send({ t: "hello", clientId: this.clientId, sig: this.sig });
    };
    ws.onmessage = (ev) => this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      clearTimeout(connectTimer);
      if (this.socket !== ws) return;
      this.socket = null;
      this.peers.clear();
      this.opts.onPeers?.(this.peers);
      if (this.stopped) return;
      if (FATAL_CLOSE_CODES.includes(ev.code)) {
        this.stopped = true;
        this.setStatus("closed");
        this.opts.onFatal?.(ev.code, ev.reason);
        return;
      }
      this.setStatus("offline");
      // Exponential backoff with jitter, so a server restart isn't met by
      // every client reconnecting in the same millisecond.
      const delay = Math.min(10_000, 250 * 2 ** this.attempts++) * (0.5 + Math.random() / 2);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
  }

  private onMessage(m: ServerMessage) {
    switch (m.t) {
      case "init": {
        this.attempts = 0;
        this.connId = m.conn;
        this.meta = m.meta;
        this.isOwner = m.isOwner;
        this.opts.onMeta?.(m.meta);
        if (!this.doc) {
          this.clientId = m.clientId;
          this.sig = m.sig;
          this.doc = Doc.fromState(m.clientId, m.state);
          this.opts.onReady?.(this.doc);
        } else if (m.clientId === this.clientId && !canEditMeta(m.meta, m.isOwner) && !this.saved) {
          // We were made view-only with edits the server never accepted
          // (it closed us with Forbidden). Resending would be rejected again
          // forever: drop them and take the server's state.
          this.sig = m.sig;
          this.unacked.clear();
          this.outbox = [];
          this.doc = Doc.fromState(m.clientId, m.state);
          this.opts.onReset?.(this.doc);
        } else if (m.clientId === this.clientId) {
          // Reconnected: merge whatever we missed, then resend what the
          // server hasn't confirmed (in order, with the same refs).
          this.sig = m.sig;
          const changes = this.doc.apply(m.state);
          if (changes.length) this.opts.onRemoteChanges?.(changes);
        } else {
          // The server didn't accept our old client id (e.g. its secret
          // changed). Our unacknowledged edits carry that id and would be
          // rejected, so start over from the server's state.
          this.clientId = m.clientId;
          this.sig = m.sig;
          this.unacked.clear();
          this.outbox = [];
          this.doc = Doc.fromState(m.clientId, m.state);
          this.opts.onReset?.(this.doc);
        }
        this.peers.clear();
        for (const p of m.peers) this.peers.set(p.conn, p);
        this.opts.onPeers?.(this.peers);
        this.setStatus("online");
        // Resend unacknowledged batches. Re-queue them in front of anything
        // typed while offline and send it all in as few messages as possible
        // (one message per old batch could trip the server's rate limit).
        const resend = [...this.unacked.values()].flat();
        this.unacked.clear();
        this.outbox = [...resend, ...this.outbox];
        this.flush();
        if (this.cursor) this.send({ t: "presence", cursor: this.cursor });
        this.savedChanged();
        break;
      }
      case "update": {
        this.opts.onRemoteOps?.(m.ops);
        const changes = this.doc!.apply(m.ops);
        if (changes.length) this.opts.onRemoteChanges?.(changes);
        break;
      }
      case "ack":
        this.unacked.delete(m.ref);
        this.savedChanged();
        break;
      case "presence":
        this.peers.set(m.peer.conn, m.peer);
        this.opts.onPeers?.(this.peers);
        break;
      case "leave":
        if (this.peers.delete(m.conn)) this.opts.onPeers?.(this.peers);
        break;
      case "meta":
        this.meta = m.meta;
        this.opts.onMeta?.(m.meta);
        break;
      case "run-start":
        this.opts.onRunStart?.(m.runId, m.by);
        break;
      case "run-result":
        this.opts.onRunResult?.(m.result);
        break;
      case "error":
        break;
    }
  }
}

export type { Change, Cursor, DocMeta, Peer, RunResult, Status as SyncStatus };
