import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Store } from "../src/store.ts";
import { connect, eventually, freshDatabase, newDoc, newUser, randomKeystroke, rng } from "./helpers.ts";

// The real server binary in a child process, killed with SIGKILL (no
// graceful shutdown, no compaction, sockets just vanish) while two people
// type. The server only acks an edit after Postgres has COMMITted it, and
// clients resend whatever wasn't acked, so the database must end up with
// EXACTLY the text both clients have.

const root = fileURLToPath(new URL("..", import.meta.url));
let pool: pg.Pool;
let dbUrl: string;
let proc: ChildProcess | null = null;
let port = 0;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

async function startProc() {
  proc = spawn(process.execPath, ["dist/main.js"], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1", DATABASE_URL: dbUrl, REDIS_URL: "", RUNNER: "off",
      JWT_SECRET: "e2e-secret-e2e-secret-e2e-secret-e2e", AUTH_RATE_LIMIT: "1000", COMPACT_EVERY: "50",
    },
    stdio: "ignore",
  });
  await eventually(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
    } catch {
      return false;
    }
  }, 10_000, "server start");
}

function kill9() {
  proc?.kill("SIGKILL");
  proc = null;
}

beforeAll(async () => {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
  ({ pool, url: dbUrl } = await freshDatabase("pairpad_test_e2e"));
  port = await freePort();
  await startProc();
}, 60_000);
afterAll(async () => {
  kill9();
  await pool?.end();
});

it("no acknowledged edit is lost across kill -9 restarts", async () => {
  const server = { url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}` };
  const alice = await newUser(server);
  const bob = await newUser(server);
  const id = await newDoc(server, alice);
  const a = await connect(server, alice, id, { batchMs: 5 });
  const b = await connect(server, bob, id, { batchMs: 5 });

  let typing = true;
  let keystrokes = 0;
  const typist = (c: typeof a, seed: number) =>
    (async () => {
      const r = rng(seed);
      while (typing) {
        randomKeystroke(c, r);
        keystrokes++;
        await new Promise((res) => setTimeout(res, 2));
      }
    })();
  const typists = [typist(a, 1), typist(b, 2)];

  let kills = 0;
  for (; kills < 8; kills++) {
    await new Promise((res) => setTimeout(res, 300 + Math.random() * 400));
    kill9();
    await new Promise((res) => setTimeout(res, 100 + Math.random() * 300));
    await startProc();
  }
  typing = false;
  await Promise.all(typists);
  await a.whenSaved(20_000);
  await b.whenSaved(20_000);
  await eventually(() => a.doc!.toString() === b.doc!.toString(), 10_000, "convergence");
  const stored = await new Store(pool).loadText(id);
  expect(stored).toBe(a.doc!.toString());
  console.log(`${keystrokes} keystrokes, ${kills} kill -9 restarts, final text ${stored.length} chars: identical on both clients and in Postgres`);
  a.close();
  b.close();
}, 90_000);
