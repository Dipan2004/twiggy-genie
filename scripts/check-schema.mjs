// schema.sql and db/migrations/0001_init.sql must stay byte-identical (AGENTS.md).
import { readFileSync } from 'node:fs';
const same = readFileSync('schema.sql').equals(readFileSync('db/migrations/0001_init.sql'));
console.log(
  same
    ? 'schema.sql == db/migrations/0001_init.sql (identical)'
    : 'MISMATCH: schema.sql != db/migrations/0001_init.sql',
);
process.exit(same ? 0 : 1);
