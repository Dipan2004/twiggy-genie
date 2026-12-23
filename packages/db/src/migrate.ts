import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withTx } from './withTx.js';
import type { Pool } from './pool.js';

export class MigrationError extends Error {
  override name = 'MigrationError';
}

/** Repo-root db/migrations (packages/db/{src,dist} -> ../../../db/migrations). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../../db/migrations', import.meta.url));

// Arbitrary constant; serialises concurrent runners via a transaction-scoped lock.
const LOCK_KEY = 7_262_201;

/**
 * The migration file carries its own BEGIN/COMMIT (schema.sql is the single source of truth, verbatim).
 * Strip only that outer wrapper so the whole run — SQL plus bookkeeping row — is one atomic transaction.
 */
export function unwrapTransaction(sql: string): string {
  const head = /^(\s*(--[^\n]*\n)?)*\s*BEGIN\s*;/i;
  const tail = /\bCOMMIT\s*;(\s*(--[^\n]*\n?)?)*$/i;
  return head.test(sql) && tail.test(sql) ? sql.replace(head, '').replace(tail, '') : sql;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export async function migrate(pool: Pool, dir: string = DEFAULT_MIGRATIONS_DIR): Promise<MigrateResult> {
  const files = (await readdir(dir)).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  const sources = new Map<string, { sql: string; checksum: string }>();
  for (const f of files) {
    const buf = await readFile(`${dir}/${f}`);
    sources.set(f, { sql: buf.toString('utf8'), checksum: createHash('sha256').update(buf).digest('hex') });
  }

  return withTx(
    async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
      await tx.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
      const done = new Map(
        (await tx.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map(
          (r) => [r.name, r.checksum],
        ),
      );
      const result: MigrateResult = { applied: [], skipped: [] };
      for (const [name, { sql, checksum }] of sources) {
        const prior = done.get(name);
        if (prior !== undefined) {
          if (prior !== checksum) {
            throw new MigrationError(`${name} was modified after it was applied (checksum mismatch)`);
          }
          result.skipped.push(name);
          continue;
        }
        try {
          await tx.query(unwrapTransaction(sql));
        } catch (e) {
          throw new MigrationError(`${name} failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        }
        await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum]);
        result.applied.push(name);
      }
      return result;
    },
    { pool, timeouts: false }, // a migration may legitimately run long (H01)
  );
}
