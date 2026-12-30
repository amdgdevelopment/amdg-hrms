import { all, setting } from './db';
import T from './time';
import type { Attendance, LeaveApplication, Punch } from './types/rows';
import * as schedule from './schedule';
import * as punchLib from './punches'; // punches imports this file too; both only use each other inside functions

// Status codes used in the monthly register
const CODES = {
  P: 'Present', LT: 'Late Arrival', HD: 'Half Day', A: 'Absent', L: 'On Leave', H: 'Holiday', W: 'Weekly Off', OD: 'Official Duty / WFH', '-': '',
};

export type Code = keyof typeof CODES;
type Leave = Pick<LeaveApplication, 'employee_id' | 'from_date' | 'to_date' | 'half_day' | 'days'>;
export interface Cell { code: Code; att: Attendance | null; leave: Leave | null; punches: Punch[] }

function workedHours(a: Attendance | null) {
  if (!a) return null;
  if (a.total_minutes > 0) return a.total_minutes / 60;
  if (!a.check_in || !a.check_out) return null;
  const m = T.mins(a.check_out) - T.mins(a.check_in);
  return m > 0 ? m / 60 : 0;
}

// Late / early flags computed from the person's scheduled timings on that date.
const graceMinutes = () => Number(setting('grace_minutes')) || 0;
// The same from a schedule and grace period already loaded, for many days at once.
function flagsFrom(sch: Pick<schedule.Schedule, 'start' | 'end'>, grace: number, checkIn: string | null, checkOut: string | null) {
  const start = T.mins(sch.start);
  const end = T.mins(sch.end);
  return {
    late: checkIn && T.mins(checkIn) > start + grace ? 1 : 0,
    early: checkOut && T.mins(checkOut) < end ? 1 : 0,
  };
}
const flagsFor = (employeeId: number, date: string, checkIn: string | null, checkOut: string | null) =>
  flagsFrom(schedule.scheduleFor(employeeId, date), graceMinutes(), checkIn, checkOut);

// Resolves attendance for many employees over a date list.
// Returns Map<empId, Map<date, {code, att, leave}>>
function matrix(employeeIds: number[], dates: string[]) {
  const out = new Map<number, Map<string, Cell>>();
  if (!employeeIds.length || !dates.length) return out;
  const from = dates[0]!, to = dates[dates.length - 1]!;
  const ph = employeeIds.map(() => '?').join(',');
  const att = all<Attendance>(`SELECT * FROM attendance WHERE date BETWEEN ? AND ? AND employee_id IN (${ph})`, from, to, ...employeeIds);
  const leaves = all<Leave>(
    `SELECT employee_id,from_date,to_date,half_day,days FROM leave_applications
      WHERE status='approved' AND from_date<=? AND to_date>=? AND employee_id IN (${ph})`, to, from, ...employeeIds);
  const sch = schedule.load(employeeIds);
  const holiday = schedule.holidays(employeeIds, from, to);
  const today = T.today();
  const halfHrs = Number(setting('half_day_hours')) || 4;

  const punchMap = punchLib.byAttendance(att.map((a) => a.id));
  const attBy = new Map<string, Attendance>();
  for (const a of att) attBy.set(`${a.employee_id}|${a.date}`, a);
  const leaveBy = new Map<string, Leave>();
  for (const l of leaves) for (const d of T.range(l.from_date < from ? from : l.from_date, l.to_date > to ? to : l.to_date)) leaveBy.set(`${l.employee_id}|${d}`, l);

  for (const id of employeeIds) {
    const m = new Map<string, Cell>();
    for (const d of dates) {
      const a = attBy.get(`${id}|${d}`);
      const l = leaveBy.get(`${id}|${d}`);
      // Not expected to work: a holiday for this person (company or own department), or their weekly off.
      const off = holiday(id, d) ? 'H' : schedule.worksOn(sch(id, d), d) ? null : 'W';
      let code: Code;
      if (d > today) code = '-';
      else if (a) {
        const h = workedHours(a);
        if (a.status === 'Official Duty' || a.status === 'Work From Home') code = 'OD';
        else if (h !== null && h < halfHrs && (a.check_out || d < today)) code = 'HD';
        else if (a.status === 'Half Day') code = 'HD';
        else code = a.late ? 'LT' : 'P';
      } else if (off) code = off; // a leave spanning a day off does not turn it into a leave day
      else if (l) code = l.half_day ? 'HD' : 'L';
      else code = 'A';
      m.set(d, { code, att: a || null, leave: l || null, punches: a ? punchMap.get(a.id) || [] : [] });
    }
    out.set(id, m);
  }
  return out;
}

function totals(map: Map<string, Cell>) {
  const t = { P: 0, LT: 0, HD: 0, A: 0, L: 0, H: 0, W: 0, OD: 0 };
  for (const v of map.values()) if (v.code !== '-') t[v.code]++;
  return Object.assign(t, { present: t.P + t.LT + t.OD + t.HD * 0.5 });
}

export { CODES, workedHours, flagsFor, flagsFrom, graceMinutes, matrix, totals };
