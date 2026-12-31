// Settings for scripts/tenancy.ts. Imported first, so they are in place before the app loads.
// Set to '' rather than deleted: src/app.ts loads .env, which fills in anything that is missing,
// and a test must never send real mail or touch a real database.
import path from 'path';
import { execFileSync } from 'child_process';

// TEST_DATABASE_URL runs the suite on a real Postgres. It must be a disposable database with nothing in it (checked
// below, before the app creates its tables). DATABASE_URL is never read.
const testDb = process.env.TEST_DATABASE_URL || '';
process.env.TEST_DATABASE_URL = '';
process.env.DB_DRIVER = testDb ? 'pg' : process.env.DB_DRIVER || 'pglite';
for (const k of ['PGLITE_DIR', 'DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'SMTP_USER', 'SMTP_PASS', 'PUBLIC_BASE_URL']) process.env[k] = '';
process.env.ALLOW_SIGNUP = '1';
process.env.PLATFORM_2FA = '0'; // the sign-in code step has its own tests, which switch it on
process.env.TZ_NAME = 'Asia/Kolkata';
process.env.SESSION_SECRET = 'tenancy-test-secret';
process.env.CRON_SECRET = ''; // the scheduled job's own tests set it
process.env.PLATFORM_ADMIN_EMAIL = 'root@platform.test';
process.env.PLATFORM_ADMIN_PASSWORD = 'Root@12345';
process.env.APP_URL = 'https://hr.example.test';
if (testDb) {
  try { execFileSync(process.execPath, [path.join(__dirname, 'empty-check.js')], { env: { ...process.env, TEST_DATABASE_URL: testDb }, stdio: 'inherit' }); }
  catch { process.exit(1); } // it has said why
  process.env.DATABASE_URL = testDb;
}
export { testDb };
