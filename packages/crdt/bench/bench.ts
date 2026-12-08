// Run: npx tsx bench/bench.ts
import { Doc, type Op } from "../src/index.ts";

function time(label: string, n: number, fn: () => void) {
  const t = performance.now();
  fn();
  const ms = performance.now() - t;
  console.log(`${label.padEnd(52)} ${(ms / n * 1000).toFixed(1).padStart(8)} µs/op  (${n} ops, ${ms.toFixed(0)} ms)`);
}

let seed = 1;
const rand = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

for (const size of [10_000, 100_000]) {
  const a = new Doc(1);
  // Type a document one keystroke at a time (the common case).
  const ops: Op[] = [];
  time(`type ${size} chars, 1 keystroke each`, size, () => {
    for (let i = 0; i < size; i++) ops.push(a.insert(i, i % 60 === 59 ? "\n" : "x")!);
  });
  const b = new Doc(2);
  time(`apply those ${size} keystrokes on a remote replica`, size, () => { b.apply(ops); });
  const edits: Op[] = [];
  time(`random-position edit in a ${size}-char doc`, 2000, () => {
    for (let i = 0; i < 2000; i++) {
      edits.push(rand(3) === 0 ? a.delete(rand(a.length - 5), 3)! : a.insert(rand(a.length), "abc")!);
    }
  });
  time(`apply a remote random-position edit (${size})`, 2000, () => { b.apply(edits); });
  let state: Op[] = [];
  time(`encodeState (${size})`, 1, () => { state = a.encodeState(); });
  const json = JSON.stringify(state);
  time(`load state into a new replica (${size})`, 1, () => { Doc.fromState(3, JSON.parse(json)); });
  console.log(`  state: ${state.length} ops, ${(json.length / 1024).toFixed(0)} KB JSON for ${a.length} chars (${a.itemCount} incl. tombstones)\n`);
}
