// Attendance from a CSV or Excel file: checked first, then written all or nothing. Entries are stored like manual ones
// (late / early flags, one interval a day, audit, Google Sheet), many at a time so that 1000 rows fit in one request.
import { all, run as exec, tx, drv } from './db';
import { auditMany, type AuditEntry } from './audit';
import * as att from './attendanceStatus';
import * as schedule from './schedule';
import * as punches from './punches';
import * as sheets from './sheets';
import { dateText, timeText, text, type Record_ } from './sheetFile';
import T from './time';
import type { Request } from 'express';
import type { Attendance } from './types/rows';

const STATUSES = ['Present', 'Half Day', 'Official Duty', 'Work From Home'];
const COLUMNS = ['Emp ID', 'Date (YYYY-MM-DD)', 'Check in (HH:MM)', 'Check out (HH:MM)', 'Status', 'Remarks'];
const REQUIRED = ['Emp ID', 'Date (YYYY-MM-DD)', 'Check in (HH:MM)', 'Check out (HH:MM)'];
const MAX_ROWS = 1000;

export interface RowError { line: number; message: string }
export interface Outcome { mode: 'check' | 'import'; done: boolean; total: number; add: number; update: number; skip: number; errors: RowError[] }
interface Entry { empId: number; date: string; checkIn: string | null; checkOut: string | null; status: string; remarks: string; before: Attendance | null }

const chunks = <T>(list: T[], size = 100) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const marks = (n: number) => Array(n).fill('?').join(',');

// Existing attendance of those people between the first and last date of the list.
function existing(entries: { empId: number; date: string }[]) {
  const out = new Map<string, Attendance>();
  if (!entries.length) return out;
  const ids = [...new Set(entries.map((e) => e.empId))];
  const dates = entries.map((e) => e.date).sort();
  for (const a of all<Attendance>(`SELECT * FROM attendance WHERE date BETWEEN ? AND ? AND employee_id IN (${marks(ids.length)})`, dates[0]!, dates[dates.length - 1]!, ...ids)) {
    out.set(`${a.employee_id}|${a.date}`, a);
  }
  return out;
}

function check(records: Record_[], overwrite: boolean) {
  const people = new Map(all<{ id: number; emp_code: string; track_attendance: number }>('SELECT id,emp_code,track_attendance FROM employees').map((e) => [e.emp_code.toUpperCase(), e]));
  const today = T.today();
  const errors: RowError[] = [], valid: Entry[] = [], seen = new Map<string, number>();
  for (const { line, cells } of records) {
    const bad: string[] = [];
    const code = text(cells['emp id']);
    const emp = people.get(code.toUpperCase());
    if (!emp) bad.push(code ? `Unknown Emp ID "${code.slice(0, 30)}".` : 'Emp ID is empty.');
    else if (!emp.track_attendance) bad.push('Attendance is not tracked for this person.');
    const date = dateText(cells.date);
    if (!date) bad.push('Date must be a real date as YYYY-MM-DD.');
    else if (date > today) bad.push('Date is in the future.');
    const checkIn = timeText(cells['check in']), checkOut = timeText(cells['check out']);
    if (checkIn === null) bad.push('Check in must be a time as HH:MM.');
    if (checkOut === null) bad.push('Check out must be a time as HH:MM.');
    if (checkIn === '' && checkOut === '') bad.push('Enter a check in and/or check out time.');
    if (checkIn && checkOut && checkOut < checkIn) bad.push('Check out is earlier than check in.');
    const given = text(cells.status);
    const status = given ? STATUSES.find((s) => s.toLowerCase() === given.toLowerCase()) : 'Present';
    if (!status) bad.push(`Status must be one of: ${STATUSES.join(', ')}.`);
    const remarks = text(cells.remarks);
    if (remarks.length > 500) bad.push('Remarks can be at most 500 characters.');
    if (emp && date) {
      const key = `${emp.id}|${date}`;
      const first = seen.get(key);
      if (first) bad.push(`Same person and date as row ${first}.`); else seen.set(key, line);
    }
    if (bad.length) { errors.push({ line, message: bad.join(' ') }); continue; }
    valid.push({ empId: emp!.id, date: date!, checkIn: checkIn || null, checkOut: checkOut || null, status: status!, remarks: remarks || 'Imported from file', before: null });
  }
  const have = existing(valid);
  for (const e of valid) e.before = have.get(`${e.empId}|${e.date}`) || null;
  return { errors, write: overwrite ? valid : valid.filter((e) => !e.before), add: valid.filter((e) => !e.before).length, update: overwrite ? valid.filter((e) => e.before).length : 0, skip: overwrite ? 0 : valid.filter((e) => e.before).length };
}

function write(req: Request, entries: Entry[]) {
  const sch = schedule.load([...new Set(entries.map((e) => e.empId))]);
  const grace = att.graceMinutes();
  const now = T.stamp();
  for (const part of chunks(entries)) {
    exec(`INSERT INTO attendance(employee_id,date,check_in,check_out,status,late,early,total_minutes,source,remarks,created_at,updated_at)
      VALUES ${part.map(() => `(${marks(12)})`).join(',')}
      ON CONFLICT(employee_id,date) DO UPDATE SET check_in=excluded.check_in,check_out=excluded.check_out,status=excluded.status,late=excluded.late,
        early=excluded.early,total_minutes=excluded.total_minutes,source=excluded.source,remarks=excluded.remarks,updated_at=excluded.updated_at`,
    ...part.flatMap((e) => {
      const f = att.flagsFrom(sch(e.empId, e.date), grace, e.checkIn, e.checkOut);
      const worked = e.checkIn && e.checkOut ? Math.max(0, punches.secs(e.checkOut) - punches.secs(e.checkIn)) : 0;
      return [e.empId, e.date, e.checkIn, e.checkOut, e.status, f.late, f.early, Math.round(worked / 60), 'import', e.remarks, now, now];
    }));
  }
  const saved = existing(entries);
  const rows = entries.map((e) => ({ e, id: saved.get(`${e.empId}|${e.date}`)!.id }));
  for (const part of chunks(rows)) {
    exec(`DELETE FROM attendance_punches WHERE attendance_id IN (${marks(part.length)})`, ...part.map((r) => r.id));
    exec(`INSERT INTO attendance_punches(attendance_id,employee_id,date,in_time,out_time) VALUES ${part.map(() => '(?,?,?,?,?)').join(',')}`,
      ...part.flatMap(({ e, id }) => [id, e.empId, e.date, e.checkIn, e.checkOut]));
  }
  auditMany(req, rows.map(({ e, id }): AuditEntry => ({
    action: 'attendance_correction', entity: 'attendance', entityId: id,
    details: {
      employee_id: e.empId, date: e.date, before: e.before ? { in: e.before.check_in, out: e.before.check_out, status: e.before.status } : null,
      after: { in: e.checkIn, out: e.checkOut, status: e.status }, reason: e.remarks, source: 'import',
    },
  })));
  return rows.map((r) => r.id);
}

function run(req: Request, records: Record_[], { write: save, overwrite, filename }: { write: boolean; overwrite: boolean; filename: string }): Outcome {
  let ids: number[] = [];
  const out = tx((): Outcome => {
    if (save) drv.lockTx();
    const { errors, write: entries, add, update, skip } = check(records, overwrite);
    const done = save && !errors.length;
    if (done && entries.length) ids = write(req, entries);
    if (done) auditMany(req, [{ action: 'attendance_import', entity: 'attendance', details: { file: filename.slice(0, 120), added: add, updated: update, skipped: skip } }]);
    return { mode: save ? 'import' : 'check', done, total: records.length, add, update, skip, errors };
  });
  sheets.enqueueMany(ids); // after the commit: nothing is sent for an import that failed
  return out;
}

export { STATUSES, COLUMNS, REQUIRED, MAX_ROWS, run };
