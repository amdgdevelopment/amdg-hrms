// Worker thread that owns the Postgres connection. The main thread calls it synchronously
// (it blocks on a shared flag), so the rest of the app can keep using plain get()/all()/run().
//
// The connection's own search_path is empty, so a statement can only reach tables inside a transaction that has
// named its schema with SET LOCAL. Postgres drops that setting at COMMIT / ROLLBACK.
import { workerData, parentPort, type MessagePort } from 'worker_threads';
import type { Client } from 'pg';
import type { PGlite } from '@electric-sql/pglite' with { 'resolution-mode': 'import' };
import type { DbError, WorkerData, WorkerReply, WorkerRequest, WorkerResult } from './types';

type Connection = { kind: 'pg'; c: Client } | { kind: 'pglite'; c: PGlite };
const data = workerData as WorkerData;

const NO_DEFAULT_SCHEMA = "SET search_path TO ''";
let clientPromise: Promise<Connection> | null = null;
let txScope: string | null = null; // whose transaction is open on the connection
let cached: Client | null = null;

function client(): Promise<Connection> {
  if (clientPromise) return clientPromise;
  clientPromise = (async (): Promise<Connection> => {
    if (data.url) {
      const { Client, types } = require('pg') as typeof import('pg');
      types.setTypeParser(20, (v: string) => parseInt(v, 10)); // int8 (COUNT etc.) -> number
      types.setTypeParser(1700, (v: string) => parseFloat(v)); // numeric -> number
      // Neon adds channel_binding=require to some URLs; the driver does not need it (TLS is already enforced).
      const url = data.url.replace(/([?&])channel_binding=[^&]*&?/, '$1').replace(/[?&]$/, '');
      const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
      const c = new Client({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, keepAlive: true, connectionTimeoutMillis: 12000 });
      c.on('error', (e) => { console.error('[pg] connection error:', e.message); if (cached === c) discard(); });
      await c.connect();
      cached = c;
      await c.query(NO_DEFAULT_SCHEMA);
      return { kind: 'pg', c };
    }
    const pglitePkg: string = '@electric-sql/pglite'; // kept out of Vercel's bundle on purpose: used only by the local test driver
    const { PGlite } = await import(pglitePkg) as typeof import('@electric-sql/pglite', { with: { 'resolution-mode': 'import' } });
    const db = new PGlite(data.dir || undefined, { parsers: { 20: (v: string) => parseInt(v, 10), 1700: (v: string) => parseFloat(v) } });
    await db.waitReady;
    await db.exec(NO_DEFAULT_SCHEMA);
    return { kind: 'pglite', c: db };
  })();
  clientPromise.catch(() => { clientPromise = null; }); // a failed connect is retried on the next call
  return clientPromise;
}

// Throws the connection away; the next call opens a new one. (The in-process test database has none to replace.)
function discard() {
  txScope = null;
  if (!data.url) return;
  const c = cached;
  cached = null; clientPromise = null;
  c?.end().catch(() => {});
}

// Which connection and search_path serve a scope. The one place to change when companies get their own database logins.
async function route(scope: string): Promise<{ conn: Connection; searchPath: string }> {
  if (!/^(platform|t_[1-9]\d*)$/.test(scope)) throw new Error('No company is selected for this database query.');
  return { conn: await client(), searchPath: `"${scope}"` };
}

// One or more statements without parameters.
async function script(conn: Connection, sql: string) {
  if (conn.kind === 'pg') await conn.c.query(sql); else await conn.c.exec(sql);
}

const fixParams = (p: unknown[]) => p.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v));

async function statement(conn: Connection, msg: WorkerRequest): Promise<WorkerResult> {
  if (msg.op === 'exec' || msg.op === 'provision') { await script(conn, msg.sql); return { rows: [], rowCount: 0 }; }
  if (msg.op !== 'query') throw new Error(`Unknown database operation: ${msg.op}`);
  const params = fixParams(msg.params);
  if (conn.kind === 'pg') {
    const r = await conn.c.query(msg.sql, params);
    return { rows: r.rows, rowCount: r.rowCount };
  }
  const r = await conn.c.query(msg.sql, params);
  return { rows: r.rows, rowCount: r.affectedRows !== undefined ? r.affectedRows : r.rows.length };
}

async function rollback(conn: Connection) {
  txScope = null;
  try { await script(conn, 'ROLLBACK'); } catch { discard(); } // a connection that cannot roll back is not used again
}

const DROPPED = /terminat|ECONNRESET|EPIPE|ETIMEDOUT|timeout expired|not queryable|Connection ended|closed the connection|server closed/i; // 'timeout expired' = Neon compute still waking up
const dropped = (e: unknown) => DROPPED.test(String((e as DbError).message));
const NONE: WorkerResult = { rows: [], rowCount: 0 };

// Neon closes idle connections. A call is sent again, once, only if the connection failed before its statement
// went out: after that it may already have run, and a second run could write twice.
async function beforeSending<T>(prepare: (retrying: boolean) => Promise<T>): Promise<T> {
  try { return await prepare(false); }
  catch (e) {
    if (!dropped(e)) throw e;
    discard();
    return prepare(true);
  }
}

// Opens a transaction for one scope. "first" runs inside it, before the schema is chosen.
const open = (scope: string, first?: (schema: string) => string) => beforeSending(async () => {
  const { conn, searchPath } = await route(scope);
  try { await script(conn, `BEGIN; ${first ? first(searchPath) : ''}SET LOCAL search_path TO ${searchPath}`); }
  catch (e) { await rollback(conn); throw e; }
  return conn;
});

async function commit(conn: Connection) {
  try { await script(conn, 'COMMIT'); }
  catch (e) { await rollback(conn); throw e; }
  finally { txScope = null; }
}

// A whole transaction around one statement, all within one message.
async function alone(msg: WorkerRequest, first?: (schema: string) => string): Promise<WorkerResult> {
  const conn = await open(msg.schema, first);
  let out: WorkerResult;
  try { out = await statement(conn, msg); }
  catch (e) { await rollback(conn); if (dropped(e)) discard(); throw e; }
  await commit(conn);
  return out;
}

// Creates a scope's schema and tables. The lock keeps several processes starting together from clashing.
const provision = (msg: WorkerRequest) => alone(msg, (schema) => `SELECT pg_advisory_xact_lock(7731); CREATE SCHEMA IF NOT EXISTS ${schema}; `);

const LOST = 'The database transaction was lost, so nothing more can be done in it.';

async function handle(msg: WorkerRequest): Promise<WorkerResult> {
  // Tests only: what the connection points at between calls.
  if (msg.op === 'idlePath') {
    const conn = await client();
    const r: { rows: unknown[] } = await (conn.c as Client).query('SHOW search_path');
    return { rows: r.rows, rowCount: r.rows.length };
  }
  if (msg.op === 'rollback') {
    if (txScope !== null) await rollback(await client()); // nothing to undo if the connection was replaced
    return NONE;
  }
  if (msg.op === 'begin') {
    if (txScope !== null) await rollback(await client());
    await open(msg.schema);
    txScope = msg.schema;
    return NONE;
  }
  const inTx = msg.op === 'commit' || ((msg.op === 'query' || msg.op === 'exec') && msg.tx);
  if (!inTx) return msg.op === 'provision' ? provision(msg) : alone(msg);
  if (txScope !== msg.schema) throw new Error(LOST);
  const conn = await client();
  if (txScope !== msg.schema) throw new Error(LOST); // the connection was replaced meanwhile
  if (msg.op === 'commit') { await commit(conn); return NONE; }
  try { return await statement(conn, msg); }
  catch (e) { if (dropped(e)) discard(); throw e; }
}

parentPort!.on('message', ({ port, sab }: { port: MessagePort; sab: SharedArrayBuffer }) => {
  const flag = new Int32Array(sab);
  port.on('message', async (msg: WorkerRequest) => {
    let out: WorkerReply;
    try { out = { id: msg.id, ok: true, ...(await handle(msg)) }; }
    catch (e) { const { message, code, detail } = e as DbError; out = { id: msg.id, ok: false, error: { message, code, detail } }; }
    port.postMessage(out);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
});
parentPort!.postMessage('ready');
