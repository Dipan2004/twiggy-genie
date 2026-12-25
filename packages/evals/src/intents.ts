import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Intent } from './types.js';

export const DATA_DIR = fileURLToPath(new URL('../../../data/twiggy_genie_v1/', import.meta.url));

/** The 40 supplied intents, read from the original dataset files (never from the server's copy). */
export function loadIntents(dir = DATA_DIR): Intent[] {
  return JSON.parse(readFileSync(`${dir}intents.json`, 'utf8')) as Intent[];
}

/**
 * Development scope (T17): intents 1..25. They cover all 13 distinct request texts (texts 7..13 recur 14..40 with other
 * profiles) and every `expect` key. The final evaluation uses all 40.
 */
export const DEV_INTENT_IDS: readonly number[] = Array.from({ length: 25 }, (_, i) => i + 1);

export function selectIntents(all: Intent[], scope: 'dev' | 'all' | readonly number[]): Intent[] {
  const ids = scope === 'all' ? null : new Set(scope === 'dev' ? DEV_INTENT_IDS : scope);
  const out = ids ? all.filter((i) => ids.has(i.id)) : all;
  if (ids && out.length !== ids.size) throw new Error('an intent id is not in intents.json');
  return out;
}

const git = (...a: string[]) => {
  try {
    return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
};
/** The code's identity for a report. */
export const gitMeta = () => ({
  sha: git('rev-parse', '--short', 'HEAD'),
  dirty: git('status', '--porcelain') !== '',
});

/** The dataset's identity for a report: every file is hashed and must match SHA256SUMS; `sha256` is the hash of that manifest. */
export function datasetMeta(dir = DATA_DIR): { sha256: string; files: Record<string, string> } {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const manifest = readFileSync(`${dir}SHA256SUMS`);
  const files: Record<string, string> = {};
  for (const m of manifest.toString('utf8').matchAll(/^([0-9a-f]{64})\s+\*?(\S+)\s*$/gm)) {
    if (sha(readFileSync(`${dir}${m[2]!}`)) !== m[1])
      throw new Error(`dataset file ${m[2]!} does not match SHA256SUMS`);
    files[m[2]!] = m[1]!;
  }
  if (!Object.keys(files).length) throw new Error('SHA256SUMS lists no files');
  return { sha256: sha(manifest), files };
}
