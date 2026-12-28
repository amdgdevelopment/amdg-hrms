// Settings for scripts/smoke.ts. Imported first, so they are in place before the app loads.
// Set to '' rather than deleted: src/app.ts loads .env, which fills in anything that is missing,
// and a test must never send real mail or touch a real database.
process.env.DB_DRIVER = process.env.DB_DRIVER || 'pglite';
for (const k of ['PGLITE_DIR', 'DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'POSTGRES_URL', 'SMTP_USER', 'SMTP_PASS', 'APP_URL', 'PUBLIC_BASE_URL']) process.env[k] = '';
process.env.ALLOW_SIGNUP = '1';
process.env.PLATFORM_2FA = '';
process.env.CRON_SECRET = '';
process.env.TZ_NAME = 'Asia/Kolkata';
process.env.SESSION_SECRET = 'smoke-test-secret';
