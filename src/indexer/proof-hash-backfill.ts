import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { loadConfig } from '../config.js';
import { migrate } from '../db/migrate.js';
import { createPool, type Db } from '../db/pool.js';
import { createStorage, type StorageDriver } from '../storage/index.js';

export interface ProofHashBackfillResult {
  /** Files that received a hash in this run. */
  hashed: number;
  /** Files whose bytes are not in storage. They are left unchanged. */
  missing: number;
}

/** Storage key for a stored file entry. Older rows hold full URLs, so the key is taken from the path. */
function storageKey(value: string): string | null {
  if (!/^https?:\/\//i.test(value)) return value.replace(/^\/+/, '') || null;
  try {
    return new URL(value).pathname.match(/\/uploads\/(.+)$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * One-off backfill for proof files uploaded before SHA-256 hashes were recorded.
 *
 * Each file without a `sha256` is read from storage and hashed. Files that already have a hash
 * are never recomputed, so running the command again is safe.
 */
export async function backfillProofHashes(
  db: Db,
  storage: StorageDriver,
): Promise<ProofHashBackfillResult> {
  const { rows } = await db.query<{ id: string; files: unknown }>(
    'SELECT id, files FROM proofs ORDER BY created_at, id',
  );
  const result: ProofHashBackfillResult = { hashed: 0, missing: 0 };

  for (const row of rows) {
    const parsed = typeof row.files === 'string' ? JSON.parse(row.files) : row.files;
    if (!Array.isArray(parsed)) continue;

    const files: unknown[] = [];
    let changed = false;
    for (const file of parsed as Record<string, unknown>[]) {
      if (
        !file ||
        typeof file !== 'object' ||
        typeof file.sha256 === 'string' ||
        typeof file.url !== 'string'
      ) {
        files.push(file);
        continue;
      }
      const key = storageKey(file.url);
      const stored = key ? await storage.get(key) : null;
      if (!stored) {
        result.missing += 1;
        files.push(file);
        continue;
      }
      files.push({ ...file, sha256: createHash('sha256').update(stored.body).digest('hex') });
      result.hashed += 1;
      changed = true;
    }

    if (changed) {
      await db.query('UPDATE proofs SET files = $2 WHERE id = $1', [row.id, JSON.stringify(files)]);
    }
  }

  return result;
}

async function main() {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL, { max: config.DATABASE_POOL_MAX });
  await migrate(db);
  try {
    const { hashed, missing } = await backfillProofHashes(db, createStorage(config));
    console.log(
      `Recorded ${hashed} proof file hash(es). ${missing} file(s) were not found in storage.`,
    );
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
