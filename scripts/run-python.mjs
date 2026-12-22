// Portable Python launcher: python3 | python | py -3. Fails loudly if none is Python 3.
// Usage: node scripts/run-python.mjs [--out FILE] script.py args...
// Runs `python -X utf8 -I` (-I ignores PYTHON* env vars, so UTF-8 must be a flag; Windows stdout is cp1252 otherwise).
// --out writes stdout to FILE only if the script exits 0 (a failing run never overwrites the file).
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

let args = process.argv.slice(2);
let out;
if (args[0] === '--out') [, out, ...args] = args;

const candidates = [['python3'], ['python'], ['py', '-3']];
const py = candidates.find(([cmd, ...pre]) => {
  const r = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8' });
  return r.status === 0 && /^Python 3/.test(r.stdout + r.stderr);
});
if (!py) {
  console.error('No Python 3 found (tried: python3, python, py -3). Install Python 3 and retry.');
  process.exit(127);
}
const [cmd, ...pre] = py;
const r = spawnSync(cmd, [...pre, '-X', 'utf8', '-I', ...args], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: out ? ['inherit', 'pipe', 'inherit'] : 'inherit',
});
if (r.error) throw r.error;
if (out && r.status === 0) writeFileSync(out, r.stdout);
process.exit(r.status ?? 1);
