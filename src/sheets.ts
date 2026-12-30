// Pushes attendance rows to the Google Sheet through an Apps Script web app.
// The portal database stays the source of truth; failures are queued and retried.
import { get, all, run, setting } from './db';
import T from './time';
import type { Attendance, Company, Count, SheetQueueEntry } from './types/rows';
import * as punchLib from './punches';
import * as tenant from './tenant';
import * as saas from './saas';
let waitUntil: ((p: Promise<unknown>) => void) | null = null;
try { ({ waitUntil } = require('@vercel/functions') as typeof import('@vercel/functions')); } catch { /* not on Vercel */ }
// On serverless the function may freeze once the response is sent, so keep it alive until the sheet send finishes.
const background = (p: Promise<unknown>) => { const q = p.catch(() => {}); if (process.env.VERCEL && waitUntil) waitUntil(q); };

function config() {
  return {
    // Per company only: a shared fallback would put every company's attendance in one sheet.
    url: setting('sheets_webhook_url') || '',
    secret: setting('sheets_secret') || '',
  };
}

function rowFor(attId: number) {
  const a = get<Attendance & { emp_code: string; name: string; department: string | null; designation: string | null }>(
    `SELECT a.*, e.emp_code, e.name, d.name department, g.name designation
       FROM attendance a JOIN employees e ON e.id=a.employee_id
       LEFT JOIN departments d ON d.id=e.department_id
       LEFT JOIN designations g ON g.id=e.designation_id WHERE a.id=?`, attId);
  if (!a) return null;
  return {
    date: a.date, empCode: a.emp_code, name: a.name, department: a.department || '', designation: a.designation || '',
    checkIn: a.check_in || '', checkOut: a.check_out || '',
    totalHours: a.total_minutes ? T.fmtDur(a.total_minutes) : '',
    log: punchLib.intervals(a.id).map((p) => `${(p.in_time || '?').slice(0, 5)}-${p.out_time ? p.out_time.slice(0, 5) : 'in'}`).join(' | '),
    status: a.late ? 'Late Arrival' : a.status, late: !!a.late, early: !!a.early,
    source: a.source, remarks: a.remarks || '', recordedAt: a.updated_at || a.created_at,
  };
}

async function post(payload: { action: 'upsert' | 'clear' | 'ping'; row?: ReturnType<typeof rowFor> }): Promise<{ ok: boolean; error?: string; message?: string }> {
  const { url, secret } = config();
  if (!url) throw new Error('Google Sheet webhook URL is not configured');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // avoids CORS preflight semantics on Apps Script
    body: JSON.stringify({ secret, ...payload }),
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text) as { ok: boolean; error?: string; message?: string }; } catch { throw new Error(`Unexpected reply from Google (${res.status}). Check the script is deployed for "Anyone".`); }
  if (!j.ok) throw new Error(j.error || 'Google Sheet rejected the request');
  return j;
}

const included = () => saas.hasModule(tenant.current(), 'sheets');
// Queues many rows at once and sends them in one background run.
function enqueueMany(ids: number[]) {
  if (!ids.length || !included()) return;
  const now = T.stamp();
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    run(`INSERT INTO sheet_sync_queue(attendance_id,created_at) VALUES ${part.map(() => '(?,?)').join(',')}`, ...part.flatMap((id) => [id, now]));
  }
  background(flush());
}
const enqueue = (attId: number) => enqueueMany([attId]);

const flushing = new Set<string>(); // companies being sent right now
async function flush() {
  const key = tenant.key();
  if (flushing.has(key) || !config().url || !included()) return { sent: 0 };
  flushing.add(key);
  let sent = 0;
  try {
    // Only the newest queue entry per attendance row matters; older ones are collapsed.
    const pending = all<SheetQueueEntry>('SELECT id,attendance_id FROM sheet_sync_queue WHERE done=0 ORDER BY id LIMIT 200');
    const seen = new Set<number>();
    for (const q of pending.slice().reverse()) {
      if (seen.has(q.attendance_id)) { run('UPDATE sheet_sync_queue SET done=1,synced_at=? WHERE id=?', T.stamp(), q.id); continue; }
      seen.add(q.attendance_id);
    }
    for (const q of pending) {
      const cur = get<SheetQueueEntry>('SELECT done FROM sheet_sync_queue WHERE id=?', q.id);
      if (cur!.done) continue;
      const row = rowFor(q.attendance_id);
      if (!row) { run('UPDATE sheet_sync_queue SET done=1 WHERE id=?', q.id); continue; }
      try {
        await post({ action: 'upsert', row });
        run('UPDATE sheet_sync_queue SET done=1,synced_at=?,attempts=attempts+1,last_error=NULL WHERE id=?', T.stamp(), q.id);
        sent++;
      } catch (e) {
        run('UPDATE sheet_sync_queue SET attempts=attempts+1,last_error=? WHERE id=?', String((e as Error).message).slice(0, 300), q.id);
        break; // stop on first failure, retry later
      }
    }
  } finally { flushing.delete(key); }
  return { sent };
}

function status() {
  return {
    configured: !!config().url,
    pending: get<Count>('SELECT COUNT(*) c FROM sheet_sync_queue WHERE done=0')!.c,
    lastError: get<SheetQueueEntry>('SELECT last_error FROM sheet_sync_queue WHERE done=0 AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1')?.last_error || null,
  };
}

async function test() { return post({ action: 'ping' }); }

// Remove every attendance row from the Google Sheet (keeps the header row). Needs the current script version.
async function clearSheet() { return post({ action: 'clear' }); }

// Re-queue every attendance row of a month (e.g. after fixing the webhook).
function requeueMonth(ym: string) {
  const rows = all<Attendance>('SELECT id FROM attendance WHERE date LIKE ?', ym + '%');
  for (const r of rows) run('INSERT INTO sheet_sync_queue(attendance_id,created_at) VALUES(?,?)', r.id, T.stamp());
  background(flush());
  return rows.length;
}

function flushAll() {
  for (const c of tenant.platform(() => all<Company>("SELECT * FROM companies WHERE status='active'"))) tenant.runAs(c, () => flush().catch(() => {}));
}
function start() { setInterval(() => { try { flushAll(); } catch (e) { console.error('[sheets]', (e as Error).message); } }, 120000).unref(); }

export { enqueue, enqueueMany, flush, status, test, clearSheet, requeueMonth, start };
