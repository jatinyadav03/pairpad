import type { AddressInfo } from "node:net";
import pg from "pg";
import WebSocket from "ws";
import { SyncClient, type SocketLike, type SyncOptions } from "@pairpad/client";
import { buildApp } from "../src/app.ts";
import { LocalBus, LocalHub, RedisBus, type Bus } from "../src/bus.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { createPool, migrate } from "../src/db.ts";
import { disabledRunner, type Runner } from "../src/runner.ts";

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? "postgres://pairpad:pairpad@127.0.0.1:55432/pairpad";
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:56379";

/** Creates an empty database for this test file and runs the migrations. */
export async function freshDatabase(name: string) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]+$/, `/${name}`);
  const pool = createPool(url);
  await migrate(pool);
  return { url, pool };
}

export interface TestServer {
  url: string;
  wsUrl: string;
  cfg: Config;
  app: Awaited<ReturnType<typeof buildApp>>["app"];
  rooms: Awaited<ReturnType<typeof buildApp>>["rooms"];
  bus: Bus;
  close(): Promise<void>;
}

export async function startServer(opts: {
  pool: pg.Pool;
  bus?: "local" | "redis";
  hub?: LocalHub;
  instance?: string;
  env?: Record<string, string>;
  runner?: Runner;
}): Promise<TestServer> {
  const instance = opts.instance ?? Math.random().toString(36).slice(2, 8);
  const cfg = loadConfig({ JWT_SECRET: "test-secret-test-secret-test-secret", INSTANCE_ID: instance, ...opts.env });
  const bus: Bus =
    opts.bus === "redis" ? new RedisBus(REDIS_URL, instance) : new LocalBus(opts.hub ?? new LocalHub(), instance);
  const built = await buildApp({ cfg, db: opts.pool, bus, runner: opts.runner ?? disabledRunner, idleMs: 50, logger: false });
  await built.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (built.app.server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}`,
    cfg,
    app: built.app,
    rooms: built.rooms,
    bus,
    async close() {
      await built.app.close();
      await bus.close();
    },
  };
}

export interface TestUser {
  id: number;
  name: string;
  cookie: string;
}

let userSeq = 0;
export async function newUser(server: { url: string }, name = `user${Date.now() % 1e6}_${userSeq++}`): Promise<TestUser> {
  const res = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: name, password: "correct horse battery" }),
  });
  if (res.status !== 201) throw new Error(`register: ${res.status} ${await res.text()}`);
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  const body = (await res.json()) as { id: number; name: string };
  return { ...body, cookie };
}

export async function api<T = any>(
  server: { url: string },
  user: TestUser | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(server.url + path, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(user ? { cookie: user.cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

export async function newDoc(server: { url: string }, user: TestUser, language = "javascript"): Promise<string> {
  const r = await api<{ id: string }>(server, user, "POST", "/api/docs", { title: "t", language });
  if (r.status !== 201) throw new Error(`create doc: ${r.status}`);
  return r.body.id;
}

/** A SyncClient for `user` connected to `docId` on `server`; resolves once loaded. */
export async function connect(
  server: { wsUrl: string },
  user: TestUser,
  docId: string,
  extra: Partial<SyncOptions> = {},
): Promise<SyncClient> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("connect timed out")), 5000);
    const client = new SyncClient({
      url: `${server.wsUrl}/ws/docs/${docId}`,
      createSocket: (url) => new WebSocket(url, { headers: { cookie: user.cookie } }) as unknown as SocketLike,
      ...extra,
      onReady: (doc) => {
        clearTimeout(timer);
        extra.onReady?.(doc);
        resolve(client);
      },
      onFatal: (code, reason) => {
        clearTimeout(timer);
        extra.onFatal?.(code, reason);
        reject(new Error(`fatal ${code} ${reason}`));
      },
    });
  });
}

export async function eventually(pred: () => boolean | Promise<boolean>, timeoutMs = 5000, what = "condition") {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Seeded PRNG for reproducible random typing. */
export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}

/** One random keystroke (insert a char or backspace) at a random position. */
export function randomKeystroke(c: SyncClient, r: ReturnType<typeof rng>) {
  const doc = c.doc!;
  if (doc.length > 0 && r.next() < 0.3) c.delete(r.int(doc.length), 1);
  else c.insert(r.int(doc.length + 1), "abcdefghij \n"[r.int(12)]!);
}
