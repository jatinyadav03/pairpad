import { Doc, type Op } from "@pairpad/crdt";
import type { DocMeta } from "@pairpad/protocol";
import type { Pool } from "./db.ts";

// All document persistence. The state of a document in the database is:
//   doc_snapshots.state  +  every row in doc_updates for that document.
// Both are lists of CRDT ops; applying them in any order gives the same text.

export class Store {
  constructor(readonly db: Pool) {}

  async meta(docId: string): Promise<(DocMeta & { ownerId: number }) | null> {
    if (!UUID.test(docId)) return null;
    const r = await this.db.query("SELECT id, title, language, link_access, owner_id FROM documents WHERE id = $1", [
      docId,
    ]);
    const row = r.rows[0];
    return row
      ? { id: row.id, title: row.title, language: row.language, linkAccess: row.link_access, ownerId: Number(row.owner_id) }
      : null;
  }

  /**
   * All ops needed to rebuild a document. Runs in one REPEATABLE READ
   * transaction so a concurrent compaction (which replaces the snapshot and
   * deletes the rows it folded) is seen either entirely or not at all.
   */
  async loadOps(docId: string): Promise<Op[]> {
    const c = await this.db.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const snap = await c.query("SELECT state FROM doc_snapshots WHERE doc_id = $1", [docId]);
      const upd = await c.query("SELECT ops FROM doc_updates WHERE doc_id = $1 ORDER BY id", [docId]);
      await c.query("COMMIT");
      const ops: Op[] = snap.rows[0] ? [...(snap.rows[0].state as Op[])] : [];
      for (const row of upd.rows) ops.push(...(row.ops as Op[]));
      return ops;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async loadText(docId: string): Promise<string> {
    return Doc.fromState(0, await this.loadOps(docId)).toString();
  }

  /**
   * Durably appends one batch of ops; resolves after COMMIT.
   *
   * Group commit: while one INSERT is in flight, new appends (from any
   * document) queue up, and the next INSERT writes all of them in one
   * statement and one commit. Under light load that's one row per INSERT,
   * as before; under heavy load the number of commits per second stays low
   * while rows per commit grow. Measured: one INSERT per edit saturated
   * Postgres at ~4,000 edits/s on a laptop (see README).
   */
  append(docId: string, ops: Op[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.pending.push({ docId, ops: JSON.stringify(ops), resolve, reject });
      if (!this.flushing) void this.flushLoop();
    });
  }

  private pending: { docId: string; ops: string; resolve: () => void; reject: (e: unknown) => void }[] = [];
  private flushing = false;
  readonly appendStats = { rows: 0, commits: 0 };

  private async flushLoop() {
    this.flushing = true;
    try {
      while (this.pending.length > 0) {
        const batch = this.pending.splice(0, 2000);
        try {
          await this.db.query(
            "INSERT INTO doc_updates (doc_id, ops) SELECT * FROM unnest($1::uuid[], $2::jsonb[])",
            [batch.map((b) => b.docId), batch.map((b) => b.ops)],
          );
          this.appendStats.rows += batch.length;
          this.appendStats.commits++;
          for (const b of batch) b.resolve();
        } catch (e) {
          // Nobody in the batch is acknowledged; their clients resend.
          for (const b of batch) b.reject(e);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** A new CRDT client id, unique within the document. */
  async allocClientId(docId: string): Promise<number> {
    const r = await this.db.query(
      "UPDATE documents SET next_client_id = next_client_id + 1 WHERE id = $1 RETURNING next_client_id - 1 AS id",
      [docId],
    );
    if (!r.rows[0]) throw new Error("document not found");
    return r.rows[0].id as number;
  }

  /**
   * Folds the update log into the snapshot. Built from the database, not
   * from any server's memory, so it contains exactly what is durable.
   * Returns the number of rows folded, or -1 if another server is already
   * compacting this document.
   */
  async compact(docId: string): Promise<number> {
    const c = await this.db.connect();
    try {
      await c.query("BEGIN");
      // One compactor per document across all servers; others skip.
      const lock = await c.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [docId]);
      if (!lock.rows[0].ok) {
        await c.query("ROLLBACK");
        return -1;
      }
      const snap = await c.query("SELECT state, folded_updates FROM doc_snapshots WHERE doc_id = $1", [docId]);
      const upd = await c.query("SELECT id, ops FROM doc_updates WHERE doc_id = $1 ORDER BY id", [docId]);
      if (upd.rows.length === 0) {
        await c.query("ROLLBACK");
        return 0;
      }
      const doc = new Doc(0);
      if (snap.rows[0]) doc.apply(snap.rows[0].state as Op[]);
      for (const row of upd.rows) doc.apply(row.ops as Op[]);
      const state = doc.encodeState();
      const ids = upd.rows.map((r) => r.id as string);
      await c.query(
        `INSERT INTO doc_snapshots (doc_id, state, folded_updates) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id) DO UPDATE SET state = $2,
           folded_updates = doc_snapshots.folded_updates + $3, updated_at = now()`,
        [docId, JSON.stringify(state), ids.length],
      );
      // Delete exactly the rows folded above; rows committed meanwhile stay.
      await c.query("DELETE FROM doc_updates WHERE id = ANY($1::bigint[])", [ids]);
      await c.query("UPDATE documents SET updated_at = now() WHERE id = $1", [docId]);
      await c.query("COMMIT");
      return ids.length;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async touchMember(docId: string, userId: number): Promise<void> {
    await this.db.query(
      `INSERT INTO doc_members (doc_id, user_id) VALUES ($1, $2)
       ON CONFLICT (doc_id, user_id) DO UPDATE SET last_opened_at = now()`,
      [docId, userId],
    );
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
