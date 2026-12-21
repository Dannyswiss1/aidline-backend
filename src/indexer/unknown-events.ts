import { pathToFileURL } from 'node:url';

import { loadConfig } from '../config.js';
import { createPool, type Db } from '../db/pool.js';

export interface UnknownEventCount {
  topic: string;
  count: number;
}

/** Unknown events grouped by their first topic, so operators can see which decoder is missing. */
export async function countUnknownEvents(db: Db): Promise<UnknownEventCount[]> {
  const { rows } = await db.query<{ topic: string; count: string }>(
    `SELECT COALESCE(payload->'topic'->>0, '(none)') AS topic, count(*) AS count
     FROM indexed_events
     WHERE event_type = 'unknown'
     GROUP BY 1
     ORDER BY count(*) DESC, 1`,
  );
  return rows.map((row) => ({ topic: row.topic, count: Number(row.count) }));
}

/** Deletes unknown events stored more than `olderThanDays` ago. Returns how many were removed. */
export async function pruneUnknownEvents(
  db: Db,
  olderThanDays: number,
  now = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - olderThanDays * 24 * 60 * 60 * 1000);
  const { rowCount } = await db.query(
    `DELETE FROM indexed_events WHERE event_type = 'unknown' AND created_at < $1`,
    [cutoff],
  );
  return rowCount ?? 0;
}

/**
 * Usage: npm run events:unknown                              (count by topic)
 *        npm run events:unknown -- --prune-older-than-days 30 (also delete old unknown events)
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL);
  try {
    const flag = process.argv.indexOf('--prune-older-than-days');
    if (flag !== -1) {
      const days = Number(process.argv[flag + 1]);
      if (!Number.isFinite(days) || days < 0)
        throw new Error('--prune-older-than-days needs a number of days');
      console.log(`pruned ${await pruneUnknownEvents(db, days)} unknown event(s)`);
    }
    console.table(await countUnknownEvents(db));
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
