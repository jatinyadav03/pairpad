// Line diff (Myers, "An O(ND) Difference Algorithm", 1986): the algorithm
// behind `git diff`. Used to restore an old version as the SMALLEST set of
// edits, so unchanged lines (and the cursors of people working in them)
// stay put, instead of deleting and retyping everything in between.
//
// The idea: picture an edit graph with old lines on the x axis and new
// lines on the y axis. Moving right = delete a line, down = insert a line,
// diagonal = the lines are equal (free). The shortest edit script is the
// path from (0,0) to (N,M) with the fewest non-diagonal moves. Myers
// explores paths with D = 0, 1, 2, ... edits; for each diagonal k = x - y it
// keeps only the furthest-reaching x. Time O((N+M)·D): fast when the texts
// are similar, which is the usual case for versions of one file.

/** A character-level edit on the OLD text: replace [from, to) with `insert`. */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/** Split keeping the line breaks, so joining the parts gives the text back. */
function lines(s: string): string[] {
  const out = s.split(/(?<=\n)/);
  return out.length === 1 && out[0] === "" ? [] : out;
}

/**
 * Edits (in ascending, non-overlapping order) that turn `a` into `b`,
 * computed line by line. If the texts differ in more than `maxD` lines the
 * search stops and one edit replaces the differing middle (still correct,
 * just coarser): this bounds the cost for unrelated texts.
 */
export function diffLines(a: string, b: string, maxD = 1000): TextEdit[] {
  const A = lines(a);
  const B = lines(b);
  // Common prefix and suffix are cheap to strip and common in practice.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const offset = A.slice(0, pre).reduce((n, l) => n + l.length, 0);

  const script = myers(a2, b2, maxD);
  const edits: TextEdit[] = [];
  if (!script) {
    const len = a2.reduce((n, l) => n + l.length, 0);
    if (len || b2.length) edits.push({ from: offset, to: offset + len, insert: b2.join("") });
    return edits;
  }
  // Turn the line script into character edits, merging neighbours.
  let pos = offset;
  for (const step of script) {
    if (step.op === "eq") {
      pos += step.line.length;
      continue;
    }
    const last = edits[edits.length - 1];
    const touching = last && last.to === pos;
    if (step.op === "del") {
      if (touching) last.to += step.line.length;
      else edits.push({ from: pos, to: pos + step.line.length, insert: "" });
      pos += step.line.length;
    } else {
      if (touching) last.insert += step.line;
      else edits.push({ from: pos, to: pos, insert: step.line });
    }
  }
  return edits;
}

type Step = { op: "eq" | "del" | "ins"; line: string };

function myers(a: string[], b: string[], maxD: number): Step[] | null {
  const n = a.length, m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3); // v[k + off] = furthest x on diagonal k
  const trace: Int32Array[] = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      // Come from the diagonal above (insert) or the one on the left (delete).
      let x = k === -d || (k !== d && v[k - 1 + off]! < v[k + 1 + off]!) ? v[k + 1 + off]! : v[k - 1 + off]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; } // follow the free diagonal ("snake")
      v[k + off] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, off);
    }
  }
  return null; // more than maxD differences
}

function backtrack(trace: Int32Array[], a: string[], b: string[], off: number): Step[] {
  const steps: Step[] = [];
  let x = a.length, y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    if (d === 0) {
      while (x > 0 && y > 0) steps.push({ op: "eq", line: a[--x]! }), y--;
      break;
    }
    const v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[k - 1 + off]! < v[k + 1 + off]!) ? k + 1 : k - 1;
    const prevX = v[prevK + off]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) steps.push({ op: "eq", line: a[--x]! }), y--;
    if (x === prevX) steps.push({ op: "ins", line: b[--y]! });
    else steps.push({ op: "del", line: a[--x]! });
  }
  return steps.reverse();
}
