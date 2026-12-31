// Synchronous facade over the async Postgres worker (see pgworker.js).
import path from 'path';
import { Worker, MessageChannel, receiveMessageOnPort } from 'worker_threads';
import { toPg, addReturning } from './translate';
import * as tenant from '../tenant';
import type { Driver, SqlParam, WorkerCall, WorkerData, WorkerReply, WorkerResult } from './types';

// Static references so Vercel's file tracing bundles the driver packages with the worker.
if (process.env.DATABASE_URL || process.env.POSTGRES_URL) { try { require.resolve('pg'); } catch { /* optional */ } }

export interface PgDriver extends Driver {
  idlePath(): string; // tests only: the search_path of the connection between calls
}

// "limit" is given only by tests, which shorten it.
function create({ url, dir }: WorkerData, schemaFor: (key: string) => string, limit = { timeoutMs: 60000 }): PgDriver {
  const ready = new Set<string>();
  function spawn() {
    const worker = new Worker(path.join(__dirname, 'pgworker.js'), { workerData: { url, dir } satisfies WorkerData });
    worker.unref();
    worker.on('error', (e) => console.error('[db worker]', e));
    const { port1, port2 } = new MessageChannel();
    const sab = new SharedArrayBuffer(4);
    worker.postMessage({ port: port2, sab }, [port2]);
    port1.unref();
    return { worker, port: port1, flag: new Int32Array(sab) };
  }
  let link = spawn();
  let calls = 0;

  function call(msg: WorkerCall): WorkerResult {
    const { worker, port, flag } = link;
    const id = ++calls;
    port.postMessage({ ...msg, id });
    const deadline = Date.now() + limit.timeoutMs;
    for (;;) {
      Atomics.store(flag, 0, 0); // before looking, so a reply arriving now still wakes the wait
      const got = receiveMessageOnPort(port);
      if (got) {
        const m = got.message as WorkerReply;
        if (m.id !== id) continue; // the answer to another call, possibly another company's: never used
        if (!m.ok) { const { message, code, detail } = m.error; throw Object.assign(new Error(message), { code, detail }); }
        return m;
      }
      if (Atomics.wait(flag, 0, 0, Math.max(0, deadline - Date.now())) === 'timed-out') break;
    }
    // The worker is still busy with this call. It is stopped with its connection and its reply channel,
    // so nothing it does later can reach the next call.
    port.close();
    worker.terminate().catch(() => {});
    ready.clear();
    link = spawn();
    throw new Error('The database did not answer in time.');
  }

  let open: string | null = null; // whose transaction is running
  // Creates the company's schema and tables the first time this process touches it.
  function provision(scope: string) {
    if (ready.has(scope)) return;
    call({ op: 'provision', schema: scope, sql: schemaFor(scope) });
    ready.add(scope);
  }
  // The scope of the next statement, its tables in place.
  function scoped() {
    const schema = tenant.statementKey(open);
    if (open === null) provision(schema);
    return schema;
  }
  const query = (sql: string, params: SqlParam[]) => { const schema = scoped(); return call({ op: 'query', schema, sql, params, tx: open !== null }); };
  const drv: PgDriver = {
    dialect: 'pg',
    exec: (sql: string) => { const schema = scoped(); call({ op: 'exec', schema, sql, tx: open !== null }); },
    get: <T>(sql: string, ...p: SqlParam[]) => query(toPg(sql), p).rows[0] as T | undefined,
    all: <T>(sql: string, ...p: SqlParam[]) => query(toPg(sql), p).rows as T[],
    run: (sql: string, ...p: SqlParam[]) => {
      const r = query(addReturning(toPg(sql)), p);
      const first = r.rows[0] as { id?: number } | undefined;
      return { changes: r.rowCount as number, lastInsertRowid: first ? first.id : undefined };
    },
    tx<T>(fn: () => T): T {
      const schema = scoped();
      if (open !== null) return fn(); // nested: join the outer transaction
      call({ op: 'begin', schema });
      open = schema;
      try { const r = fn(); call({ op: 'commit', schema }); return r; }
      catch (e) { try { call({ op: 'rollback', schema }); } catch { /* connection already gone */ } throw e; }
      finally { open = null; }
    },
    // Transaction-level advisory lock, released automatically at COMMIT / ROLLBACK.
    lockTx: () => drv.exec('SELECT pg_advisory_xact_lock(7731)'),
    idlePath: () => String((call({ op: 'idlePath', schema: '' }).rows[0] as { search_path: string }).search_path),
  };
  return drv;
}

export { create };
