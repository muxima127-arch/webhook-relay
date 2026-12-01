import type { Db } from "../src/db/types.js";

export async function resetTables(db: Db): Promise<void> {
  await db.query("DELETE FROM deliveries");
  await db.query("DELETE FROM events");
}

export function fakeClock(startIso = "2026-01-01T00:00:00.000Z") {
  let t = new Date(startIso).getTime();
  return {
    now: () => new Date(t),
    advance: (ms: number) => {
      t += ms;
    },
  };
}
