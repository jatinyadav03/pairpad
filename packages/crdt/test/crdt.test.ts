import { describe, expect, it } from "vitest";
import { Doc, type Change, type Op, validateOps } from "../src/index.ts";

// Small seeded PRNG so failures are reproducible: a failing seed is printed.
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}

const ALPHA = "abcdefghijklmnopqrstuvwxyz \n{}();";
function randText(r: ReturnType<typeof rng>, max: number) {
  let s = "";
  for (let n = 1 + r.int(max); n > 0; n--) s += ALPHA[r.int(ALPHA.length)];
  return s;
}

/** Apply editor changes to a plain string, the way an editor binding would. */
function applyChanges(text: string, changes: Change[]) {
  for (const c of changes) {
    if (c.kind === "insert") text = text.slice(0, c.index) + c.text + text.slice(c.index);
    else text = text.slice(0, c.index) + text.slice(c.index + c.length);
  }
  return text;
}

/** A random local edit on `doc`; returns the op (or null). */
function randomEdit(doc: Doc, r: ReturnType<typeof rng>): Op | null {
  if (doc.length > 0 && r.next() < 0.35) {
    const i = r.int(doc.length);
    return doc.delete(i, 1 + r.int(Math.min(5, doc.length - i)));
  }
  return doc.insert(r.int(doc.length + 1), randText(r, 6));
}

describe("single replica", () => {
  it("behaves exactly like a string", () => {
    for (const doc of [new Doc(1), new Doc(1, { chunkSize: 3 })]) {
      const r = rng(42);
      let model = "";
      for (let step = 0; step < 3000; step++) {
        if (model.length > 0 && r.next() < 0.4) {
          const i = r.int(model.length);
          const n = 1 + r.int(Math.min(8, model.length - i));
          doc.delete(i, n);
          model = model.slice(0, i) + model.slice(i + n);
        } else {
          const i = r.int(model.length + 1);
          const t = randText(r, 10);
          doc.insert(i, t);
          model = model.slice(0, i) + t + model.slice(i);
        }
        expect(doc.length).toBe(model.length);
      }
      expect(doc.toString()).toBe(model);
    }
  });

  it("rejects out-of-range edits", () => {
    const doc = new Doc(1);
    doc.insert(0, "abc");
    expect(() => doc.insert(4, "x")).toThrow(RangeError);
    expect(() => doc.delete(2, 2)).toThrow(RangeError);
  });
});

describe("two concurrent users", () => {
  it("converge when both type at the same position, without interleaving", () => {
    const a = new Doc(1), b = new Doc(2);
    const base = a.insert(0, "[]")!;
    b.apply([base]);
    const opA = a.insert(1, "hello")!;
    const opB = b.insert(1, "world")!;
    a.apply([opB]);
    b.apply([opA]);
    expect(a.toString()).toBe(b.toString());
    // Each user's word stays contiguous.
    expect(["[helloworld]", "[worldhello]"]).toContain(a.toString());
  });

  it("keep text typed right after a character attached to it (RGA subtree order)", () => {
    // Client 3 types "S"; client 1 sees it and types "d" right after it;
    // client 2, concurrently, types "n" at the start. "Sd" must stay
    // together on every replica: it was typed as a sequence. This is what
    // ordering ids by clock FIRST guarantees (everything typed after S has a
    // larger clock than S); ordering by client first would give "Snd".
    const one = new Doc(1), two = new Doc(2), three = new Doc(3);
    const base = one.insert(0, "O")!;
    two.apply([base]); three.apply([base]);
    const s = three.insert(1, "S")!;
    one.apply([s]);
    const d = one.insert(2, "d")!;
    const n = two.insert(1, "n")!;
    for (const [doc, ops] of [[one, [n]], [two, [s, d]], [three, [n, d]]] as const) doc.apply(ops);
    const late = new Doc(4);
    late.apply([base, d, n, s]); // worst order: d waits for s
    for (const doc of [one, two, three, late]) expect(doc.toString()).toBe("OSdn");
  });

  it("converge when one deletes text the other is typing into", () => {
    const a = new Doc(1), b = new Doc(2);
    b.apply([a.insert(0, "function f() {}")!]);
    const del = a.delete(9, 4)!; // "f() "
    const ins = b.insert(11, "x, y"); // inside the parentheses
    a.apply([ins!]);
    b.apply([del]);
    expect(a.toString()).toBe(b.toString());
    expect(a.toString()).toContain("x, y"); // concurrent insert survives the delete
  });

  it("is idempotent: applying an op twice changes nothing", () => {
    const a = new Doc(1), b = new Doc(2);
    const op = a.insert(0, "abc")!;
    b.apply([op]);
    expect(b.apply([op])).toEqual([]);
    const d = a.delete(1, 1)!;
    b.apply([d, d]);
    expect(b.toString()).toBe("ac");
  });

  it("buffers ops that arrive before what they depend on", () => {
    const a = new Doc(1), b = new Doc(2);
    const op1 = a.insert(0, "ab")!;
    const op2 = a.insert(2, "cd")!; // origin is 'b' from op1
    const op3 = a.delete(0, 1)!; // deletes 'a' from op1
    expect(b.apply([op3, op2])).toEqual([]); // nothing visible yet
    expect(b.pendingCount).toBeGreaterThan(0);
    b.apply([op1]);
    expect(b.toString()).toBe("bcd");
    expect(b.pendingCount).toBe(0);
  });
});

describe("fuzz: many replicas, random concurrency, reordering and duplicates", () => {
  // Each seed: 3-5 replicas make random edits. Ops are delivered to every
  // other replica in a random order, sometimes twice, sometimes before the
  // ops they depend on. At the end everyone must have the same text, and
  // each replica's stream of editor changes must reproduce its text.
  for (let seed = 1; seed <= 300; seed++) {
    it(`seed ${seed}`, () => {
      const r = rng(seed * 7919);
      const n = 3 + r.int(3);
      const opts = seed % 2 ? { chunkSize: 2 } : {}; // tiny chunks: constant splits
      const docs = Array.from({ length: n }, (_, i) => new Doc(i + 1, opts));
      const mirrors = docs.map(() => "");
      const inbox: Op[][] = docs.map(() => []);

      const deliverSome = (i: number, all = false) => {
        const box = inbox[i]!;
        let count = all ? box.length : r.int(box.length + 1);
        while (count-- > 0 && box.length > 0) {
          const j = r.int(box.length); // random order
          const op = box[j]!;
          if (all || r.next() < 0.9) box.splice(j, 1); // else: it will be delivered again later
          mirrors[i] = applyChanges(mirrors[i]!, docs[i]!.apply([op]));
        }
      };

      for (let step = 0; step < 150; step++) {
        const i = r.int(n);
        if (r.next() < 0.6) {
          const before = docs[i]!.toString();
          const op = randomEdit(docs[i]!, r);
          if (op) {
            // A local edit's change is the edit itself.
            mirrors[i] = docs[i]!.toString();
            expect(before).not.toBe(mirrors[i]);
            for (let j = 0; j < n; j++) if (j !== i) inbox[j]!.push(op);
          }
        } else deliverSome(i);
      }
      for (let i = 0; i < n; i++) deliverSome(i, true);

      const text = docs[0]!.toString();
      for (let i = 0; i < n; i++) {
        expect(docs[i]!.toString(), `replica ${i}`).toBe(text);
        expect(mirrors[i], `editor mirror ${i}`).toBe(text);
        expect(docs[i]!.pendingCount).toBe(0);
      }
    });
  }
});

describe("state sync", () => {
  it("encodeState round-trips and is compact for typed runs", () => {
    const a = new Doc(1);
    a.insert(0, "hello world");
    a.insert(5, ",");
    a.delete(0, 1);
    const state = a.encodeState();
    expect(state.length).toBe(4); // "hello", ",", " world", one delete op
    const b = Doc.fromState(2, JSON.parse(JSON.stringify(state)));
    expect(b.toString()).toBe(a.toString());
    expect(b.encodeState()).toEqual(state);
  });

  it("merges two replicas that diverged while offline", () => {
    const r = rng(99);
    const a = new Doc(1, { chunkSize: 4 }), b = new Doc(2);
    b.apply(a.encodeState());
    b.apply([a.insert(0, "shared base text\n")!]);
    for (let i = 0; i < 200; i++) {
      randomEdit(a, r);
      randomEdit(b, r);
    }
    const sa = a.encodeState(), sb = b.encodeState();
    // The editor-change stream must also be right for a whole merged state
    // (its tombstones are listed by client, not in document order).
    const mirrorA = applyChanges(a.toString(), a.apply(sb));
    const mirrorB = applyChanges(b.toString(), b.apply(sa));
    expect(a.toString()).toBe(b.toString());
    expect(mirrorA).toBe(a.toString());
    expect(mirrorB).toBe(b.toString());
    expect(a.encodeState()).toEqual(b.encodeState());
  });

  it("replaceAll turns the text into the target with edits that merge", () => {
    const a = new Doc(1), b = new Doc(2);
    b.apply([a.insert(0, "const x = 1;\nconsole.log(x);\n")!]);
    const restore = a.replaceAll("const x = 2;\nconsole.log(x);\n");
    expect(a.toString()).toBe("const x = 2;\nconsole.log(x);\n");
    const typed = b.insert(b.length, "// done\n")!;
    b.apply(restore);
    a.apply([typed]);
    expect(a.toString()).toBe("const x = 2;\nconsole.log(x);\n// done\n");
    expect(b.toString()).toBe(a.toString());
  });
});

describe("relative positions (remote cursors)", () => {
  it("stay attached to the same character while others edit", () => {
    const a = new Doc(1), b = new Doc(2);
    b.apply([a.insert(0, "abcdef")!]);
    const cursor = b.relPos(3); // before 'd'
    b.apply([a.insert(0, "XYZ")!]);
    expect(b.absPos(cursor)).toBe(6);
    b.apply([a.delete(2, 3)!]); // delete "Zab"
    expect(b.absPos(cursor)).toBe(3);
    b.apply([a.delete(3, 1)!]); // delete 'd' itself: cursor stays where it was
    expect(b.toString()).toBe("XYcef");
    expect(b.absPos(cursor)).toBe(3);
    expect(b.absPos(b.relPos(b.length))).toBe(b.length);
  });
});

describe("validateOps", () => {
  it("accepts real ops and rejects malformed or forged ones", () => {
    const a = new Doc(7);
    const ops = [a.insert(0, "hi")!, a.delete(0, 1)!];
    expect(validateOps(JSON.parse(JSON.stringify(ops)), 7)).toBeNull();
    expect(validateOps(ops, 8)).toMatch(/another client/);
    expect(validateOps([{ t: "i", id: [7, 5], o: [7, 9], s: "x" }])).toMatch(/origin clock/);
    expect(validateOps([{ t: "i", id: [7, 1.5], o: null, s: "x" }])).toMatch(/bad id/);
    expect(validateOps([{ t: "i", id: [7, 1], o: null, s: "" }])).toMatch(/empty/);
    expect(validateOps([{ t: "d", r: [[1, 2, 0]] }])).toMatch(/bad range/);
    expect(validateOps([{ t: "x" }])).toMatch(/unknown/);
    expect(validateOps("nope")).toMatch(/array/);
  });
});
