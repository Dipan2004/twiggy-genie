import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, MigrationError, createPool, migrate, unwrapTransaction, type Pool } from '../src/index.js';
import { startTestServer, type TestServer } from './pgServer.js';

let server: TestServer;
const pools: Pool[] = [];
const fresh = async (max = 5) => {
  const p = await createPool({ connectionString: await server.newDatabase(), driver: 'pg', max });
  pools.push(p);
  return p;
};
const tables = async (p: Pool) =>
  (await p.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_name<>'schema_migrations'")).rows[0].n as number;
const tmpMigrations = async (files: Record<string, string>) => {
  const d = await mkdtemp(join(tmpdir(), 'tg-mig-'));
  for (const [n, s] of Object.entries(files)) await writeFile(join(d, n), s);
  return d;
};

beforeAll(async () => {
  server = await startTestServer();
}, 180_000);
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await server?.stop();
});

describe('migrate', () => {
  it('default dir is the single approved migration, byte-identical to schema.sql', async () => {
    const a = await readFile(join(DEFAULT_MIGRATIONS_DIR, '0001_init.sql'));
    const b = await readFile(new URL('../../../schema.sql', import.meta.url));
    expect(a.equals(b)).toBe(true);
  });

  it('applies 0001_init.sql once, records name + checksum, creates the 21 schema tables', async () => {
    const p = await fresh();
    const r = await migrate(p);
    expect(r).toEqual({ applied: ['0001_init.sql'], skipped: [] });
    expect(await tables(p)).toBe(21); // same count evidence/ddl_test.mjs asserts
    const sql = await readFile(join(DEFAULT_MIGRATIONS_DIR, '0001_init.sql'));
    expect((await p.query('SELECT name, checksum FROM schema_migrations')).rows).toEqual([
      { name: '0001_init.sql', checksum: createHash('sha256').update(sql).digest('hex') },
    ]);
  });

  it('is idempotent: second and third runs apply nothing and change nothing', async () => {
    const p = await fresh();
    await migrate(p);
    expect(await migrate(p)).toEqual({ applied: [], skipped: ['0001_init.sql'] });
    expect(await migrate(p)).toEqual({ applied: [], skipped: ['0001_init.sql'] });
    expect((await p.query('SELECT count(*)::int n FROM schema_migrations')).rows[0].n).toBe(1);
    expect(await tables(p)).toBe(21);
  });

  it('concurrent runners on a fresh database: exactly one applies, none error', async () => {
    const p = await fresh(6);
    const rs = await Promise.all(Array.from({ length: 4 }, () => migrate(p)));
    expect(rs.filter((r) => r.applied.length === 1)).toHaveLength(1);
    expect(rs.filter((r) => r.skipped.length === 1)).toHaveLength(3);
    expect(await tables(p)).toBe(21);
  });

  it('refuses an applied migration whose file changed (checksum drift)', async () => {
    const p = await fresh();
    await migrate(p);
    const sql = await readFile(join(DEFAULT_MIGRATIONS_DIR, '0001_init.sql'), 'utf8');
    const dir = await tmpMigrations({ '0001_init.sql': sql + '\n-- edited\n' });
    await expect(migrate(p, dir)).rejects.toThrow(/checksum mismatch/);
  });

  it('a failing migration rolls back everything, including earlier files in the same run', async () => {
    const p = await fresh();
    const dir = await tmpMigrations({
      '0001_a.sql': 'BEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\n',
      '0002_bad.sql': 'CREATE TABLE b (id int);\nSELECT * FROM does_not_exist;\n',
    });
    await expect(migrate(p, dir)).rejects.toBeInstanceOf(MigrationError);
    expect((await p.query("SELECT to_regclass('a') AS a, to_regclass('b') AS b")).rows[0]).toEqual({ a: null, b: null });
    // the bookkeeping table creation was rolled back too: nothing persisted at all
    expect((await p.query("SELECT to_regclass('schema_migrations') AS t")).rows[0]).toEqual({ t: null });
  });

  it('applies later migrations incrementally, in order', async () => {
    const p = await fresh();
    const dir = await tmpMigrations({ '0001_a.sql': 'CREATE TABLE a (id int);' });
    expect((await migrate(p, dir)).applied).toEqual(['0001_a.sql']);
    await writeFile(join(dir, '0002_b.sql'), 'BEGIN;\nCREATE TABLE b (id int);\nCOMMIT;\n');
    expect(await migrate(p, dir)).toEqual({ applied: ['0002_b.sql'], skipped: ['0001_a.sql'] });
  });
});

describe('unwrapTransaction', () => {
  it('strips only the outer BEGIN/COMMIT', () => {
    expect(unwrapTransaction('-- c\nBEGIN;\nSELECT 1;\nCOMMIT;\n').trim()).toBe('SELECT 1;');
    expect(unwrapTransaction('SELECT 1;')).toBe('SELECT 1;');
    expect(unwrapTransaction('BEGIN;\nSELECT 1;')).toBe('BEGIN;\nSELECT 1;'); // unbalanced: left alone
  });
});
