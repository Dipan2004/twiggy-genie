/** `pnpm eval`: wires the real dependencies for cli.ts. Scripted/mock by default; live execution is disabled. */
import { execFileSync } from 'node:child_process';
import { main } from './cli.js';
import { datasetMeta } from './intents.js';
import { MOCK_CHAIN, MOCK_PRICING } from './mockAgent.js';
import { loadFacts } from './oracle.js';

const git = (...a: string[]) => {
  try {
    return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
};

const facts = loadFacts();
const { ONTOLOGY_VERSION } = await import('@twiggy/core');
const code = await main(
  process.argv.slice(2),
  process.env,
  { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
  {
    facts,
    // loaded only for a mock run: replay and the dry run never load the model, the server or the database
    runMock: async (o, sink) => (await import('./mockBackend.js')).runMock(o, facts, sink),
    meta: () => ({
      provider_chain: [MOCK_CHAIN],
      dataset: datasetMeta(),
      git: { sha: git('rev-parse', '--short', 'HEAD'), dirty: git('status', '--porcelain') !== '' },
      ontology_version: ONTOLOGY_VERSION,
      pricing_version: MOCK_PRICING.version,
    }),
    now: () => new Date().toISOString(),
  },
);
process.exit(code);
