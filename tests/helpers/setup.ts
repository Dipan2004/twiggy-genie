import { afterAll } from 'vitest';
import { closeDb } from './db.ts';

afterAll(async () => {
  await closeDb();
});
