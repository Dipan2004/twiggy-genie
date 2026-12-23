import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ONTOLOGY_VERSION,
  deriveAllergenSets,
  baseName,
  ontologyManifest,
  parseCsv,
  runAssertions,
  validateStructure,
  type AssertionResults,
  type Dataset,
  type ImportIssue,
} from '@twiggy/core';
import { withTx } from './withTx.js';
import type { Pool } from './pool.js';

export const DEFAULT_DATASET_DIR = fileURLToPath(new URL('../../../data/twiggy_genie_v1', import.meta.url));
const FILES = ['dishes.csv', 'dishes.json', 'intents.json', 'restaurants.csv', 'restaurants.json'] as const;
const LOCK_KEY = 7_262_202;
const CHUNK = 500;

export class ImportError extends Error {
  override name = 'ImportError';
  constructor(
    message: string,
    readonly issues: ImportIssue[] = [],
  ) {
    super(message);
  }
}

export const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
/** First 16 hex chars of sha256 over the ontology manifest; equals the Python script's printed hash. */
export const ontologyHash = () => sha256Hex(ontologyManifest()).slice(0, 16);

export interface LoadedDataset {
  dataset: Dataset;
  /** sha256 over (name \0 bytes \0) of the five data files in a fixed order. */
  sha256: string;
}

/** Read the dataset, verify every file against its SHA256SUMS entry, parse. Source values are not altered. */
export async function loadDataset(dir: string = DEFAULT_DATASET_DIR): Promise<LoadedDataset> {
  const bytes = new Map<string, Buffer>();
  for (const f of FILES) bytes.set(f, await readFile(`${dir}/${f}`));
  const sums = new Map(
    (await readFile(`${dir}/SHA256SUMS`, 'utf8'))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        const [h, n] = l.trim().split(/\s+/);
        return [n ?? '', h ?? ''] as const;
      }),
  );
  const mismatched = FILES.filter((f) => sums.get(f) !== sha256Hex(bytes.get(f)!));
  if (mismatched.length) throw new ImportError(`dataset files do not match SHA256SUMS: ${mismatched.join(', ')}`);
  const text = (f: (typeof FILES)[number]) => bytes.get(f)!.toString('utf8');
  const h = createHash('sha256');
  for (const f of FILES) h.update(f).update('\0').update(bytes.get(f)!).update('\0');
  return {
    sha256: h.digest('hex'),
    dataset: {
      restaurants: JSON.parse(text('restaurants.json')),
      dishes: JSON.parse(text('dishes.json')),
      intents: JSON.parse(text('intents.json')),
      dishesCsv: parseCsv(text('dishes.csv')),
    },
  };
}

/** Structure + A1–A10. Throws ImportError (before touching the DB) unless everything passes. */
export function verifyDataset(ds: Dataset): AssertionResults {
  const issues = validateStructure(ds);
  if (issues.length) throw new ImportError(`dataset failed structural validation (${issues.length} issues)`, issues);
  const results = runAssertions(ds);
  const failed = Object.entries(results).filter(([, v]) => !v.ok);
  if (failed.length) {
    throw new ImportError(
      `import assertions failed: ${failed.map(([k]) => k).join(', ')}`,
      failed.map(([k, v]) => ({ code: 'ASSERTION', record: k, message: v.detail })),
    );
  }
  return results;
}

export interface SeedStats {
  status: 'imported' | 'unchanged';
  restaurants: number;
  dishes: number;
  closedRestaurants: number;
  dishesByVegType: Record<string, number>;
  fishAddedDishes: number;
  duplicateNameGroups: number;
  datasetSha256: string;
  ontologyVersion: string;
  ontologyHash: string;
}

function stats(ds: Dataset, sha: string, status: SeedStats['status']): SeedStats {
  const byType: Record<string, number> = {};
  const names = new Map<string, number>();
  let fish = 0;
  for (const d of ds.dishes) {
    byType[d.veg_type] = (byType[d.veg_type] ?? 0) + 1;
    const k = `${d.restaurant_id}\0${d.name}`;
    names.set(k, (names.get(k) ?? 0) + 1);
    if (!d.allergens.includes('fish') && deriveAllergenSets(d).present.includes('fish')) fish++;
  }
  return {
    status,
    restaurants: ds.restaurants.length,
    dishes: ds.dishes.length,
    closedRestaurants: ds.restaurants.filter((r) => !r.is_open).length,
    dishesByVegType: byType,
    fishAddedDishes: fish,
    duplicateNameGroups: [...names.values()].filter((n) => n > 1).length,
    datasetSha256: sha,
    ontologyVersion: ONTOLOGY_VERSION,
    ontologyHash: ontologyHash(),
  };
}

const chunks = <T>(a: T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

/**
 * Validate, then import in ONE transaction: all rows + the seed_runs row commit together or not at all.
 * Re-running the same dataset+ontology is a no-op ('unchanged'); a changed dataset upserts by id.
 * Everything is keyed by id; dish names are never identifiers (739 same-restaurant name groups exist).
 */
export async function importDataset(pool: Pool, ds: Dataset, datasetSha256: string): Promise<SeedStats> {
  const assertions = verifyDataset(ds);
  const hash = ontologyHash();
  return withTx(
    async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
      const last = await tx.query(
        `SELECT 1 FROM seed_runs WHERE dataset_sha256=$1 AND ontology_version=$2 AND ontology_hash=$3 LIMIT 1`,
        [datasetSha256, ONTOLOGY_VERSION, hash],
      );
      if (last.rowCount) return stats(ds, datasetSha256, 'unchanged');

      await tx.query(
        `INSERT INTO restaurants (id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)
         SELECT id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band
         FROM jsonb_to_recordset($1::jsonb) AS r(id text,name text,city text,cuisine text,description text,lat numeric,lng numeric,
           rating numeric,open_hours text,is_open boolean,price_band smallint)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine,
           description=EXCLUDED.description, lat=EXCLUDED.lat, lng=EXCLUDED.lng, rating=EXCLUDED.rating,
           open_hours=EXCLUDED.open_hours, is_open=EXCLUDED.is_open, price_band=EXCLUDED.price_band`,
        [JSON.stringify(ds.restaurants)],
      );
      for (const part of chunks(ds.dishes, CHUNK)) {
        const rows = part.map((d) => {
          const s = deriveAllergenSets(d);
          return {
            id: d.id, restaurant_id: d.restaurant_id, name: d.name, base_name: baseName(d.name), veg_type: d.veg_type,
            jain_friendly: d.jain_friendly, spice_level: d.spice_level, price_inr: d.price, prep_minutes: d.prep_minutes,
            rating: d.rating, declared: s.declared, present: s.present, covered: s.covered,
          };
        });
        await tx.query(
          `INSERT INTO dishes (id,restaurant_id,name,base_name,veg_type,jain_friendly,spice_level,price_inr,prep_minutes,rating,
             allergens_declared,allergens_present,allergens_covered,ontology_version)
           SELECT id,restaurant_id,name,base_name,veg_type,jain_friendly,spice_level,price_inr,prep_minutes,rating,
             ARRAY(SELECT jsonb_array_elements_text(declared)), ARRAY(SELECT jsonb_array_elements_text(present)),
             ARRAY(SELECT jsonb_array_elements_text(covered)), $2
           FROM jsonb_to_recordset($1::jsonb) AS r(id text,restaurant_id text,name text,base_name text,veg_type text,
             jain_friendly boolean,spice_level smallint,price_inr integer,prep_minutes smallint,rating numeric,
             declared jsonb,present jsonb,covered jsonb)
           ON CONFLICT (id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name, base_name=EXCLUDED.base_name,
             veg_type=EXCLUDED.veg_type, jain_friendly=EXCLUDED.jain_friendly, spice_level=EXCLUDED.spice_level,
             price_inr=EXCLUDED.price_inr, prep_minutes=EXCLUDED.prep_minutes, rating=EXCLUDED.rating,
             allergens_declared=EXCLUDED.allergens_declared, allergens_present=EXCLUDED.allergens_present,
             allergens_covered=EXCLUDED.allergens_covered, ontology_version=EXCLUDED.ontology_version`,
          [JSON.stringify(rows), ONTOLOGY_VERSION],
        );
      }
      await tx.query(
        `INSERT INTO seed_runs (dataset_sha256, ontology_version, ontology_hash, assertions) VALUES ($1,$2,$3,$4::jsonb)`,
        [datasetSha256, ONTOLOGY_VERSION, hash, JSON.stringify(Object.fromEntries(Object.entries(assertions).map(([k, v]) => [k, v.ok])))],
      );
      return stats(ds, datasetSha256, 'imported');
    },
    { pool, timeouts: false }, // the one-off dataset import is not a request transaction (H01)
  );
}
