// Which of the 58 rows of P0-TESTS.md have a test, and which are still pending (T12). Usage: node scripts/p0-status.mjs [--json]
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const rows = [
  ...readFileSync(join(root, 'P0-TESTS.md'), 'utf8').matchAll(
    /^\| (P0-\d\d[abc]?) \| @(submission|extended)([^|]*)\|/gm,
  ),
].map((m) => ({
  id: m[1],
  tier: m[2],
  db: /\[DB\]/.test(m[3]),
  genie: /\[GENIE\]/.test(m[3]),
}));

const found = new Map(); // id -> { tests: n, todo: n, files: Set }
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? e.name === 'node_modules'
        ? []
        : walk(join(dir, e.name))
      : e.name.endsWith('.test.ts')
        ? [join(dir, e.name)]
        : [],
  );
for (const file of walk(join(root, 'tests'))) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(
    /\bit(?:\.skipIf\([^)]*\))?(\.todo)?\(\s*(['"`])(P0-\d\d[abc]?)\b/g,
  )) {
    const r = found.get(m[3]) ?? { tests: 0, todo: 0, files: new Set() };
    if (m[1]) r.todo++;
    else r.tests++;
    r.files.add(file.slice(root.length).replaceAll('\\', '/'));
    found.set(m[3], r);
  }
}

// Rows that need an injected model cannot run against a deployment: they are tested inside their package instead.
const IN_PROCESS = ['apps/server/test/genie.test.ts', 'packages/llm/test/adapter.test.ts'];
const inProcess = new Map(); // id -> file
for (const file of IN_PROCESS)
  for (const m of readFileSync(join(root, file), 'utf8').matchAll(
    /^\s*(?:it|describe)\(\s*(['"`])(?:(P0-\d\d) |.*\((P0-\d\d)\)\1)/gm,
  ))
    inProcess.set(m[2] ?? m[3], file);

const status = rows.map((r) => {
  const f = found.get(r.id);
  if (!f && inProcess.has(r.id))
    return { ...r, state: 'in-process', tests: 1, files: [inProcess.get(r.id)] };
  return {
    ...r,
    state: f?.tests ? 'implemented' : f?.todo ? 'pending' : 'MISSING',
    tests: f?.tests ?? 0,
    files: [...(f?.files ?? [])],
  };
});
// an extra test of a known row (P0-02b) is fine
const unknown = [...found.keys()].filter(
  (id) => !rows.some((r) => r.id === id || r.id === id.slice(0, 5)),
);
if (process.argv.includes('--json')) console.log(JSON.stringify(status, null, 2));
else {
  for (const s of status)
    console.log(
      `${s.id.padEnd(7)} ${s.tier.padEnd(10)} ${s.state.padEnd(12)}${s.db ? ' [DB]' : ''}${s.genie ? ' [GENIE]' : ''}  ${s.files.join(', ')}`,
    );
  for (const tier of ['submission', 'extended']) {
    const t = status.filter((s) => s.tier === tier);
    console.log(
      `${tier}: ${t.filter((s) => s.state === 'implemented').length} implemented, ${t.filter((s) => s.state === 'in-process').length} in-process, ${t.filter((s) => s.state === 'pending').length} pending, ${t.filter((s) => s.state === 'MISSING').length} missing of ${t.length}`,
    );
  }
}
const wrongTier = status.filter(
  (s) => s.state !== 'in-process' && s.files.some((f) => !f.startsWith(`tests/${s.tier}/`)),
);
if (unknown.length) console.error(`unknown ids in tests: ${unknown.join(', ')}`);
if (wrongTier.length)
  console.error(`in the wrong folder for their tier: ${wrongTier.map((s) => s.id).join(', ')}`);
if (
  rows.length !== 58 ||
  status.some((s) => s.state === 'MISSING') ||
  unknown.length ||
  wrongTier.length
)
  process.exit(1);
