import { closePool, getPool } from './pool.js';
import { migrate } from './migrate.js';

// Usage: node packages/db/dist/cli.js migrate
async function main(): Promise<number> {
  if (process.argv[2] !== 'migrate') {
    console.error('usage: cli migrate');
    return 2;
  }
  try {
    const r = await migrate(await getPool());
    console.log(`migrate: applied [${r.applied.join(', ')}] skipped [${r.skipped.join(', ')}]`);
    return 0;
  } catch (e) {
    console.error(`migrate failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await closePool().catch(() => undefined);
  }
}
process.exitCode = await main();
