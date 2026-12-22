import { randomBytes } from 'node:crypto';
import pg from 'pg';

/**
 * A throwaway database on the server named by TEST_DATABASE_URL. Missing
 * configuration is an error, not a skip: these tests must not pass unrun.
 */
export async function createTestDatabase(): Promise<{ url: string; query: (sql: string) => Promise<Record<string, unknown>[]>; drop: () => Promise<void> }> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) throw new Error('TEST_DATABASE_URL is required, e.g. postgres://postgres:postgres@127.0.0.1:5432/postgres');
  const name = `spendproof_test_${randomBytes(6).toString('hex')}`;
  const url = new URL(base);
  url.pathname = `/${name}`;
  const once = async (connectionString: string, sql: string) => {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try { return (await client.query(sql)).rows ?? []; } finally { await client.end(); }
  };
  await once(base, `CREATE DATABASE ${name}`);
  return {
    url: url.href,
    query: sql => once(url.href, sql),
    drop: async () => { await once(base, `DROP DATABASE ${name} WITH (FORCE)`); },
  };
}
