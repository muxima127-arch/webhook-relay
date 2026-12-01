/** Minimal database interface. Implemented by pglite (local tests) and node-postgres (the server). */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}
