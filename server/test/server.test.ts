import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type pg from "pg";
import { Store } from "../src/store.ts";
import { LocalHub } from "../src/bus.ts";
import {
  api, connect, eventually, freshDatabase, newDoc, newUser, randomKeystroke, rng, startServer, type TestServer,
} from "./helpers.ts";

let pool: pg.Pool;
let server: TestServer;

beforeAll(async () => {
  ({ pool } = await freshDatabase("pairpad_test_server"));
  server = await startServer({ pool, env: { COMPACT_EVERY: "20", AUTH_RATE_LIMIT: "1000" } });
});
afterAll(async () => {
  await server?.close();
  await pool?.end();
});

describe("auth", () => {
  it("registers, logs in, rejects bad passwords and duplicate names", async () => {
    const u = await newUser(server, "alice_auth");
    expect((await api(server, u, "GET", "/api/auth/me")).body.name).toBe("alice_auth");
    expect((await api(server, null, "GET", "/api/auth/me")).status).toBe(401);
    const dup = await api(server, null, "POST", "/api/auth/register", { username: "alice_auth", password: "whatever123" });
    expect(dup.status).toBe(409);
    const bad = await api(server, null, "POST", "/api/auth/login", { username: "alice_auth", password: "wrong-password" });
    expect(bad.status).toBe(401);
    const ok = await api(server, null, "POST", "/api/auth/login", { username: "ALICE_auth", password: "correct horse battery" });
    expect(ok.status).toBe(200);
    const short = await api(server, null, "POST", "/api/auth/register", { username: "bob_auth", password: "short" });
    expect(short.status).toBe(400);
  });

  it("rate-limits login attempts per IP", async () => {
    const s = await startServer({ pool, env: { AUTH_RATE_LIMIT: "3" } });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) {
        codes.push((await api(s, null, "POST", "/api/auth/login", { username: "nobody", password: "guess-number-" + i })).status);
      }
      expect(codes).toEqual([401, 401, 401, 429, 429]);
    } finally {
      await s.close();
    }
  });

  it("stores only a salted scrypt hash", async () => {
    const r = await pool.query("SELECT password_hash FROM users WHERE username = 'alice_auth'");
    expect(r.rows[0].password_hash).toMatch(/^scrypt\$/);
    expect(r.rows[0].password_hash).not.toContain("correct horse");
  });
});

describe("websocket access control", () => {
  const status = (url: string, headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => {
        ws.close();
        resolve(101);
      });
    });

  it("rejects missing session, foreign origin and unknown documents before upgrading", async () => {
    const u = await newUser(server);
    const id = await newDoc(server, u);
    const url = `${server.wsUrl}/ws/docs/${id}`;
    expect(await status(url, {})).toBe(401);
    expect(await status(url, { cookie: u.cookie, origin: "https://evil.example" })).toBe(403);
    expect(await status(`${server.wsUrl}/ws/docs/00000000-0000-0000-0000-000000000000`, { cookie: u.cookie })).toBe(404);
    expect(await status(url, { cookie: u.cookie, origin: "http://localhost:5173" })).toBe(101);
  });

  it("closes a connection that sends ops under someone else's client id", async () => {
    const u = await newUser(server);
    const id = await newDoc(server, u);
    let closed = 0;
    const c = await connect(server, u, id);
    const ws = new WebSocket(`${server.wsUrl}/ws/docs/${id}`, { headers: { cookie: u.cookie } });
    await new Promise((r) => ws.on("open", r));
    ws.on("close", (code) => (closed = code));
    ws.send(JSON.stringify({ t: "hello" }));
    await new Promise((r) => ws.once("message", r));
    // Forge an insert claiming to be the other client.
    ws.send(JSON.stringify({ t: "update", ref: 1, ops: [{ t: "i", id: [c.doc!.clientId, 999], o: null, s: "x" }] }));
    await eventually(() => closed !== 0);
    expect(closed).toBe(4400);
    c.close();
  });
});

describe("collaborative editing", () => {
  it("two people typing at once converge, and the result is durable", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice);
    const a = await connect(server, alice, id);
    const b = await connect(server, bob, id);
    const r = rng(7);
    for (let i = 0; i < 400; i++) {
      randomKeystroke(i % 2 ? a : b, r);
      if (i % 25 === 0) await new Promise((res) => setTimeout(res, 2)); // let messages interleave
    }
    await a.whenSaved();
    await b.whenSaved();
    await eventually(() => a.doc!.toString() === b.doc!.toString(), 5000, "convergence");
    expect(await new Store(pool).loadText(id)).toBe(a.doc!.toString());
    a.close();
    b.close();
  });

  it("sees other people's presence and cursors", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice);
    const a = await connect(server, alice, id);
    const b = await connect(server, bob, id);
    await eventually(() => a.peers.size === 1 && b.peers.size === 1, 2000, "presence");
    expect([...a.peers.values()][0]!.user.name).toBe(bob.name);
    b.setCursor({ anchor: 3, head: 5 });
    await eventually(() => [...a.peers.values()][0]?.cursor !== null, 2000, "cursor");
    const cur = [...a.peers.values()][0]!.cursor!;
    expect([a.doc!.absPos(cur.anchor), a.doc!.absPos(cur.head)]).toEqual([3, 5]);
    b.close();
    await eventually(() => a.peers.size === 0, 2000, "leave");
    a.close();
  });

  it("an edit made while disconnected is sent after reconnecting, exactly once", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice);
    const a = await connect(server, alice, id);
    const b = await connect(server, bob, id);
    const r = rng(11);
    for (let round = 0; round < 5; round++) {
      a.dropConnection(); // edits below are made while offline
      for (let i = 0; i < 30; i++) {
        randomKeystroke(a, r);
        randomKeystroke(b, r);
      }
      await a.whenSaved(); // waits for reconnect + resend
      await b.whenSaved();
    }
    await eventually(() => a.doc!.toString() === b.doc!.toString(), 5000, "convergence");
    expect(await new Store(pool).loadText(id)).toBe(a.doc!.toString());
    a.close();
    b.close();
  });

  it("an edit whose database write fails is not acknowledged, and is resent", async () => {
    // Deterministic version of the kill -9 test's guarantee: ack only after
    // COMMIT. Make one append fail (as if the server died mid-write).
    const u = await newUser(server);
    const id = await newDoc(server, u);
    const a = await connect(server, u, id);
    const realAppend = Store.prototype.append;
    let failures = 0;
    Store.prototype.append = async function (docId, ops) {
      if (failures++ === 0) throw new Error("simulated crash before COMMIT");
      return realAppend.call(this, docId, ops);
    };
    try {
      a.insert(0, "must not be lost ");
      await a.whenSaved(); // first attempt fails -> no ack -> reconnect -> resend succeeds
    } finally {
      Store.prototype.append = realAppend;
    }
    expect(failures).toBeGreaterThanOrEqual(2);
    expect(await new Store(pool).loadText(id)).toBe(a.doc!.toString());
    expect(a.doc!.toString().startsWith("must not be lost ")).toBe(true);
    a.close();
  });

  it("compacts the update log without changing the document", async () => {
    const u = await newUser(server);
    const id = await newDoc(server, u);
    const a = await connect(server, u, id, { batchMs: 0 });
    for (let i = 0; i < 100; i++) {
      a.insert(a.doc!.length, `line ${i}\n`);
      await a.whenSaved();
    }
    a.close();
    // COMPACT_EVERY=20 and compaction on unload: the log is folded.
    await eventually(async () => {
      const n = await pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [id]);
      return n.rows[0].n < 20;
    }, 5000, "compaction");
    const snap = await pool.query("SELECT folded_updates FROM doc_snapshots WHERE doc_id = $1", [id]);
    expect(Number(snap.rows[0].folded_updates)).toBeGreaterThanOrEqual(80);
    expect(await new Store(pool).loadText(id)).toBe(a.doc!.toString());
  });

  it("compaction racing with writes never loses an update", async () => {
    // Many concurrent appends while compacting in a loop: every op must
    // survive (this is what deleting exactly the folded rows guarantees).
    const u = await newUser(server);
    const id = await newDoc(server, u);
    const store = new Store(pool);
    const { Doc } = await import("@pairpad/crdt");
    const writers = Array.from({ length: 8 }, (_, w) => new Doc(100 + w));
    let stop = false;
    const compactor = (async () => {
      while (!stop) await store.compact(id);
    })();
    await Promise.all(
      writers.map(async (d) => {
        for (let i = 0; i < 40; i++) await store.append(id, [d.insert(d.length, "x")!]);
      }),
    );
    stop = true;
    await compactor;
    const text = await store.loadText(id);
    expect(text.length - "// Share this page's URL to edit together.\nconsole.log(\"hello from pairpad\");\n".length).toBe(8 * 40);
  });
});

describe("view-only links", () => {
  it("the server enforces view-only: edits, renames, versions and sharing changes are refused", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice);
    expect((await api(server, bob, "PATCH", `/api/docs/${id}`, { linkAccess: "view" })).status).toBe(403); // not owner
    expect((await api(server, alice, "PATCH", `/api/docs/${id}`, { linkAccess: "view" })).body.linkAccess).toBe("view");

    const b = await connect(server, bob, id);
    expect(b.canEdit).toBe(false);
    expect((await api(server, bob, "PATCH", `/api/docs/${id}`, { title: "hijacked" })).status).toBe(403);
    expect((await api(server, bob, "POST", `/api/docs/${id}/versions`, { label: "x" })).status).toBe(403);

    // A modified client that ignores canEdit and sends an edit anyway is cut off.
    let closed = 0;
    const ws = new WebSocket(`${server.wsUrl}/ws/docs/${id}`, { headers: { cookie: bob.cookie } });
    await new Promise((r) => ws.on("open", r));
    ws.on("close", (code) => (closed = code));
    ws.send(JSON.stringify({ t: "hello" }));
    const init = JSON.parse(String(await new Promise((r) => ws.once("message", r))));
    ws.send(JSON.stringify({ t: "update", ref: 1, ops: [{ t: "i", id: [init.clientId, 999], o: null, s: "x" }] }));
    await eventually(() => closed !== 0);
    expect(closed).toBe(4403);

    const a = await connect(server, alice, id); // the owner can still edit
    expect(a.canEdit).toBe(true);
    a.insert(0, "owner edit ");
    await a.whenSaved();
    await eventually(() => b.doc!.toString() === a.doc!.toString(), 2000, "viewer sees owner's edit");
    expect(await new Store(pool).loadText(id)).not.toContain("x");
    a.close();
    b.close();
  });

  it("switching to view-only while someone types: their rejected edits are dropped and they resync", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice);
    const a = await connect(server, alice, id);
    let resets = 0;
    const b = await connect(server, bob, id, { onReset: () => resets++ });
    let typing = true;
    const typist = (async () => {
      const r = rng(21);
      while (typing) { // ignores canEdit, like a client that hasn't heard about the switch yet
        randomKeystroke(b, r);
        await new Promise((res) => setTimeout(res, 2));
      }
    })();
    await new Promise((res) => setTimeout(res, 100));
    await api(server, alice, "PATCH", `/api/docs/${id}`, { linkAccess: "view" });
    await new Promise((res) => setTimeout(res, 150)); // keeps typing after the switch
    typing = false;
    await typist;
    await eventually(() => b.saved && b.status === "online", 5000, "bob resynced");
    await eventually(() => b.doc!.toString() === a.doc!.toString(), 3000, "convergence");
    expect(await new Store(pool).loadText(id)).toBe(b.doc!.toString());
    expect(b.canEdit).toBe(false);
    expect(resets).toBeGreaterThanOrEqual(1); // the rejected edits were dropped, not resent forever
    a.close();
    b.close();
  });
});

describe("history", () => {
  it("restores an old version as edits that merge with concurrent typing", async () => {
    const u = await newUser(server);
    const id = await newDoc(server, u);
    const a = await connect(server, u, id);
    a.delete(0, a.doc!.length);
    a.insert(0, "version one\n");
    await a.whenSaved();
    const v = await api(server, u, "POST", `/api/docs/${id}/versions`, { label: "v1" });
    expect(v.status).toBe(201);
    a.delete(0, a.doc!.length);
    a.insert(0, "totally different\n");
    await a.whenSaved();
    const r = await api(server, u, "POST", `/api/docs/${id}/versions/${v.body.id}/restore`);
    expect(r.status).toBe(200);
    await eventually(() => a.doc!.toString() === "version one\n", 3000, "restore to reach the client");
    const list = await api<any[]>(server, u, "GET", `/api/docs/${id}/versions`);
    expect(list.body.map((x) => x.label)).toEqual(['Before restoring "v1"', "v1"]);
    a.close();
  });
});

describe("documents", () => {
  it("lists opened documents; only the owner can delete; renames reach editors", async () => {
    const alice = await newUser(server);
    const bob = await newUser(server);
    const id = await newDoc(server, alice, "python");
    const b = await connect(server, bob, id);
    let title = "";
    b.close();
    const b2 = await connect(server, bob, id, { onMeta: (m) => (title = m.title) });
    expect((await api<any[]>(server, bob, "GET", "/api/docs")).body.map((d) => d.id)).toContain(id);
    await api(server, alice, "PATCH", `/api/docs/${id}`, { title: "renamed" });
    await eventually(() => title === "renamed", 2000, "rename");
    expect((await api(server, bob, "DELETE", `/api/docs/${id}`)).status).toBe(404);
    expect((await api(server, alice, "DELETE", `/api/docs/${id}`)).status).toBe(200);
    b2.close();
  });
});

describe("run", () => {
  it("runs the saved code and shows the output to everyone in the document", async () => {
    const seen: string[] = [];
    const s = await startServer({
      pool,
      env: { AUTH_RATE_LIMIT: "1000" },
      runner: {
        kind: "docker",
        async run(language, code) {
          seen.push(code);
          return { language, status: "ok", exitCode: 0, stdout: "42\n", stderr: "", durationMs: 5, truncated: false };
        },
      },
    });
    try {
      const alice = await newUser(s);
      const bob = await newUser(s);
      const id = await newDoc(s, alice);
      const a = await connect(s, alice, id);
      let bobSaw: string | null = null;
      const b = await connect(s, bob, id, { onRunResult: (r) => (bobSaw = `${r.by}: ${r.stdout}`) });
      a.delete(0, a.doc!.length);
      a.insert(0, "console.log(6 * 7)");
      await a.whenSaved();
      const r = await api(s, alice, "POST", `/api/docs/${id}/run`);
      expect(r.body).toMatchObject({ status: "ok", stdout: "42\n", by: alice.name });
      expect(seen).toEqual(["console.log(6 * 7)"]);
      await eventually(() => bobSaw !== null, 2000, "run result broadcast");
      expect(bobSaw).toBe(`${alice.name}: 42\n`);
      a.close();
      b.close();
    } finally {
      await s.close();
    }
  });
});

describe("browser runs", () => {
  it("relays a run done in the browser to everyone, and validates it", async () => {
    const s = await startServer({ pool, env: { AUTH_RATE_LIMIT: "1000" } }); // no Docker: browser mode
    try {
      expect((await api(s, null, "GET", "/api/config")).body).toEqual({ runner: "browser" });
      const alice = await newUser(s);
      const bob = await newUser(s);
      const id = await newDoc(s, alice, "python");
      const events: string[] = [];
      const b = await connect(s, bob, id, {
        onRunStart: (_runId, by) => events.push(`start ${by}`),
        onRunResult: (r) => events.push(`result ${r.by} ${r.language} ${r.status} ${r.stdout}`),
      });
      const start = await api(s, alice, "POST", `/api/docs/${id}/run/start`);
      expect(start.status).toBe(200);
      const runId = (start.body as { runId: string }).runId;
      const result = { runId, status: "ok", exitCode: 0, stdout: "42\n", stderr: "", durationMs: 7, truncated: false };
      const r = await api(s, alice, "POST", `/api/docs/${id}/run/result`, result);
      // The name and language come from the server, not the request.
      expect(r.body).toMatchObject({ by: alice.name, language: "python", stdout: "42\n" });
      await eventually(() => events.length === 2, 2000, "start and result broadcast");
      expect(events).toEqual([`start ${alice.name}`, `result ${alice.name} python ok 42\n`]);

      const bad = (body: object) => api(s, alice, "POST", `/api/docs/${id}/run/result`, { ...result, ...body });
      expect((await bad({ stdout: "x".repeat((64 << 10) + 1) })).status).toBe(400);
      expect((await bad({ status: "unavailable" })).status).toBe(400);
      // A forged name is dropped; the run is always labelled with the caller's own name.
      expect((await bad({ by: "someone else" })).body).toMatchObject({ by: alice.name });
      expect((await api(s, null, "POST", `/api/docs/${id}/run/start`)).status).toBe(401);
      b.close();
    } finally {
      await s.close();
    }
  });

  it("refuses browser-run relays when the server runs code itself", async () => {
    const s = await startServer({
      pool,
      env: { AUTH_RATE_LIMIT: "1000" },
      runner: { kind: "docker", run: async (language) => ({ language, status: "ok", exitCode: 0, stdout: "", stderr: "", durationMs: 0, truncated: false }) },
    });
    try {
      expect((await api(s, null, "GET", "/api/config")).body).toEqual({ runner: "docker" });
      const alice = await newUser(s);
      const id = await newDoc(s, alice);
      expect((await api(s, alice, "POST", `/api/docs/${id}/run/start`)).status).toBe(409);
    } finally {
      await s.close();
    }
  });
});

describe("several server instances", () => {
  it("people on different instances edit together (in-process bus)", async () => {
    const hub = new LocalHub();
    const env = { AUTH_RATE_LIMIT: "1000" };
    const s1 = await startServer({ pool, hub, instance: "one", env });
    const s2 = await startServer({ pool, hub, instance: "two", env });
    try {
      const alice = await newUser(s1);
      const bob = await newUser(s2);
      const id = await newDoc(s1, alice);
      const a = await connect(s1, alice, id);
      const b = await connect(s2, bob, id);
      const r = rng(3);
      for (let i = 0; i < 200; i++) randomKeystroke(i % 2 ? a : b, r);
      await a.whenSaved();
      await b.whenSaved();
      await eventually(() => a.doc!.toString() === b.doc!.toString(), 5000, "convergence");
      await eventually(() => a.peers.size === 1 && b.peers.size === 1, 2000, "cross-instance presence");
      a.close();
      b.close();
    } finally {
      await s1.close();
      await s2.close();
    }
  });
});
