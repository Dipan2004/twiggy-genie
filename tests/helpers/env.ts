/** Target configuration, from vitest.config.ts (a deployment under test) or globalSetup (the local target). Never process.env: Vite owns BASE_URL there. */
import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    BASE_URL: string;
    BASE_URL_2: string;
    DATABASE_URL: string;
  }
}

const strip = (u: string | undefined): string | undefined =>
  u ? u.replace(/\/+$/, '') : undefined;
const cfg = (k: 'BASE_URL' | 'BASE_URL_2' | 'DATABASE_URL'): string | undefined =>
  inject(k) || undefined;

export function baseUrl(): string {
  const u = strip(cfg('BASE_URL'));
  if (!u) throw new Error('BASE_URL is not set');
  return u;
}
/** A second instance of the same deployment (P0-08c); the local target provides one. */
export const baseUrl2 = (): string | undefined => strip(cfg('BASE_URL_2'));
export const databaseUrl = (): string | undefined => cfg('DATABASE_URL');
/** true when [DB] rows can run. */
export const HAS_DB = Boolean(databaseUrl());
export const HAS_URL2 = Boolean(baseUrl2());
