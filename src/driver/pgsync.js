// Synchronous facade over the async Postgres worker (see pgworker.js).
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const { toPg, addReturning } = require('./translate');
const tenant = require('../tenant');

// Static references so Vercel's file tracing bundles the driver packages with the worker.
if (process.env.DATABASE_URL || process.env.POSTGRES_URL) { try { require.resolve('pg'); } catch { /* optional */ } }

function create({ url, dir }, schemaFor) {
  const worker = new Worker(path.join(__dirname, 'pgworker.js'), { workerData: { url, dir } });
  worker.unref();
  worker.on('error', (e) => console.error('[db worker]', e));
  const { port1, port2 } = new MessageChannel();
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  worker.postMessage({ port: port2, sab }, [port2]);
  port1.unref();

  function call(msg) {
    Atomics.store(flag, 0, 0);
    port1.postMessage(msg);
    if (Atomics.wait(flag, 0, 0, 60000) === 'timed-out') throw new Error('The database did not answer in time.');
    const got = receiveMessageOnPort(port1);
    if (!got) throw new Error('No reply from the database worker.');
    const m = got.message;
    if (!m.ok) { const e = new Error(m.error.message); e.code = m.error.code; e.detail = m.error.detail; throw e; }
    return m;
  }

  let depth = 0;
  const ready = new Set();
  const send = (msg) => call({ ...msg, schema: tenant.key() });
  // Creates the company's schema and tables the first time this process touches it.
  function ensure() {
    const key = tenant.key();
    if (ready.has(key)) return;
    const own = depth === 0; // a lock keeps several cloud instances starting together from clashing
    if (own) { send({ op: 'exec', sql: 'BEGIN' }); send({ op: 'exec', sql: 'SELECT pg_advisory_xact_lock(7731)' }); }
    try {
      send({ op: 'exec', sql: `CREATE SCHEMA IF NOT EXISTS "${key}"` });
      send({ op: 'exec', sql: schemaFor(key) });
      if (own) send({ op: 'exec', sql: 'COMMIT' });
    } catch (e) { if (own) { try { send({ op: 'exec', sql: 'ROLLBACK' }); } catch { /* connection gone */ } } throw e; }
    ready.add(key);
  }
  const query = (sql, params) => { ensure(); return send({ op: 'query', sql, params }); };
  const drv = {
    dialect: 'pg',
    exec: (sql) => { ensure(); send({ op: 'exec', sql }); },
    get: (sql, ...p) => query(toPg(sql), p).rows[0],
    all: (sql, ...p) => query(toPg(sql), p).rows,
    run: (sql, ...p) => {
      const r = query(addReturning(toPg(sql)), p);
      return { changes: r.rowCount, lastInsertRowid: r.rows[0] ? r.rows[0].id : undefined };
    },
    tx(fn) {
      if (depth > 0) return fn(); // nested: join the outer transaction
      ensure();
      send({ op: 'exec', sql: 'BEGIN' }); depth = 1;
      try { const r = fn(); send({ op: 'exec', sql: 'COMMIT' }); return r; }
      catch (e) { try { send({ op: 'exec', sql: 'ROLLBACK' }); } catch { /* connection already gone */ } throw e; }
      finally { depth = 0; }
    },
    // Transaction-level advisory lock, released automatically at COMMIT / ROLLBACK.
    lockTx: () => drv.exec('SELECT pg_advisory_xact_lock(7731)'),
  };
  return drv;
}

module.exports = { create };
