import { readdir, readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve, sep } from 'node:path';

import { type Config, loadConfig } from '../config.js';
import { contentTypeFor, createStorage, type StorageDriver } from './index.js';

export interface MigrateReport {
  scanned: number;
  copied: number;
  alreadyPresent: number;
  conflicts: string[];
}

/**
 * Copies every file under UPLOAD_DIR to the target driver under the same key.
 * Local files are only read, never deleted or changed. A key that already holds
 * identical bytes is skipped, so running the command twice copies nothing new.
 * A key that holds different bytes is reported in `conflicts` and left alone.
 */
export async function migrateLocalToTarget(
  config: Config,
  target: StorageDriver,
): Promise<MigrateReport> {
  const root = resolve(config.UPLOAD_DIR);
  const report: MigrateReport = { scanned: 0, copied: 0, alreadyPresent: 0, conflicts: [] };

  const names = await readdir(root, { recursive: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[];
    throw err;
  });

  for (const name of names) {
    const path = resolve(root, name);
    if (!(await stat(path)).isFile()) continue;

    const key = name.split(sep).join('/');
    const body = await readFile(path);
    report.scanned += 1;

    const existing = await target.get(key);
    if (existing) {
      if (existing.body.equals(body)) report.alreadyPresent += 1;
      else report.conflicts.push(key);
      continue;
    }

    await target.put(key, body, contentTypeFor(key));
    report.copied += 1;
  }

  return report;
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config.S3_BUCKET || !config.S3_ACCESS_KEY_ID || !config.S3_SECRET_ACCESS_KEY) {
    throw new Error('S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set');
  }

  // Always write to S3 here, whatever STORAGE_DRIVER says, so the command can run before the switch.
  const report = await migrateLocalToTarget(
    config,
    createStorage({ ...config, STORAGE_DRIVER: 's3' }),
  );
  console.log(JSON.stringify(report, null, 2));
  if (report.conflicts.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
