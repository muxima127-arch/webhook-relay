import type { Db } from "./types.js";

/** In-process real PostgreSQL (WASM). Used by unit tests and the demo. */
export async function createPgliteDb(): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite();
  await pg.waitReady;
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pg.query<T>(sql, params);
      return { rows: res.rows };
    },
    close: () => pg.close(),
  };
}

/** node-postgres pool. Used by the server and the CI integration tests. */
export async function createNodePgDb(connectionString: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString });
  // An idle client can emit 'error' (e.g. the server restarts); without a listener Node would crash.
  pool.on("error", (err: Error) => {
    console.error(`postgres pool error: ${err.message}`);
  });
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return { rows: res.rows as T[] };
    },
    close: () => pool.end(),
  };
}
