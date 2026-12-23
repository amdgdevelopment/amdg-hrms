// Settings for scripts/tenancy.ts. Imported first, so they are in place before the app loads.
process.env.DB_DRIVER = process.env.DB_DRIVER || 'pglite';
delete process.env.PGLITE_DIR; delete process.env.DATABASE_URL; delete process.env.POSTGRES_URL; delete process.env.SMTP_USER;
process.env.SESSION_SECRET = 'tenancy-test-secret';
process.env.PLATFORM_ADMIN_EMAIL = 'root@platform.test';
process.env.PLATFORM_ADMIN_PASSWORD = 'Root@12345';
process.env.APP_URL = 'https://hr.example.test';
