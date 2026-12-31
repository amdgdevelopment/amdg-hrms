// Run by env/tenancy.ts before the app loads: TEST_DATABASE_URL must point at a database with nothing in it, so
// the tests can never write into one that is in use. The address is not printed.
import { Client } from 'pg';

(async () => {
  const url = process.env.TEST_DATABASE_URL || '';
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  const c = new Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 12000 });
  await c.connect();
  const found = await c.query(`SELECT
    (SELECT COUNT(*) FROM pg_class k JOIN pg_namespace n ON n.oid=k.relnamespace WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname<>'information_schema')
    + (SELECT COUNT(*) FROM pg_namespace WHERE nspname='platform' OR nspname ~ '^t_[0-9]+$') AS c`);
  await c.end();
  if (Number(found.rows[0].c)) {
    console.error('TEST_DATABASE_URL is not an empty database, so the tests did not run. Use a new, disposable one.');
    process.exit(1);
  }
})().catch((e) => { console.error(`TEST_DATABASE_URL could not be checked (${(e as { code?: string }).code || 'no connection'}).`); process.exit(1); });
