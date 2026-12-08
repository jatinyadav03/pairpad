import { describe, expect, it } from "vitest";
import { Doc, diffLines, type TextEdit } from "../src/index.ts";

function apply(a: string, edits: TextEdit[]) {
  let out = "", pos = 0;
  for (const e of edits) {
    expect(e.from).toBeGreaterThanOrEqual(pos); // ascending, non-overlapping
    out += a.slice(pos, e.from) + e.insert;
    pos = e.to;
  }
  return out + a.slice(pos);
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

const changedLines = (edits: TextEdit[], a: string) =>
  edits.reduce((n, e) => n + (a.slice(e.from, e.to).match(/\n/g)?.length ?? 0) + (e.insert.match(/\n/g)?.length ?? 0), 0);

describe("diffLines (Myers)", () => {
  it("finds the minimal line edit", () => {
    const a = "a\nb\nc\nd\ne\n", b = "a\nc\nd\nX\ne\n";
    const edits = diffLines(a, b);
    expect(apply(a, edits)).toBe(b);
    expect(edits).toEqual([
      { from: 2, to: 4, insert: "" }, // delete "b\n"
      { from: 8, to: 8, insert: "X\n" }, // insert "X\n"
    ]);
  });

  it("handles empty texts, identical texts, and missing final newlines", () => {
    for (const [a, b] of [["", ""], ["", "x"], ["x", ""], ["same\n", "same\n"], ["a\nb", "a\nc"], ["a", "a\n"]] as const) {
      expect(apply(a, diffLines(a, b))).toBe(b);
    }
    expect(diffLines("same\n", "same\n")).toEqual([]);
  });

  it("matches a brute-force LCS on random inputs (minimal number of changed lines)", () => {
    const lcs = (x: string[], y: string[]) => {
      const t: number[][] = Array.from({ length: x.length + 1 }, () => new Array<number>(y.length + 1).fill(0));
      for (let i = x.length - 1; i >= 0; i--)
        for (let j = y.length - 1; j >= 0; j--) t[i]![j] = x[i] === y[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
      return t[0]![0]!;
    };
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const mk = () => Array.from({ length: r(12) }, () => "abcd"[r(4)] + "\n");
      const A = mk(), B = mk();
      const a = A.join(""), b = B.join("");
      const edits = diffLines(a, b);
      expect(apply(a, edits), `seed ${seed}`).toBe(b);
      expect(changedLines(edits, a), `seed ${seed}`).toBe(A.length + B.length - 2 * lcs(A, B));
    }
  });

  it("falls back to one coarse edit beyond maxD, still correct", () => {
    const a = Array.from({ length: 50 }, (_, i) => `old ${i}\n`).join("");
    const b = Array.from({ length: 50 }, (_, i) => `new ${i}\n`).join("");
    const edits = diffLines(a, b, 5);
    expect(edits.length).toBe(1);
    expect(apply(a, edits)).toBe(b);
  });
});

describe("restoring with a line diff", () => {
  it("leaves unchanged lines, and a cursor in them, untouched", () => {
    const a = new Doc(1), b = new Doc(2);
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    b.apply([a.insert(0, text)!]);
    const cursor = b.relPos(text.indexOf("line 15") + 3); // b is working in line 15
    const target = text.replace("line 2\n", "line two\n");
    const ops = a.replaceAll(target);
    b.apply(ops);
    expect(b.toString()).toBe(target);
    expect(b.toString().slice(b.absPos(cursor) - 3, b.absPos(cursor) + 4)).toBe("line 15");
    // Only the changed line was touched: one delete + one insert, few characters.
    const deleted = ops.filter((o) => o.t === "d").flatMap((o) => (o.t === "d" ? o.r : [])).reduce((n, r) => n + r[2], 0);
    expect(deleted).toBe("line 2\n".length);
  });

  it("converges when restoring while someone else types", () => {
    const a = new Doc(1), b = new Doc(2);
    b.apply([a.insert(0, "one\ntwo\nthree\nfour\n")!]);
    const typed = b.insert(b.toString().indexOf("four"), "4: ")!;
    const restore = a.replaceAll("one\n2\nthree\nfour\n");
    a.apply([typed]);
    b.apply(restore);
    expect(a.toString()).toBe(b.toString());
    expect(a.toString()).toBe("one\n2\nthree\n4: four\n");
  });
});
