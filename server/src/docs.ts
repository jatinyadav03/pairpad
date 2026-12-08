import type { FastifyInstance } from "fastify";
import { Doc } from "@pairpad/crdt";
import { canEdit, LANGUAGES, type DocMeta, type RunResult } from "@pairpad/protocol";
import { requireUser } from "./auth.ts";
import type { Pool } from "./db.ts";
import type { Rooms } from "./rooms.ts";
import type { Runner } from "./runner.ts";
import { UUID, type Store } from "./store.ts";

const STARTER: Record<string, string> = {
  javascript: '// Share this page\'s URL to edit together.\nconsole.log("hello from pairpad");\n',
  typescript: 'const greet = (name: string): string => `hello, ${name}`;\nconsole.log(greet("pairpad"));\n',
  python: 'print("hello from pairpad")\n',
};

const langSchema = { type: "string", enum: [...LANGUAGES] };
const idParam = {
  type: "object",
  properties: { id: { type: "string", pattern: UUID.source }, vid: { type: "string", pattern: "^[0-9]{1,18}$" } },
};

export function docRoutes(app: FastifyInstance, db: Pool, store: Store, rooms: Rooms, runner: Runner) {
  const auth = { preHandler: requireUser };

  app.post<{ Body: { title?: string; language?: string } }>(
    "/api/docs",
    {
      ...auth,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { title: { type: "string", minLength: 1, maxLength: 120 }, language: langSchema },
        },
      },
    },
    async (req, reply) => {
      const language = req.body?.language ?? "javascript";
      const title = req.body?.title ?? "Untitled";
      const c = await db.connect();
      try {
        await c.query("BEGIN");
        const r = await c.query(
          "INSERT INTO documents (owner_id, title, language, next_client_id) VALUES ($1, $2, $3, 2) RETURNING id",
          [req.user!.id, title, language],
        );
        const id = r.rows[0].id as string;
        // Starter text written by client id 1, which is reserved for this.
        const d = new Doc(1);
        d.insert(0, STARTER[language] ?? "");
        await c.query("INSERT INTO doc_snapshots (doc_id, state) VALUES ($1, $2)", [id, JSON.stringify(d.encodeState())]);
        await c.query("INSERT INTO doc_members (doc_id, user_id) VALUES ($1, $2)", [id, req.user!.id]);
        await c.query("COMMIT");
        return reply.code(201).send({ id, title, language, linkAccess: "edit" } satisfies DocMeta);
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      } finally {
        c.release();
      }
    },
  );

  app.get("/api/docs", auth, async (req) => {
    const r = await db.query(
      `SELECT d.id, d.title, d.language, d.updated_at, m.last_opened_at, u.username AS owner
         FROM doc_members m JOIN documents d ON d.id = m.doc_id JOIN users u ON u.id = d.owner_id
        WHERE m.user_id = $1 ORDER BY m.last_opened_at DESC LIMIT 100`,
      [req.user!.id],
    );
    return r.rows;
  });

  app.get<{ Params: { id: string } }>("/api/docs/:id", { ...auth, schema: { params: idParam } }, async (req, reply) => {
    const m = await store.meta(req.params.id);
    if (!m) return reply.code(404).send({ error: "no such document" });
    return {
      id: m.id, title: m.title, language: m.language, linkAccess: m.linkAccess, isOwner: m.ownerId === req.user!.id,
    };
  });

  app.patch<{ Params: { id: string }; Body: { title?: string; language?: string; linkAccess?: "edit" | "view" } }>(
    "/api/docs/:id",
    {
      ...auth,
      schema: {
        params: idParam,
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1, maxLength: 120 },
            language: langSchema,
            linkAccess: { type: "string", enum: ["edit", "view"] },
          },
        },
      },
    },
    async (req, reply) => {
      const m = await store.meta(req.params.id);
      if (!m) return reply.code(404).send({ error: "no such document" });
      const isOwner = m.ownerId === req.user!.id;
      if (!canEdit(m, isOwner)) return reply.code(403).send({ error: "this document is view-only for you" });
      if (req.body.linkAccess && !isOwner) return reply.code(403).send({ error: "only the owner can change sharing" });
      const r = await db.query(
        `UPDATE documents SET title = COALESCE($2, title), language = COALESCE($3, language),
                link_access = COALESCE($4, link_access), updated_at = now()
          WHERE id = $1 RETURNING id, title, language, link_access`,
        [req.params.id, req.body.title ?? null, req.body.language ?? null, req.body.linkAccess ?? null],
      );
      const row = r.rows[0];
      const meta: DocMeta = { id: row.id, title: row.title, language: row.language, linkAccess: row.link_access };
      await rooms.announceDoc(meta.id, { t: "meta", meta });
      return meta;
    },
  );

  app.delete<{ Params: { id: string } }>("/api/docs/:id", { ...auth, schema: { params: idParam } }, async (req, reply) => {
    const r = await db.query("DELETE FROM documents WHERE id = $1 AND owner_id = $2", [req.params.id, req.user!.id]);
    if (r.rowCount === 0) return reply.code(404).send({ error: "not found, or you are not the owner" });
    return { ok: true };
  });

  // ------------------------------------------------------------- history

  app.get<{ Params: { id: string } }>("/api/docs/:id/versions", { ...auth, schema: { params: idParam } }, async (req) => {
    const r = await db.query(
      `SELECT v.id, v.label, v.created_at, u.username AS created_by, length(v.content) AS size
         FROM doc_versions v LEFT JOIN users u ON u.id = v.created_by
        WHERE v.doc_id = $1 ORDER BY v.id DESC LIMIT 200`,
      [req.params.id],
    );
    return r.rows;
  });

  app.post<{ Params: { id: string }; Body: { label?: string } }>(
    "/api/docs/:id/versions",
    {
      ...auth,
      schema: {
        params: idParam,
        body: { type: "object", additionalProperties: false, properties: { label: { type: "string", maxLength: 120 } } },
      },
    },
    async (req, reply) => {
      const m = await store.meta(req.params.id);
      if (!m) return reply.code(404).send({ error: "no such document" });
      if (!canEdit(m, m.ownerId === req.user!.id)) return reply.code(403).send({ error: "view only" });
      const content = await store.loadText(req.params.id);
      const label = req.body?.label?.trim() || `Saved by ${req.user!.name}`;
      const r = await db.query(
        "INSERT INTO doc_versions (doc_id, label, content, created_by) VALUES ($1, $2, $3, $4) RETURNING id, created_at",
        [req.params.id, label, content, req.user!.id],
      );
      return reply.code(201).send({ id: r.rows[0].id, label, created_at: r.rows[0].created_at });
    },
  );

  app.get<{ Params: { id: string; vid: string } }>(
    "/api/docs/:id/versions/:vid",
    { ...auth, schema: { params: idParam } },
    async (req, reply) => {
      const r = await db.query("SELECT id, label, content, created_at FROM doc_versions WHERE id = $1 AND doc_id = $2", [
        req.params.vid,
        req.params.id,
      ]);
      if (!r.rows[0]) return reply.code(404).send({ error: "no such version" });
      return r.rows[0];
    },
  );

  /**
   * Restoring is done as ordinary CRDT edits (delete what differs, insert
   * the old text), so it merges with whatever others type at that moment
   * instead of overwriting it. The current text is saved first.
   */
  app.post<{ Params: { id: string; vid: string } }>(
    "/api/docs/:id/versions/:vid/restore",
    { ...auth, schema: { params: idParam } },
    async (req, reply) => {
      const v = await db.query("SELECT label, content FROM doc_versions WHERE id = $1 AND doc_id = $2", [
        req.params.vid,
        req.params.id,
      ]);
      if (!v.rows[0]) return reply.code(404).send({ error: "no such version" });
      const m = await store.meta(req.params.id);
      if (!m || !canEdit(m, m.ownerId === req.user!.id)) return reply.code(403).send({ error: "view only" });
      const room = await rooms.open(req.params.id);
      try {
        await db.query("INSERT INTO doc_versions (doc_id, label, content, created_by) VALUES ($1, $2, $3, $4)", [
          req.params.id,
          `Before restoring "${v.rows[0].label}"`,
          room.doc.toString(),
          req.user!.id,
        ]);
        const editor = Doc.fromState(await store.allocClientId(req.params.id), room.doc.encodeState());
        const ops = editor.replaceAll(v.rows[0].content as string);
        if (ops.length) await rooms.submit(room, ops);
        return { ok: true, ops: ops.length };
      } finally {
        rooms.leave(room); // unload later if nobody is connected here
      }
    },
  );

  // ------------------------------------------------------------- run

  app.post<{ Params: { id: string } }>(
    "/api/docs/:id/run",
    { ...auth, schema: { params: idParam }, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const meta = await store.meta(req.params.id);
      if (!meta) return reply.code(404).send({ error: "no such document" });
      const code = await store.loadText(meta.id); // run what's saved, which is what everyone sees
      const runId = Math.random().toString(36).slice(2, 10);
      await rooms.announceDoc(meta.id, { t: "run-start", runId, by: req.user!.name });
      const result = { runId, by: req.user!.name, ...(await runner.run(meta.language, code)) };
      await rooms.announceDoc(meta.id, { t: "run-result", result });
      return result;
    },
  );

  // ------------------------------------------- runs done in the browser

  // With no Docker on the host, the browser of whoever pressed Run executes the code in its own
  // sandbox (web/src/runner) and uses these two calls to show the run to everyone else. The
  // server only relays: it can't verify the output, but the output is labelled with the
  // runner's name, and a person can only ever misreport their own run.
  const runLimit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };
  const browserOnly = async (id: string, reply: import("fastify").FastifyReply) => {
    if (runner.kind !== "browser") {
      await reply.code(409).send({ error: "this server runs code itself; use POST /run" });
      return null;
    }
    const meta = await store.meta(id);
    if (!meta) await reply.code(404).send({ error: "no such document" });
    return meta;
  };

  app.post<{ Params: { id: string } }>(
    "/api/docs/:id/run/start",
    { ...auth, ...runLimit, schema: { params: idParam } },
    async (req, reply) => {
      const meta = await browserOnly(req.params.id, reply);
      if (!meta) return;
      const runId = Math.random().toString(36).slice(2, 10);
      await rooms.announceDoc(meta.id, { t: "run-start", runId, by: req.user!.name });
      return { runId };
    },
  );

  const MAX_OUTPUT = 64 << 10; // same cap as the Docker sandbox
  app.post<{ Params: { id: string }; Body: Omit<RunResult, "by" | "language"> }>(
    "/api/docs/:id/run/result",
    {
      ...auth,
      ...runLimit,
      schema: {
        params: idParam,
        body: {
          type: "object",
          required: ["runId", "status", "exitCode", "stdout", "stderr", "durationMs", "truncated"],
          additionalProperties: false,
          properties: {
            runId: { type: "string", pattern: "^[a-z0-9]{1,16}$" },
            status: { type: "string", enum: ["ok", "error", "timeout"] },
            exitCode: { type: ["integer", "null"] },
            stdout: { type: "string", maxLength: MAX_OUTPUT },
            stderr: { type: "string", maxLength: MAX_OUTPUT },
            durationMs: { type: "integer", minimum: 0, maximum: 600_000 },
            truncated: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      const meta = await browserOnly(req.params.id, reply);
      if (!meta) return;
      const result: RunResult = { ...req.body, by: req.user!.name, language: meta.language };
      await rooms.announceDoc(meta.id, { t: "run-result", result });
      return result;
    },
  );
}
