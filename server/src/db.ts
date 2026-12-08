import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type Pool = pg.Pool;

export function createPool(url: string): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 20 });
}

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));

/**
 * Applies migrations/*.sql in name order, each once, in a transaction.
 * An advisory lock makes concurrent startups (two instances) safe.
 */
export async function migrate(pool: pg.Pool, dir = MIGRATIONS): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(726173)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name as string));
    const applied: string[] = [];
    for (const name of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      const sql = await readFile(dir + name, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
        applied.push(name);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${name} failed: ${(e as Error).message}`);
      }
    }
    return applied;
  } finally {
    await client.query("SELECT pg_advisory_unlock(726173)").catch(() => {});
    client.release();
  }
}
