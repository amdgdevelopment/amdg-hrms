// Database access, routed per company (see ../tenant.js):
//   SQLite   : data/platform.db plus one file per company, data/tenants/t_<id>.db
//   Postgres : schema "platform" plus one schema per company, "t_<id>"
// Postgres is used when DATABASE_URL is set (cloud); DB_DRIVER=pglite runs the same code path in-process (tests).
const fs = require('fs');
const path = require('path');
const tenant = require('../tenant');
const { schemaToPg } = require('./translate');

function pickDriver() {
  const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  const forced = process.env.DB_DRIVER || '';
  if (forced === 'pglite') return { kind: 'pglite' };
  if (forced === 'sqlite') return { kind: 'sqlite' };
  // Switching schemas needs a real session, so use Neon's direct endpoint rather than the pooler.
  if (url) return { kind: 'pg', url: url.replace(/-pooler(\.[^/@]*neon\.tech)/, '$1') };
  return { kind: 'sqlite' };
}

const readSql = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function createDriver() {
  const pick = pickDriver();
  const schemas = { platform: readSql('platform.sql'), tenant: readSql('schema.sql') };
  const schemaFor = (key) => (key === 'platform' ? schemas.platform : schemas.tenant);

  if (pick.kind === 'sqlite') {
    const { DatabaseSync } = require('node:sqlite');
    const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data');
    fs.mkdirSync(path.join(dataDir, 'tenants'), { recursive: true });
    const open = new Map();
    const conn = () => {
      const key = tenant.key();
      let c = open.get(key);
      if (!c) {
        const db = new DatabaseSync(key === 'platform' ? path.join(dataDir, 'platform.db') : path.join(dataDir, 'tenants', `${key}.db`));
        db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
        db.exec(schemaFor(key));
        c = { db, depth: 0 };
        open.set(key, c);
      }
      return c;
    };
    return {
      dialect: 'sqlite',
      exec: (sql) => conn().db.exec(sql),
      get: (sql, ...p) => conn().db.prepare(sql).get(...p),
      all: (sql, ...p) => conn().db.prepare(sql).all(...p),
      run: (sql, ...p) => conn().db.prepare(sql).run(...p),
      tx(fn) {
        const c = conn();
        if (c.depth > 0) return fn(); // nested: join the outer transaction
        c.db.exec('BEGIN IMMEDIATE'); c.depth = 1;
        try { const r = fn(); c.db.exec('COMMIT'); return r; } catch (e) { c.db.exec('ROLLBACK'); throw e; } finally { c.depth = 0; }
      },
      lockTx() {},
    };
  }

  return require('./pgsync').create(
    pick.kind === 'pg' ? { url: pick.url } : { dir: process.env.PGLITE_DIR || undefined },
    (key) => schemaToPg(schemaFor(key)),
  );
}

module.exports = { createDriver };
