/**
 * No BASE_URL => start a disposable local target and point the suites at it (and at a second instance and its database).
 * With BASE_URL set, nothing is started: the suites run against that deployment, [DB] rows need DATABASE_URL.
 */
interface Ctx {
  config: { provide?: Record<string, string> };
  provide(key: 'BASE_URL' | 'BASE_URL_2' | 'DATABASE_URL', value: string): void;
}

export default async function setup(project: Ctx): Promise<(() => Promise<void>) | void> {
  const given = project.config.provide ?? {};
  if (given.BASE_URL) {
    console.log(
      `[tests] target: ${given.BASE_URL} (database rows: ${given.DATABASE_URL ? 'on' : 'OFF, set DATABASE_URL'})`,
    );
    return;
  }
  const { startLocalTarget } = await import('../../apps/server/test/localTarget.ts');
  const t = await startLocalTarget();
  project.provide('BASE_URL', t.baseUrl);
  project.provide('BASE_URL_2', t.baseUrl2);
  project.provide('DATABASE_URL', t.databaseUrl);
  console.log(
    `[tests] target: LOCAL in-process deployment ${t.baseUrl} (+ ${t.baseUrl2}), disposable Postgres`,
  );
  return () => t.stop();
}
