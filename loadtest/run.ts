// Load test: many documents, several people typing in each, measuring how
// long a keystroke takes to appear on the OTHER people's screens.
//
//   npx tsx loadtest/run.ts --servers http://127.0.0.1:3001 --docs 50 --users 4 --rate 5 --seconds 30
//
// --servers takes a comma-separated list: users are spread round-robin
// across them, so with 2+ servers most edits cross Redis.
import WebSocket from "ws";
import { SyncClient, type SocketLike } from "@pairpad/client";
import type { Op } from "@pairpad/crdt";

const args = Object.fromEntries(
  process.argv.slice(2).reduce<[string, string][]>((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] ?? ""]);
    return acc;
  }, []),
);
const servers = (args.servers ?? "http://127.0.0.1:3001").split(",");
const DOCS = Number(args.docs ?? 50);
const USERS = Number(args.users ?? 4);
const RATE = Number(args.rate ?? 5); // keystrokes per second per user
const SECONDS = Number(args.seconds ?? 30);
// "doc": all users of a document go to the same server (what a load balancer
// hashing the document id does). "spread": round-robin, every edit crosses Redis.
const ROUTE = args.route ?? "doc";
const BATCH_MS = Number(args.batch ?? 20); // client batching window (the browser default is 20 ms)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

async function register(server: string, name: string): Promise<string> {
  const res = await fetch(`${server}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: name, password: "loadtest-password" }),
  });
  if (res.status !== 201) throw new Error(`register ${name}: ${res.status} ${await res.text()}`);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

async function createDoc(server: string, cookie: string): Promise<string> {
  const res = await fetch(`${server}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ title: "load", language: "javascript" }),
  });
  return ((await res.json()) as { id: string }).id;
}

function connect(server: string, cookie: string, docId: string, onRemoteOps: (ops: Op[]) => void): Promise<SyncClient> {
  return new Promise((resolve, reject) => {
    const c = new SyncClient({
      url: `${server.replace(/^http/, "ws")}/ws/docs/${docId}`,
      createSocket: (u) => new WebSocket(u, { headers: { cookie } }) as unknown as SocketLike,
      onReady: () => resolve(c),
      onRemoteOps,
      batchMs: BATCH_MS,
      onFatal: (code, reason) => reject(new Error(`${code} ${reason}`)),
    });
  });
}

// ---------------------------------------------------------------- setup

const run = Date.now().toString(36);
console.log(`servers=${servers.length} docs=${DOCS} users/doc=${USERS} rate=${RATE}/s/user seconds=${SECONDS} batch=${BATCH_MS}ms route=${ROUTE}`);
// "doc:client:clock" -> time typed. (Client ids are unique per document only.)
const typedAt = new Map<string, number>();
const latencies: number[] = [];
let received = 0;
const onOps = (doc: number) => (ops: Op[]) => {
  const t = now();
  for (const op of ops) {
    if (op.t !== "i") continue;
    for (let k = 0; k < op.s.length; k++) {
      const at = typedAt.get(`${doc}:${op.id[0]}:${op.id[1] + k}`);
      if (at !== undefined) {
        latencies.push(t - at);
        received++;
      }
    }
  }
};

const t0 = now();
const docs: { id: string; clients: SyncClient[] }[] = [];
const cookies: string[] = [];
for (let u = 0; u < USERS; u++) cookies.push(await register(servers[u % servers.length]!, `lt${run}_${u}`));
for (let d = 0; d < DOCS; d++) {
  const id = await createDoc(servers[0]!, cookies[0]!);
  const clients = await Promise.all(
    cookies.map((cookie, u) =>
      connect(servers[(ROUTE === "doc" ? d : d + u) % servers.length]!, cookie, id, onOps(d)),
    ),
  );
  docs.push({ id, clients });
}
const all = docs.flatMap((d) => d.clients);
console.log(`connected ${all.length} clients in ${((now() - t0) / 1000).toFixed(1)} s`);

async function health() {
  return Promise.all(
    servers.map(async (s) => (await fetch(`${s}/api/health`)).json() as Promise<{ updates: number; dbCommits: number }>),
  );
}
const before = await health();

// ---------------------------------------------------------------- typing

let typed = 0;
let stop = false;
const typists = all.map(async (c, i) => {
  const d = Math.floor(i / USERS);
  await sleep(Math.random() * (1000 / RATE)); // spread starts out
  let x = i * 7919;
  while (!stop) {
    const doc = c.doc!;
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    if (doc.length > 20 && x % 10 < 2) {
      c.delete(x % doc.length, 1);
    } else {
      const id = c.insert(x % (doc.length + 1), "abcdefgh \n"[x % 10]!)!;
      typedAt.set(`${d}:${id[0]}:${id[1]}`, now());
    }
    typed++;
    await sleep(1000 / RATE);
  }
});

const tStart = now();
await sleep(SECONDS * 1000);
stop = true;
await Promise.all(typists);
const typingSecs = (now() - tStart) / 1000;
await Promise.all(all.map((c) => c.whenSaved(30_000)));
await sleep(1000); // last broadcasts
const after = await health();

// ---------------------------------------------------------------- results

let diverged = 0;
for (const d of docs) {
  const texts = new Set(d.clients.map((c) => c.doc!.toString()));
  if (texts.size !== 1) diverged++;
}
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!.toFixed(1);
const expected = [...typedAt.keys()].length * (USERS - 1);
const updates = after.reduce((n, h, i) => n + h.updates - before[i]!.updates, 0);
const commits = after.reduce((n, h, i) => n + h.dbCommits - before[i]!.dbCommits, 0);
console.log(`keystrokes typed:        ${typed} (${(typed / typingSecs).toFixed(0)}/s)`);
console.log(`messages stored:         ${updates} (${(updates / typingSecs).toFixed(0)}/s) in ${commits} Postgres commits (${(updates / Math.max(1, commits)).toFixed(1)} per commit)`);
console.log(`remote deliveries:       ${received} of ${expected} expected (${((100 * received) / expected).toFixed(2)}%)`);
console.log(`edit -> other screens:   p50 ${pct(50)} ms   p95 ${pct(95)} ms   p99 ${pct(99)} ms   max ${pct(100)} ms`);
console.log(`documents converged:     ${DOCS - diverged} of ${DOCS}`);
for (const c of all) c.close();
process.exit(diverged ? 1 : 0);
