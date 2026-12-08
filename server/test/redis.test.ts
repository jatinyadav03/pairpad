import { Redis } from "ioredis";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "../src/store.ts";
import {
  connect, eventually, freshDatabase, newDoc, newUser, randomKeystroke, REDIS_URL, rng, startServer, type TestServer,
} from "./helpers.ts";

// Two real server instances talking through a real Redis.

let pool: pg.Pool;
let s1: TestServer, s2: TestServer;
const env = { AUTH_RATE_LIMIT: "1000" };

beforeAll(async () => {
  ({ pool } = await freshDatabase("pairpad_test_redis"));
  s1 = await startServer({ pool, bus: "redis", instance: "r1", env });
  s2 = await startServer({ pool, bus: "redis", instance: "r2", env });
});
afterAll(async () => {
  await s1?.close();
  await s2?.close();
  await pool?.end();
});

describe("Redis pub/sub between instances", () => {
  it("three people on two instances converge, with presence across instances", async () => {
    const [alice, bob, carol] = [await newUser(s1), await newUser(s2), await newUser(s2)];
    const id = await newDoc(s1, alice);
    const a = await connect(s1, alice, id);
    const b = await connect(s2, bob, id);
    const c = await connect(s2, carol, id);
    const r = rng(5);
    const all = [a, b, c];
    for (let i = 0; i < 600; i++) {
      randomKeystroke(all[i % 3]!, r);
      if (i % 50 === 0) await new Promise((res) => setTimeout(res, 3));
    }
    for (const x of all) await x.whenSaved();
    await eventually(() => all.every((x) => x.doc!.toString() === a.doc!.toString()), 5000, "convergence");
    await eventually(() => all.every((x) => x.peers.size === 2), 3000, "presence");
    expect(await new Store(pool).loadText(id)).toBe(a.doc!.toString());
    for (const x of all) x.close();
  });

  it("a joiner on another instance gets edits made while it was loading", async () => {
    // Exercises subscribe-then-load: alice keeps typing on s1 while bob's
    // instance s2 opens the document for the first time.
    const alice = await newUser(s1);
    const bob = await newUser(s2);
    const id = await newDoc(s1, alice);
    const a = await connect(s1, alice, id, { batchMs: 0 });
    let typing = true;
    const typer = (async () => {
      const r = rng(9);
      while (typing) {
        randomKeystroke(a, r);
        await new Promise((res) => setTimeout(res, 1));
      }
    })();
    await new Promise((res) => setTimeout(res, 30));
    const b = await connect(s2, bob, id);
    await new Promise((res) => setTimeout(res, 100));
    typing = false;
    await typer;
    await a.whenSaved();
    await eventually(() => a.doc!.toString() === b.doc!.toString(), 5000, "convergence");
    a.close();
    b.close();
  });

  it("recovers edits lost while the pub/sub connection was down", async () => {
    // Redis pub/sub is at-most-once: kill the subscriber connections and
    // whatever is published until they reconnect is gone. The instance must
    // notice the reconnect and resync from Postgres.
    const alice = await newUser(s1);
    const bob = await newUser(s2);
    const id = await newDoc(s1, alice);
    const a = await connect(s1, alice, id, { batchMs: 0 });
    const b = await connect(s2, bob, id);
    const admin = new Redis(REDIS_URL);
    const resyncsBefore = s2.rooms.stats.resyncs;
    await admin.call("CLIENT", "KILL", "TYPE", "pubsub");
    const r = rng(13);
    for (let i = 0; i < 50; i++) {
      randomKeystroke(a, r); // published while s2 is reconnecting: lost
      await a.whenSaved();
    }
    await eventually(() => s2.rooms.stats.resyncs > resyncsBefore, 5000, "resync");
    await eventually(() => a.doc!.toString() === b.doc!.toString(), 5000, "convergence after resync");
    await admin.quit();
    a.close();
    b.close();
  });
});
