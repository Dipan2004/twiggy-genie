import { closePool, getPool } from './pool.js';
import { migrate } from './migrate.js';
import { ImportError, importDataset, loadDataset } from './seed.js';

// Usage: node packages/db/dist/cli.js migrate | seed [datasetDir]
async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd !== 'migrate' && cmd !== 'seed') {
    console.error('usage: cli migrate | seed [datasetDir]');
    return 2;
  }
  try {
    if (cmd === 'migrate') {
      const r = await migrate(await getPool());
      console.log(`migrate: applied [${r.applied.join(', ')}] skipped [${r.skipped.join(', ')}]`);
    } else {
      const { dataset, sha256 } = await loadDataset(process.argv[3]);
      console.log('seed:', JSON.stringify(await importDataset(await getPool(), dataset, sha256)));
    }
    return 0;
  } catch (e) {
    console.error(`${cmd} failed: ${e instanceof Error ? e.message : String(e)}`);
    if ((e as { code?: string }).code === '42P01') console.error('  hint: the schema is missing; run pnpm db:migrate first');
    if (e instanceof ImportError) for (const i of e.issues.slice(0, 20)) console.error(`  ${i.code} ${i.record}: ${i.message}`);
    return 1;
  } finally {
    await closePool().catch(() => undefined);
  }
}
process.exitCode = await main();
