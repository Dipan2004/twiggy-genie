import { describe, expect, it } from 'vitest';
import { DbConfigError, loadDbConfig } from '../src/config.js';

const URL_OK = 'postgres://user:s3cretpw@host.example/db?sslmode=require';

describe('loadDbConfig', () => {
  it('accepts a valid config and applies defaults', () => {
    expect(loadDbConfig({ DATABASE_URL: URL_OK })).toEqual({ connectionString: URL_OK, driver: 'pg', max: 10 });
    expect(loadDbConfig({ DATABASE_URL: URL_OK, DB_DRIVER: 'neon', DB_POOL_MAX: '3' })).toMatchObject({ driver: 'neon', max: 3 });
  });

  it.each([
    ['missing', {}],
    ['blank', { DATABASE_URL: '   ' }],
    ['not a url', { DATABASE_URL: 'not a url s3cretpw' }],
    ['wrong scheme', { DATABASE_URL: 'mysql://user:s3cretpw@host/db' }],
    ['bad driver', { DATABASE_URL: URL_OK, DB_DRIVER: 'http' }],
    ['bad pool max', { DATABASE_URL: URL_OK, DB_POOL_MAX: '0' }],
    ['non-numeric pool max', { DATABASE_URL: URL_OK, DB_POOL_MAX: 'abc' }],
  ])('rejects %s with DbConfigError that never leaks the password', (_n, env) => {
    try {
      loadDbConfig(env);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(DbConfigError);
      expect((e as Error).message).not.toContain('s3cretpw');
    }
  });
});
