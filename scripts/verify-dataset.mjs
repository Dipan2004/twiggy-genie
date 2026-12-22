// Runs the Python cross-check AND the TS assertions; fails if either fails or their results differ (P0-55).
import { spawnSync } from 'node:child_process';

const dir = process.argv[2] ?? 'data/twiggy_genie_v1';
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

const py = run(process.execPath, ['scripts/run-python.mjs', 'evidence/ontology_check.py', dir]);
const pyResults = {};
for (const l of py.stdout.split(/\r?\n/)) {
  const m = /^(PASS|FAIL) (A\w+)/.exec(l);
  if (m) pyResults[m[2]] = m[1] === 'PASS';
}
const pyOnt = /^ontology (\S+) hash (\w+)/m.exec(py.stdout);

const ts = run(process.execPath, ['packages/db/dist/verify.js', dir]);
let tsOut;
try {
  tsOut = JSON.parse(ts.stdout);
} catch {
  /* handled below */
}

const problems = [];
if (py.status !== 0) problems.push(`python check exited ${py.status}\n${py.stderr}`);
if (ts.status !== 0 || !tsOut) problems.push(`TS verify exited ${ts.status}\n${ts.stderr}`);
if (tsOut) {
  if (tsOut.structureIssues) problems.push(`TS structural issues: ${tsOut.structureIssues}`);
  const ids = [...new Set([...Object.keys(pyResults), ...Object.keys(tsOut.results)])].sort();
  for (const id of ids) {
    const p = pyResults[id];
    const t = tsOut.results[id];
    console.log(`${id.padEnd(4)} python=${p} ts=${t}`);
    if (p === undefined || t === undefined)
      problems.push(`${id}: missing in ${p === undefined ? 'python' : 'ts'}`);
    else if (p !== t) problems.push(`${id}: python=${p} ts=${t} DIFFER`);
    else if (!p) problems.push(`${id}: failed in both`);
  }
  console.log(
    `ontology python=${pyOnt?.[1]} ${pyOnt?.[2]} | ts=${tsOut.ontologyVersion} ${tsOut.ontologyHash}`,
  );
  if (!pyOnt || pyOnt[1] !== tsOut.ontologyVersion || pyOnt[2] !== tsOut.ontologyHash)
    problems.push('ontology version/hash differ');
}
if (problems.length) {
  console.error('verify:dataset FAILED\n- ' + problems.join('\n- '));
  process.exit(1);
}
console.log(
  `verify:dataset OK: python and TS agree on ${Object.keys(pyResults).length} assertions`,
);
