// Copies the whole platform (platform data and every company) from the current database, SQLite or Postgres,
// into an empty Postgres database. The source is only read. Everything is written in one transaction, so a copy
// that fails part way leaves the target as it was.
import { drv, get, all } from './db';
import * as tenant from './tenant';
import { pgSchema } from './driver';
import { connect } from './driver/target';
import type { TargetConfig, TargetDb } from './driver/target';
import type { Company, Count } from './types/rows';

export interface TableCount { scope: string; table: string; source: number; target: number }
export interface Job { running: boolean; step: string; companies: number; rows: TableCount[]; error: string | null; finished: string | null }
export interface Inspection { version: string; canCreate: boolean; hasData: boolean; companies: number | null; otherTables: number }

// An error whose message is ours, so it is safe to show.
class Refused extends Error {}

// ---- the pasted connection string
function parseTarget(input: unknown): TargetConfig | null {
  const s = String(input ?? '').trim();
  if (!s || s.length > 1000 || !/^postgres(ql)?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    // Switching schemas needs a real session, so use Neon's direct endpoint rather than the pooler (as the app itself does).
    const host = decodeURIComponent(u.hostname).replace(/^\[|\]$/g, '').replace(/-pooler(\..*neon\.tech)$/i, '$1');
    const database = decodeURIComponent(u.pathname.slice(1));
    const user = decodeURIComponent(u.username);
    if (!host || !database || !user) return null;
    const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    return { host, port: Number(u.port) || 5432, user, password: decodeURIComponent(u.password), database, ssl: !local && u.searchParams.get('sslmode') !== 'disable' };
  } catch { return null; }
}

// Driver messages can quote the host, user or connection string, so only fixed texts and the error code leave here.
const REASONS: Record<string, string> = {
  ENOTFOUND: 'The server name was not found.', EAI_AGAIN: 'The server name could not be looked up.',
  ECONNREFUSED: 'The server refused the connection.', ECONNRESET: 'The connection was dropped.',
  ETIMEDOUT: 'The server did not answer in time.', ENETUNREACH: 'The server cannot be reached from here.',
  '28P01': 'The user name or password is wrong.', '28000': 'The server did not allow this sign-in.',
  '3D000': 'That database does not exist.', '42501': 'This user does not have permission to do that.',
  '53100': 'The target database is out of space.',
};
function safeError(e: unknown): string {
  if (e instanceof Refused) return e.message;
  const code = String((e as { code?: unknown } | null)?.code ?? '');
  if (!/^[A-Z0-9_]{2,40}$/.test(code)) return 'The database could not be reached or refused the request.';
  return `${REASONS[code] || 'The database refused the request.'} (code ${code})`;
}

// ---- what is in the target
const OURS = "(n.nspname='platform' OR n.nspname ~ '^t_[0-9]+$')";
async function hasData(db: TargetDb) {
  const r = await db.query(`SELECT COUNT(*) c FROM pg_class k JOIN pg_namespace n ON n.oid=k.relnamespace WHERE ${OURS}`);
  return Number(r.rows[0]!.c) > 0;
}
async function inspect(config: TargetConfig): Promise<Inspection> {
  let db: TargetDb | null = null;
  try {
    db = await connect(config);
    const version = String((await db.query('SHOW server_version')).rows[0]!.server_version).match(/^[\d.]+/)?.[0] || '?';
    const canCreate = !!(await db.query("SELECT has_database_privilege(current_database(),'CREATE') ok")).rows[0]!.ok;
    const found = await hasData(db);
    let companies: number | null = null;
    if (found && (await db.query("SELECT to_regclass('platform.companies') IS NOT NULL ok")).rows[0]!.ok) {
      companies = Number((await db.query('SELECT COUNT(*) c FROM platform.companies')).rows[0]!.c);
    }
    const other = await db.query(`SELECT COUNT(*) c FROM pg_class k JOIN pg_namespace n ON n.oid=k.relnamespace
      WHERE k.relkind IN ('r','p') AND NOT ${OURS} AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname<>'information_schema'`);
    return { version, canCreate, hasData: found, companies, otherTables: Number(other.rows[0]!.c) };
  } finally { await db?.close().catch(() => {}); }
}

// ---- the tables, read from the schema files so that a new table is copied too
interface Table { name: string; hasId: boolean; selfRefs: string[] }
const SKIP = new Set(['sessions', 'account_tokens', 'platform_login_codes']); // everyone signs in again on the new database, and asks for new email links
function tablesOf(key: string): Table[] {
  return [...pgSchema(key).matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\r?\n\);/g)].map((m) => {
    const name = m[1]!, body = m[2]!;
    return {
      name, hasId: /^\s*id\s+SERIAL PRIMARY KEY/m.test(body),
      selfRefs: [...body.matchAll(new RegExp(`^\\s*(\\w+)\\s.*REFERENCES ${name}\\(`, 'gm'))].map((r) => r[1]!),
    };
  }).filter((t) => !SKIP.has(t.name));
}
const TEXT_KEYS: Record<string, string> = { settings: 'key', stored_files: 'name', attendance_qr_tokens: 'token' };

type Row = Record<string, unknown>;
// One company's (or the platform's) source database.
const from = <T>(company: Company | null, fn: () => T) => (company ? tenant.runAs(company, fn) : tenant.platform(fn));

function* batches(company: Company | null, t: Table): Generator<Row[]> {
  const size = t.name === 'stored_files' ? 5 : 500; // files can be several MB each
  const key = t.hasId ? 'id' : TEXT_KEYS[t.name];
  let after: string | number = t.hasId ? -2147483648 : '';
  for (let offset = 0; ; offset += size) {
    const rows = from(company, () => (key
      ? all<Row>(`SELECT * FROM ${t.name} WHERE ${key}>? ORDER BY ${key} LIMIT ?`, after, size)
      : all<Row>(`SELECT * FROM ${t.name} ORDER BY 1,2 LIMIT ? OFFSET ?`, size, offset)));
    if (rows.length) yield rows;
    if (rows.length < size) return;
    if (key) after = rows[rows.length - 1]![key] as string | number;
  }
}

// Highest id the source has ever handed out: ids of deleted records must not be given to new ones.
function sourceSequence(company: Company | null, table: string) {
  return from(company, () => {
    if (drv.dialect === 'sqlite') return get<{ v: number }>('SELECT seq v FROM sqlite_sequence WHERE name=?', table)?.v || 0;
    const s = get<{ v: number; used: boolean }>(`SELECT last_value v, is_called used FROM ${table}_id_seq`);
    return s && s.used ? Number(s.v) : 0;
  });
}

async function copyTable(db: TargetDb, schema: string, company: Company | null, t: Table) {
  const target = `"${schema}"."${t.name}"`;
  const later: { id: unknown; column: string; value: unknown }[] = []; // links within the same table, set once all rows exist
  let copied = 0;
  for (const rows of batches(company, t)) {
    const cols = Object.keys(rows[0]!);
    const params: unknown[] = [];
    const values = rows.map((row) => `(${cols.map((c) => {
      let v = row[c];
      if (v !== null && t.selfRefs.includes(c)) { later.push({ id: row.id, column: c, value: v }); v = null; }
      if (v instanceof Uint8Array && !Buffer.isBuffer(v)) v = Buffer.from(v);
      return `$${params.push(v)}`;
    }).join(',')})`);
    await db.query(`INSERT INTO ${target}(${cols.map((c) => `"${c}"`).join(',')}) VALUES ${values.join(',')}`, params);
    copied += rows.length;
    await new Promise((next) => setImmediate(next)); // let other requests in between batches
  }
  for (const l of later) await db.query(`UPDATE ${target} SET "${l.column}"=$1 WHERE id=$2`, [l.value, l.id]);
  if (t.hasId) {
    const max = Number((await db.query(`SELECT COALESCE(MAX(id),0) m FROM ${target}`)).rows[0]!.m);
    const last = Math.max(max, sourceSequence(company, t.name));
    if (last > 0) await db.query("SELECT setval(pg_get_serial_sequence($1,'id'),$2,true)", [`${schema}.${t.name}`, last]);
  }
  return copied;
}

async function write(db: TargetDb, job: Job) {
  if (!(await db.query('SELECT pg_try_advisory_xact_lock(7732) ok')).rows[0]!.ok) throw new Refused('Another copy into this database is already running.');
  if (await hasData(db)) throw new Refused('The target already holds AMDG HRMS data. Nothing was changed. Use an empty database.');

  const companies = tenant.platform(() => all<Company>('SELECT * FROM companies ORDER BY id'));
  job.companies = companies.length;
  const parts = [{ schema: 'platform', scope: 'Platform', company: null as Company | null },
    ...companies.map((c) => ({ schema: `t_${Number(c.id)}`, scope: `${c.name} (${c.slug})`, company: c as Company | null }))];
  const done: { part: (typeof parts)[number]; table: string; copied: number }[] = [];
  for (const [i, part] of parts.entries()) {
    await db.exec(`CREATE SCHEMA IF NOT EXISTS "${part.schema}"; SET LOCAL search_path TO "${part.schema}"`);
    await db.exec(pgSchema(part.company ? part.schema : 'platform'));
    for (const t of tablesOf(part.company ? part.schema : 'platform')) {
      job.step = `${part.company ? `Company ${i} of ${companies.length}` : 'Platform data'}: ${t.name}`;
      done.push({ part, table: t.name, copied: await copyTable(db, part.schema, part.company, t) });
    }
  }

  job.step = 'Comparing row counts';
  for (const d of done) {
    const target = Number((await db.query(`SELECT COUNT(*) c FROM "${d.part.schema}"."${d.table}"`)).rows[0]!.c);
    if (target !== d.copied) throw new Refused(`The row count of ${d.table} in the target does not match what was sent. Nothing was kept.`);
    // Counted again at the source: a difference means something changed there while the copy ran.
    const source = Number(from(d.part.company, () => get<Count>(`SELECT COUNT(*) c FROM ${d.table}`))!.c);
    job.rows.push({ scope: d.part.scope, table: d.table, source, target });
  }
}

// ---- one copy at a time in this process (the advisory lock covers other instances)
let job: Job | null = null;
const status = () => job;
const running = () => !!job?.running;

// Starts a copy and returns at once; "done" settles when it is over. Null when one is already running.
function start(config: TargetConfig): { done: Promise<Job> } | null {
  if (running()) return null;
  const j: Job = job = { running: true, step: 'Connecting', companies: 0, rows: [], error: null, finished: null };
  const done = (async () => {
    let db: TargetDb | null = null;
    let committing = false;
    try {
      db = await connect(config);
      await db.exec('BEGIN');
      await write(db, j);
      committing = true;
      await db.exec('COMMIT');
    } catch (e) {
      await db?.exec('ROLLBACK').catch(() => {});
      j.rows = [];
      const outcome = committing
        ? 'The result could not be confirmed. Use "Test connection" to see what the target holds.'
        : 'Nothing was kept in the target.';
      j.error = e instanceof Refused ? e.message : `The copy failed (${j.step}). ${safeError(e)} ${outcome}`;
    } finally {
      await db?.close().catch(() => {});
      j.running = false;
      j.finished = new Date().toISOString();
    }
    return j;
  })();
  return { done };
}

export { parseTarget, safeError, inspect, start, status, running };
