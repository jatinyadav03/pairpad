// A sequence CRDT for plain text, in the RGA family (Replicated Growable
// Array; Roh et al. 2011).
//
// The problem: several people edit the same text at the same time, each on
// their own copy, with no lock and no central ordering. Their edits arrive at
// each other in different orders (and sometimes twice). Every copy must still
// end up with exactly the same text, without losing anyone's typing.
//
// The idea:
//   * Every character ever inserted gets a globally unique, immutable id:
//     (client, clock). `clock` is a Lamport clock: larger than every clock
//     this client has seen, so an id created "after seeing" another id is
//     always greater than it.
//   * An insert does not say "at index 7" (indexes shift under concurrent
//     edits). It says "right after the character with id X" (its ORIGIN).
//   * Deleting never removes a character; it marks it as a TOMBSTONE, so
//     inserts that reference it as their origin still have an anchor.
//   * If two inserts have the same origin (they were concurrent), they are
//     ordered by id, larger first. Every replica applies the same rule, so
//     every replica picks the same order.
//
// Integration (the whole algorithm is `integrate` below): start right after
// the origin and skip every item whose id is GREATER than the new one, then
// insert. Why this is enough: everything inserted after a character C (C's
// "subtree") has a larger clock than C, because its author had seen C. So
// when we scan past a sibling with a larger id we also skip its whole
// subtree, and the first item with a smaller id marks where we belong.
//
// Properties proven by the tests in ../test:
//   * convergence: replicas that received the same set of operations, in any
//     order, with duplicates, have identical text;
//   * operations are idempotent and commutative (given their dependencies);
//   * with a single writer it behaves exactly like a plain string.

/** A character id: (client, clock). Encoded on the wire as a pair. */
export type Id = readonly [client: number, clock: number];

/**
 * Insert a run of characters. Character k has id (client, clock + k). The
 * first character goes after `origin` (null = start of the document) and
 * each following character goes after the previous one, so typing "hello"
 * costs one op instead of five.
 */
export interface InsertOp {
  t: "i";
  id: Id;
  o: Id | null;
  s: string;
}

/** Delete characters. Each range is (client, first clock, count). */
export interface DeleteOp {
  t: "d";
  r: (readonly [client: number, clock: number, len: number])[];
}

export type Op = InsertOp | DeleteOp;

/** A change to the visible text, in application order, for an editor to apply. */
export type Change =
  | { kind: "insert"; index: number; text: string }
  | { kind: "delete"; index: number; length: number };

/**
 * A position that survives concurrent edits: "just before character `id`",
 * or the end of the document when `id` is null. Used for remote cursors.
 */
export interface RelPos {
  id: Id | null;
}

// Items (one per character, ch = one UTF-16 code unit, which is how editors
// index text) live in an ItemList: see list.ts for the data structure.

const key = (client: number, clock: number) => client * 2 ** 32 + clock;
// Clients are < 2^21 and clocks < 2^32, so the key is an exact integer
// below 2^53 (a JS number can't represent larger integers exactly).
export const MAX_CLIENT = 2 ** 21 - 1;
export const MAX_CLOCK = 2 ** 32 - 1;

/** Total order on ids: clock first, then client as the tie-breaker. */
function cmp(aClient: number, aClock: number, b: Item): number {
  return aClock - b.clock || aClient - b.client;
}

import { comparePos, ItemList, type Item, type Pos } from "./list.ts";

export interface DocOptions {
  /** Chunk half-size of the item list. Tests use tiny chunks to exercise splits. */
  chunkSize?: number;
}

export class Doc {
  readonly clientId: number;
  /** Lamport clock: the largest clock seen so far. */
  private clock = 0;
  /** Every item ever inserted, tombstones included, in document order. */
  private items: ItemList;
  private byId = new Map<number, Item>();

  // Operations whose dependencies have not arrived yet. An insert waits for
  // its origin; a delete waits for the characters it deletes.
  private waitingInserts = new Map<number, InsertOp[]>();
  private waitingDeletes = new Set<number>();
  private waitingCount = 0;

  constructor(clientId: number, opts: DocOptions = {}) {
    this.items = new ItemList(opts.chunkSize);
    if (!Number.isInteger(clientId) || clientId < 0 || clientId > MAX_CLIENT) {
      throw new RangeError(`clientId must be an integer in [0, ${MAX_CLIENT}]`);
    }
    this.clientId = clientId;
  }

  get length(): number {
    return this.items.visible;
  }

  /** Number of operations waiting for missing dependencies. */
  get pendingCount(): number {
    return this.waitingCount + this.waitingDeletes.size;
  }

  /** Total items including tombstones (memory cost of the history). */
  get itemCount(): number {
    return this.items.size;
  }

  toString(): string {
    let s = "";
    for (const it of this.items) if (!it.deleted) s += it.ch;
    return s;
  }

  // ---------------------------------------------------------------------
  // Local edits: turn "insert at index i" into an op, apply it, return it
  // so the caller can send it to everyone else.

  insert(index: number, text: string): InsertOp | null {
    if (index < 0 || index > this.items.visible) throw new RangeError(`insert index ${index} out of range`);
    if (text.length === 0) return null;
    // The origin is the visible character just left of the cursor.
    const left = index === 0 ? null : this.items.visibleAt(index - 1);
    const op: InsertOp = {
      t: "i",
      id: [this.clientId, this.clock + 1],
      o: left ? [left.client, left.clock] : null,
      s: text,
    };
    this.apply([op]);
    return op;
  }

  delete(index: number, length: number): DeleteOp | null {
    if (index < 0 || length < 0 || index + length > this.items.visible) {
      throw new RangeError(`delete [${index}, ${index + length}) out of range`);
    }
    if (length === 0) return null;
    const ranges: [number, number, number][] = [];
    let p = this.items.posOf(this.items.visibleAt(index)!);
    for (let left = length; left > 0; p = this.items.next(p)) {
      const it = this.items.at(p)!;
      if (it.deleted) continue;
      const last = ranges[ranges.length - 1];
      if (last && last[0] === it.client && last[1] + last[2] === it.clock) last[2]++;
      else ranges.push([it.client, it.clock, 1]);
      left--;
    }
    const op: DeleteOp = { t: "d", r: ranges };
    this.apply([op]);
    return op;
  }

  // ---------------------------------------------------------------------
  // Remote edits.

  /**
   * Apply operations from anywhere (including this replica's own, and
   * duplicates). Returns the resulting changes to the visible text, in
   * order, so an editor can update without re-rendering everything.
   */
  apply(ops: readonly Op[]): Change[] {
    const changes: Change[] = [];
    // Ops woken up by an insert (they were waiting for one of its
    // characters) are applied right after it. A stack, not queue.shift(),
    // which is O(n) per call and made big batches quadratic.
    const woken: Op[] = [];
    for (const first of ops) {
      for (let op: Op | undefined = first; op; op = woken.pop()) {
        if (op.t === "i") this.applyInsert(op, changes, woken);
        else this.applyDelete(op, changes);
      }
    }
    return changes;
  }

  private applyInsert(op: InsertOp, changes: Change[], woken: Op[]) {
    const [client, clock0] = op.id;
    let prev: Item | null = null;
    if (op.o) {
      const k = key(op.o[0], op.o[1]);
      prev = this.byId.get(k) ?? null;
      if (!prev) {
        // Origin unknown: park the op until that character arrives.
        const list = this.waitingInserts.get(k);
        if (list) list.push(op);
        else this.waitingInserts.set(k, [op]);
        this.waitingCount++;
        return;
      }
    }
    this.observe(clock0 + op.s.length - 1);
    // Position right after the origin (or the start of the document).
    let after: Pos = prev ? this.items.next(this.items.posOf(prev)) : this.items.start();

    // Consecutive visible characters become one "insert" change.
    let pending: { kind: "insert"; index: number; text: string } | null = null;

    for (let k = 0; k < op.s.length; k++) {
      const clock = clock0 + k;
      const id = key(client, clock);
      const existing = this.byId.get(id);
      if (existing) {
        // Duplicate delivery: already integrated. Continue the run from it.
        pending = null;
        prev = existing;
        after = this.items.next(this.items.posOf(existing));
        continue;
      }
      // THE RULE: after the origin, skip every item with a larger id.
      let p = after;
      let skipped = false;
      for (let it = this.items.at(p); it && cmp(client, clock, it) < 0; it = this.items.at(p)) {
        p = this.items.next(p);
        skipped = true;
      }

      const item: Item = {
        client, clock, origin: prev, ch: op.s[k]!,
        deleted: this.waitingDeletes.delete(id), // its delete arrived first
        chunk: undefined!, // set by insertAt
      };
      if (!item.deleted) {
        // For character k > 0 of a run nothing is ever skipped (whatever sat
        // after character k-1 was smaller than it, so smaller than k too),
        // so the run's text extends the same change.
        if (pending && !skipped) pending.text += item.ch;
        else {
          pending = { kind: "insert", index: this.items.visibleBefore(p), text: item.ch };
          changes.push(pending);
        }
      } else pending = null;
      p = this.items.insertAt(p, item);
      this.byId.set(id, item);
      prev = item;
      after = this.items.next(p);

      // Wake up inserts that were waiting for this character.
      const waiting = this.waitingInserts.get(id);
      if (waiting) {
        this.waitingInserts.delete(id);
        this.waitingCount -= waiting.length;
        for (let w = waiting.length - 1; w >= 0; w--) woken.push(waiting[w]!); // keep arrival order
      }
    }
  }

  private applyDelete(op: DeleteOp, changes: Change[]) {
    const toDelete = new Set<Item>();
    for (const [client, clock, len] of op.r) {
      this.observe(clock + len - 1);
      for (let c = clock; c < clock + len; c++) {
        const id = key(client, c);
        const it = this.byId.get(id);
        if (!it) this.waitingDeletes.add(id); // delete arrives before the insert
        else if (!it.deleted) toDelete.add(it);
      }
    }
    if (toDelete.size === 0) return;
    // Each index is computed after the previous deletions of this op, so the
    // changes are correct in any order. Going in document order lets
    // neighbouring characters merge into one change (one editor update for
    // a deleted line instead of one per character).
    const doomed = [...toDelete].map((it) => ({ it, p: this.items.posOf(it) }));
    doomed.sort((a, b) => comparePos(a.p, b.p));
    let run: { kind: "delete"; index: number; length: number } | null = null;
    for (const { it, p } of doomed) {
      const index = this.items.visibleBefore(p);
      this.items.markDeleted(it);
      if (run && run.index === index) run.length++;
      else {
        run = { kind: "delete", index, length: 1 };
        changes.push(run);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Sync: the full state is itself a list of ops (insert runs in document
  // order, then one delete op for the tombstones). Loading a snapshot,
  // syncing a reconnecting client and merging two replicas are all just
  // `apply(state)`, which is idempotent.

  encodeState(): Op[] {
    const ops: Op[] = [];
    let run: InsertOp | null = null;
    let last: Item | null = null;
    for (const it of this.items) {
      if (
        run &&
        last &&
        it.client === last.client &&
        it.clock === last.clock + 1 &&
        it.origin === last
      ) {
        run.s += it.ch;
      } else {
        run = { t: "i", id: [it.client, it.clock], o: it.origin ? [it.origin.client, it.origin.clock] : null, s: it.ch };
        ops.push(run);
      }
      last = it;
    }
    const dead = [...this.items].filter((it) => it.deleted).sort((a, b) => a.client - b.client || a.clock - b.clock);
    const ranges: [number, number, number][] = [];
    for (const it of dead) {
      const r = ranges[ranges.length - 1];
      if (r && r[0] === it.client && r[1] + r[2] === it.clock) r[2]++;
      else ranges.push([it.client, it.clock, 1]);
    }
    if (ranges.length) ops.push({ t: "d", r: ranges });
    return ops;
  }

  static fromState(clientId: number, state: readonly Op[], opts?: DocOptions): Doc {
    const d = new Doc(clientId, opts);
    d.apply(state);
    return d;
  }

  /**
   * Ops that turn the current text into `target`, using a common
   * prefix/suffix trim. Used to restore an old version as ordinary edits,
   * so it merges with whatever other people are typing at that moment.
   */
  replaceAll(target: string): Op[] {
    const cur = this.toString();
    let p = 0;
    while (p < cur.length && p < target.length && cur[p] === target[p]) p++;
    let s = 0;
    while (s < cur.length - p && s < target.length - p && cur[cur.length - 1 - s] === target[target.length - 1 - s]) s++;
    const ops: Op[] = [];
    const del = this.delete(p, cur.length - p - s);
    if (del) ops.push(del);
    const ins = this.insert(p, target.slice(p, target.length - s));
    if (ins) ops.push(ins);
    return ops;
  }

  // ---------------------------------------------------------------------
  // Cursor positions that survive concurrent edits.

  relPos(index: number): RelPos {
    if (index >= this.items.visible) return { id: null };
    const it = this.items.visibleAt(Math.max(0, index));
    return { id: it ? [it.client, it.clock] : null };
  }

  absPos(pos: RelPos): number {
    if (!pos.id) return this.items.visible;
    const it = this.byId.get(key(pos.id[0], pos.id[1]));
    if (!it) return this.items.visible; // character we haven't received yet
    return this.items.visibleBefore(this.items.posOf(it));
  }

  // ---------------------------------------------------------------------

  private observe(clock: number) {
    if (clock > this.clock) this.clock = clock;
  }
}
