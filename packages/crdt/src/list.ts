// The ordered list of items (characters and tombstones) behind a Doc.
//
// A flat array makes every operation O(n): finding an item (indexOf),
// inserting (splice) and converting to a visible index (counting). At 100k
// characters that measured ~250 µs per keystroke and ~0.5 s to load a
// document. Here the list is split into chunks of at most 2*B items, and
// each chunk caches how many visible characters it holds. Each item points
// at its chunk. So:
//   * find an item's position:  O(chunks + B)   (indexOf over chunks, then in one chunk)
//   * visible index <-> item:   O(chunks + B)   (skip whole chunks by their cached counts)
//   * insert:                   O(B)            (splice inside one chunk; split when full)
// With B = 256 that is a few hundred steps instead of up to 100k: roughly
// O(sqrt n). A balanced tree (as in production CRDTs) would make it
// O(log n); chunking captures most of the gain with much less code.

export interface Item {
  client: number;
  clock: number;
  origin: Item | null;
  ch: string;
  deleted: boolean;
  chunk: Chunk;
}

export interface Chunk {
  items: Item[];
  visible: number;
}

/** A position in the list: chunk index and offset inside it. */
export interface Pos {
  c: number;
  o: number;
}

export class ItemList {
  chunks: Chunk[] = [{ items: [], visible: 0 }];
  size = 0;
  visible = 0;

  constructor(private readonly half = 256) {}

  posOf(it: Item): Pos {
    const c = this.chunks.indexOf(it.chunk);
    return { c, o: it.chunk.items.indexOf(it) };
  }

  /** The position just after `p`, moving into the next chunk if needed. */
  next(p: Pos): Pos {
    return this.norm({ c: p.c, o: p.o + 1 });
  }

  /** The first position of the list. */
  start(): Pos {
    return this.norm({ c: 0, o: 0 });
  }

  at(p: Pos): Item | undefined {
    return this.chunks[p.c]?.items[p.o];
  }

  /** Inserts `it` at `p` (shifting what was there right). Returns its final position. */
  insertAt(p: Pos, it: Item): Pos {
    const ch = this.chunks[p.c]!;
    ch.items.splice(p.o, 0, it);
    it.chunk = ch;
    this.size++;
    if (!it.deleted) {
      ch.visible++;
      this.visible++;
    }
    if (ch.items.length <= 2 * this.half) return p;
    // Split a full chunk in two.
    const moved = ch.items.splice(this.half);
    const fresh: Chunk = { items: moved, visible: 0 };
    for (const m of moved) {
      m.chunk = fresh;
      if (!m.deleted) fresh.visible++;
    }
    ch.visible -= fresh.visible;
    this.chunks.splice(p.c + 1, 0, fresh);
    return p.o < this.half ? p : { c: p.c + 1, o: p.o - this.half };
  }

  markDeleted(it: Item) {
    if (it.deleted) return;
    it.deleted = true;
    it.chunk.visible--;
    this.visible--;
  }

  /** Number of visible items strictly before position `p`. */
  visibleBefore(p: Pos): number {
    let n = 0;
    for (let c = 0; c < p.c; c++) n += this.chunks[c]!.visible;
    const items = this.chunks[p.c]?.items ?? [];
    for (let o = 0; o < p.o && o < items.length; o++) if (!items[o]!.deleted) n++;
    return n;
  }

  /** The visible item with visible index `index`, or null. */
  visibleAt(index: number): Item | null {
    for (const ch of this.chunks) {
      if (index >= ch.visible) {
        index -= ch.visible;
        continue;
      }
      for (const it of ch.items) {
        if (it.deleted) continue;
        if (index === 0) return it;
        index--;
      }
    }
    return null;
  }

  *[Symbol.iterator](): IterableIterator<Item> {
    for (const ch of this.chunks) yield* ch.items;
  }

  private norm(p: Pos): Pos {
    while (p.c < this.chunks.length - 1 && p.o >= this.chunks[p.c]!.items.length) p = { c: p.c + 1, o: 0 };
    return p;
  }
}

export const comparePos = (a: Pos, b: Pos) => a.c - b.c || a.o - b.o;
