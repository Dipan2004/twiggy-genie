import { loadDataset, ontologyHash, verifyDataset } from './seed.js';
import { ONTOLOGY_VERSION, runAssertions, validateStructure } from '@twiggy/core';

// Prints machine-readable TS results for scripts/verify-dataset.mjs (which compares them with the Python script).
const { dataset } = await loadDataset(process.argv[2]);
const issues = validateStructure(dataset);
let results: Record<string, boolean> = {};
if (!issues.length) results = Object.fromEntries(Object.entries(runAssertions(dataset)).map(([k, v]) => [k, v.ok]));
try {
  verifyDataset(dataset);
} catch {
  /* reported through `results`/`issues` below */
}
console.log(JSON.stringify({ ontologyVersion: ONTOLOGY_VERSION, ontologyHash: ontologyHash(), structureIssues: issues.length, results }));
