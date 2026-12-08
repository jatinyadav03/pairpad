// Failover demo against the Docker stack (`docker compose --profile app up --build`):
// two people type through nginx, the instance holding their document is
// stopped mid-typing, and they must continue on the other instance with
// nothing lost (checked against Postgres). Restarts the instance at the end.
//   npx tsx scripts/failover.ts
import { execSync } from "node:child_process";
import WebSocket from "ws";
import pg from "pg";
import { SyncClient, type SocketLike } from "@pairpad/client";

const LB = "http://127.0.0.1:8090";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = Date.now().toString(36);
async function register(name: string) {
  const res = await fetch(`${LB}/api/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: name, password: "failover-test-pass" }) });
  if (res.status !== 201) throw new Error(`register ${res.status} ${await res.text()}`);
  return res.headers.get("set-cookie")!.split(";")[0]!;
}
const ca = await register(`fo_a_${run}`), cb = await register(`fo_b_${run}`);
const doc = await (await fetch(`${LB}/api/docs`, { method: "POST", headers: { "content-type": "application/json", cookie: ca }, body: JSON.stringify({ title: "failover" }) })).json() as { id: string };
const connect = (cookie: string) => new Promise<SyncClient>((resolve) => {
  const c: SyncClient = new SyncClient({
    url: `${LB.replace("http", "ws")}/ws/docs/${doc.id}`,
    // Origin as a browser on the public URL would send it
    createSocket: (u) => new WebSocket(u, { headers: { cookie, origin: "http://localhost:8090" } }) as unknown as SocketLike,
    onReady: () => resolve(c),
  });
});
const a = await connect(ca), b = await connect(cb);
let typing = true, keys = 0;
const type = async (c: SyncClient, seed: number) => {
  let x = seed;
  while (typing) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const d = c.doc!;
    if (d.length > 10 && x % 10 < 3) c.delete(x % d.length, 1); else c.insert(x % (d.length + 1), "abcdefg \n"[x % 9]!);
    keys++;
    await sleep(10);
  }
};
const typists = [type(a, 1), type(b, 2)];
await sleep(1500);
const holder = ["app1", "app2"].find((s) => execSync(`docker compose logs ${s} 2>&1`).toString().includes(`/ws/docs/${doc.id}`))!;
console.log(`document is on ${holder}; stopping it while both type...`);
const statuses: string[] = [];
const stoppedAt = Date.now();
const t = setInterval(() => statuses.push(`${a.status}/${b.status}`), 100);
execSync(`docker compose stop -t 0 ${holder}`);
await sleep(3000);
typing = false;
await Promise.all(typists);
await a.whenSaved(20000); await b.whenSaved(20000);
const recoveredMs = Date.now() - stoppedAt - 3000;
clearInterval(t);
const other = holder === "app1" ? "app2" : "app1";
const moved = execSync(`docker compose logs ${other} 2>&1`).toString().includes(`/ws/docs/${doc.id}`);
const pool = new pg.Pool({ connectionString: "postgres://pairpad:pairpad@127.0.0.1:55432/pairpad" });
const { Doc } = await import("@pairpad/crdt");
const snap = await pool.query("SELECT state FROM doc_snapshots WHERE doc_id=$1", [doc.id]);
const upd = await pool.query("SELECT ops FROM doc_updates WHERE doc_id=$1 ORDER BY id", [doc.id]);
const d = Doc.fromState(0, snap.rows[0]?.state ?? []); for (const r of upd.rows) d.apply(r.ops);
await pool.end();
console.log({
  keystrokes: keys,
  wentOffline: statuses.some((s) => s.includes("offline")),
  reconnectedTo: moved ? other : "?",
  clientsEqual: a.doc!.toString() === b.doc!.toString(),
  postgresEqual: d.toString() === a.doc!.toString(),
  length: d.toString().length,
  savedWithinMsAfterTypingStopped: recoveredMs,
});
a.close(); b.close();
execSync(`docker compose start ${holder}`);
process.exit(0);
