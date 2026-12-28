// Database access, routed per company (see ../tenant.ts):
//   SQLite   : data/platform.db plus one file per company, data/tenants/t_<id>.db
//   Postgres : schema "platform" plus one schema per company, "t_<id>"
// Postgres is used when DATABASE_URL is set (cloud); DB_DRIVER=pglite runs the same code path in-process (tests).
import fs from 'fs';
import path from 'path';
import * as tenant from '../tenant';
import { schemaToPg } from './translate';
import { ROOT } from '../paths';
import * as pgsync from './pgsync';
import type { DatabaseSync as SqliteDatabase, SQLInputValue } from 'node:sqlite';
import type { Driver, SqlParam } from './types';

type Pick = { kind: 'pglite' } | { kind: 'sqlite' } | { kind: 'pg'; url: string };

function pickDriver(): Pick {
  const url = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
  const forced = process.env.DB_DRIVER || '';
  if (forced === 'pglite') return { kind: 'pglite' };
  if (forced === 'sqlite') return { kind: 'sqlite' };
  // Switching schemas needs a real session, so use Neon's direct endpoint rather than the pooler.
  if (url) return { kind: 'pg', url: url.replace(/-pooler(\.[^/@]*neon\.tech)/, '$1') };
  return { kind: 'sqlite' };
}

const readSql = (f: string) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
// The Postgres form of the tables for the platform ('platform') or one company (any other key).
const pgSchema = (key: string) => schemaToPg(readSql(key === 'platform' ? 'platform.sql' : 'schema.sql'));

function createDriver(): Driver {
  const pick = pickDriver();
  const schemas = { platform: readSql('platform.sql'), tenant: readSql('schema.sql') };
  const schemaFor = (key: string) => (key === 'platform' ? schemas.platform : schemas.tenant);

  if (pick.kind === 'sqlite') {
    // Loaded only when SQLite is used.
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
    fs.mkdirSync(path.join(dataDir, 'tenants'), { recursive: true });
    const open = new Map<string, { db: SqliteDatabase; depth: number }>();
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
      exec: (sql: string) => conn().db.exec(sql),
      get: <T>(sql: string, ...p: SqlParam[]) => conn().db.prepare(sql).get(...(p as SQLInputValue[])) as T | undefined,
      all: <T>(sql: string, ...p: SqlParam[]) => conn().db.prepare(sql).all(...(p as SQLInputValue[])) as T[],
      run: (sql: string, ...p: SqlParam[]) => conn().db.prepare(sql).run(...(p as SQLInputValue[])),
      tx<T>(fn: () => T): T {
        const c = conn();
        if (c.depth > 0) return fn(); // nested: join the outer transaction
        c.db.exec('BEGIN IMMEDIATE'); c.depth = 1;
        try { const r = fn(); c.db.exec('COMMIT'); return r; } catch (e) { c.db.exec('ROLLBACK'); throw e; } finally { c.depth = 0; }
      },
      lockTx() {},
    };
  }

  return pgsync.create(
    pick.kind === 'pg' ? { url: pick.url } : { dir: process.env.PGLITE_DIR || undefined },
    (key: string) => schemaToPg(schemaFor(key)),
  );
}

export { createDriver, pgSchema };
