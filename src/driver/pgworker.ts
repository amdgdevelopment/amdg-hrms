// Worker thread that owns the Postgres connection. The main thread calls it synchronously
// (it blocks on a shared flag), so the rest of the app can keep using plain get()/all()/run().
import { workerData, parentPort, type MessagePort } from 'worker_threads';
import type { Client } from 'pg';
import type { PGlite } from '@electric-sql/pglite' with { 'resolution-mode': 'import' };
import type { DbError, WorkerData, WorkerReply, WorkerRequest, WorkerResult } from './types';

type Connection = { kind: 'pg'; c: Client } | { kind: 'pglite'; c: PGlite };
const data = workerData as WorkerData;

let clientPromise: Promise<Connection> | null = null;
let inTx = false; // a dropped connection inside a transaction cannot be retried safely
let searchPath: string | null = null; // schema the connection currently points at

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
      c.on('error', (e) => { console.error('[pg] connection error:', e.message); if (clientPromise && cached === c) { clientPromise = null; inTx = false; } });
      await c.connect();
      cached = c;
      searchPath = null;
      return { kind: 'pg', c };
    }
    const pglitePkg: string = '@electric-sql/pglite'; // kept out of Vercel's bundle on purpose: used only by the local test driver
    const { PGlite } = await import(pglitePkg) as typeof import('@electric-sql/pglite', { with: { 'resolution-mode': 'import' } });
    const db = new PGlite(data.dir || undefined, { parsers: { 20: (v: string) => parseInt(v, 10), 1700: (v: string) => parseFloat(v) } });
    await db.waitReady;
    return { kind: 'pglite', c: db };
  })();
  clientPromise.catch(() => { clientPromise = null; }); // a failed connect is retried on the next call
  return clientPromise;
}
let cached: Client | null = null;

const fixParams = (p: unknown[] | undefined) => (p || []).map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v));

const DROPPED = /terminat|ECONNRESET|EPIPE|ETIMEDOUT|timeout expired|not queryable|Connection ended|closed the connection|server closed/i; // 'timeout expired' = Neon compute still waking up

async function once(msg: WorkerRequest): Promise<WorkerResult> {
  const conn = await client();
  const c = conn.c;
  if (msg.schema && msg.schema !== searchPath) {
    await (c as Client).query(`SET search_path TO "${msg.schema}"`);
    searchPath = msg.schema;
  }
  if (msg.op === 'exec') {
    if (conn.kind === 'pg') await conn.c.query(msg.sql); else await conn.c.exec(msg.sql);
    if (/^\s*BEGIN/i.test(msg.sql)) inTx = true; else if (/^\s*(COMMIT|ROLLBACK)/i.test(msg.sql)) inTx = false;
    if (/^\s*ROLLBACK/i.test(msg.sql)) searchPath = null; // a rolled-back SET is undone too
    return { rows: [], rowCount: 0 };
  }
  const params = fixParams(msg.params);
  if (conn.kind === 'pg') {
    const r = await conn.c.query(msg.sql, params);
    return { rows: r.rows, rowCount: r.rowCount };
  }
  const r = await conn.c.query(msg.sql, params);
  return { rows: r.rows, rowCount: r.affectedRows !== undefined ? r.affectedRows : r.rows.length };
}

// Neon closes idle connections; reconnect once and retry, unless the drop happened in the middle of a transaction.
async function handle(msg: WorkerRequest): Promise<WorkerResult> {
  try { return await once(msg); }
  catch (e) {
    if (!DROPPED.test(String((e as DbError).message))) throw e;
    const wasInTx = inTx;
    try { if (cached) cached.end().catch(() => {}); } catch { /* already closed */ }
    cached = null; clientPromise = null; inTx = false;
    if (wasInTx) throw e;
    return once(msg);
  }
}

parentPort!.on('message', ({ port, sab }: { port: MessagePort; sab: SharedArrayBuffer }) => {
  const flag = new Int32Array(sab);
  port.on('message', async (msg: WorkerRequest) => {
    let out: WorkerReply;
    try { out = { ok: true, ...(await handle(msg)) }; }
    catch (e) { const { message, code, detail } = e as DbError; out = { ok: false, error: { message, code, detail } }; }
    port.postMessage(out);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
});
parentPort!.postMessage('ready');
