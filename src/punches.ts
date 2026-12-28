// Multiple check-in / check-out pairs per day. Each pair is an "interval" in attendance_punches.
// The attendance row is a summary: first check-in, last check-out and total worked minutes.
import { get, all, run, tx, setting } from './db';
import T from './time';
import type { Attendance, Punch } from './types/rows';

export interface Position { dist?: number | null; lat?: number; lng?: number }
type Saved = { id: number; kind: 'in' | 'out'; first?: boolean; late?: boolean; missingIn?: boolean };
export type ScanResult =
  | { ok: false; title: string; message: string }
  | ({ ok: true; now: string; row: Attendance; total: number } & Saved);
import * as status from './attendanceStatus';

const secs = (t: string) => { const [h, m, s] = String(t).split(':').map(Number) as [number, number?, number?]; return h * 3600 + (m || 0) * 60 + (s || 0); };
const gapMinutes = () => Number(setting('min_checkout_minutes')) || 5;

function intervals(attId: number) {
  return all<Punch>('SELECT * FROM attendance_punches WHERE attendance_id=? ORDER BY id', attId);
}

// Re-apply late / early to a day already recorded (after that person's timings for the day change).
// Returns the attendance row id, or null if nothing is recorded for that day.
function refreshFlags(employeeId: number, date: string): number | null {
  const a = get<Attendance>('SELECT id,check_in,check_out FROM attendance WHERE employee_id=? AND date=?', employeeId, date);
  if (!a) return null;
  const f = status.flagsFor(employeeId, date, a.check_in, a.check_out);
  run('UPDATE attendance SET late=?,early=?,updated_at=? WHERE id=?', f.late, f.early, T.stamp(), a.id);
  return a.id;
}

// Re-derive the summary columns from the intervals.
function recompute(attId: number): Attendance {
  const rows = intervals(attId);
  const firstIn = rows.find((r) => r.in_time);
  const last = rows[rows.length - 1];
  let total = 0;
  for (const r of rows) if (r.in_time && r.out_time && secs(r.out_time) > secs(r.in_time)) total += secs(r.out_time) - secs(r.in_time);
  const checkOut = last && last.out_time ? last.out_time : null;
  const day = get<Attendance>('SELECT employee_id,date FROM attendance WHERE id=?', attId);
  const early = day && checkOut ? status.flagsFor(day.employee_id, day.date, null, checkOut).early : 0;
  run('UPDATE attendance SET check_in=?,check_out=?,total_minutes=?,early=?,updated_at=? WHERE id=?',
    firstIn ? firstIn.in_time : null, checkOut, Math.round(total / 60), early, T.stamp(), attId);
  return get<Attendance>('SELECT * FROM attendance WHERE id=?', attId)!;
}

// Replace all intervals of a day with one (used by manual entries and approved corrections).
function setSingle(attId: number, employeeId: number, date: string, inTime: string | null, outTime: string | null) {
  run('DELETE FROM attendance_punches WHERE attendance_id=?', attId);
  run('INSERT INTO attendance_punches(attendance_id,employee_id,date,in_time,out_time) VALUES(?,?,?,?,?)', attId, employeeId, date, inTime || null, outTime || null);
  return recompute(attId);
}

// A scan by an employee. mode = 'in' | 'out' | 'both' (the session type shown on the office screen).
function scan(employeeId: number, mode: 'in' | 'out' | 'both', ip: string | undefined, geo: Position | null = null): ScanResult {
  const dist = geo && geo.dist !== undefined ? geo.dist : null;
  const lat = geo && Number.isFinite(geo.lat) ? geo.lat : null;
  const lng = geo && Number.isFinite(geo.lng) ? geo.lng : null;
  const today = T.today(), now = T.nowTime();
  let a: { id: number; late?: number } | undefined = get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', employeeId, today);
  const rows = a ? intervals(a.id) : [];
  const open = rows.length && !rows[rows.length - 1]!.out_time ? rows[rows.length - 1]! : null;
  const last = rows[rows.length - 1] || null;
  const lastPunch = open ? open.in_time : last ? last.out_time : null;
  const sinceLast = lastPunch ? (secs(now) - secs(lastPunch)) / 60 : Infinity;
  const wait = Math.ceil(gapMinutes() - sinceLast);

  const action = mode === 'both' ? (open ? 'out' : 'in') : mode;
  if (action === 'in' && open) return { ok: false, title: 'Already checked in', message: `You are already checked in (since ${T.fmtTime(open.in_time)}). Use a check-out scan when you leave.` };
  if (action === 'out' && !open && rows.length) return { ok: false, title: 'Already checked out', message: `You already checked out today at ${T.fmtTime(last!.out_time)}.` };
  if (lastPunch && wait > 0) {
    return { ok: false, title: 'Too soon', message: open
      ? `You checked in at ${T.fmtTime(open.in_time)}. You can check out in ${wait} minute(s).`
      : `You checked out at ${T.fmtTime(last!.out_time)}. You can check in again in ${wait} minute(s).` };
  }

  const out = tx((): Saved => {
    if (action === 'in') {
      const first = !rows.length;
      if (!a) {
        const f = status.flagsFor(employeeId, today, now, null);
        const r = run(`INSERT INTO attendance(employee_id,date,status,late,source,in_ip,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
          employeeId, today, 'Present', f.late, 'qr', ip, T.stamp(), T.stamp());
        a = { id: Number(r.lastInsertRowid), late: f.late };
      } else if (first) { // row existed without intervals (e.g. older data): late flag from this first check-in
        a.late = status.flagsFor(employeeId, today, now, null).late;
        run('UPDATE attendance SET late=?,source=?,in_ip=? WHERE id=?', a.late, 'qr', ip, a.id);
      }
      run('INSERT INTO attendance_punches(attendance_id,employee_id,date,in_time,in_ip,in_dist,in_lat,in_lng) VALUES(?,?,?,?,?,?,?,?)', a.id, employeeId, today, now, ip, dist, lat, lng);
      return { id: a.id, kind: 'in', first, late: first ? !!a.late : false };
    }
    if (!a) { // check-out with no check-in at all today: keep the record, flag it for review
      const r = run(`INSERT INTO attendance(employee_id,date,status,source,remarks,out_ip,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
        employeeId, today, 'Present', 'qr', 'Check-in missing', ip, T.stamp(), T.stamp());
      a = { id: Number(r.lastInsertRowid) };
      run('INSERT INTO attendance_punches(attendance_id,employee_id,date,out_time,out_ip,out_dist,out_lat,out_lng) VALUES(?,?,?,?,?,?,?,?)', a.id, employeeId, today, now, ip, dist, lat, lng);
      return { id: a.id, kind: 'out', missingIn: true };
    }
    run('UPDATE attendance_punches SET out_time=?,out_ip=?,out_dist=?,out_lat=?,out_lng=? WHERE id=?', now, ip, dist, lat, lng, open!.id);
    return { id: a.id, kind: 'out' };
  });
  const row = recompute(out.id);
  return { ok: true, ...out, now, row, total: row.total_minutes };
}

// Attach interval lists to attendance rows: Map<attendance_id, intervals[]>
function byAttendance(ids: number[]) {
  const m = new Map<number, Punch[]>();
  if (!ids.length) return m;
  for (const r of all<Punch>(`SELECT * FROM attendance_punches WHERE attendance_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids)) {
    if (!m.has(r.attendance_id)) m.set(r.attendance_id, []);
    m.get(r.attendance_id)!.push(r);
  }
  return m;
}

export { scan, recompute, refreshFlags, setSingle, intervals, byAttendance, secs };
