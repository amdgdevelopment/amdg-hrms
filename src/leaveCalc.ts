import { get, all, run, ensureBalances } from './db';
import * as schedule from './schedule';
import T from './time';
import type { LeaveApplication, LeaveBalance, LeaveType } from './types/rows';

export type BalanceRow = LeaveBalance & { name: string; code: string; unlimited: number; remaining: number };

// Counts one person's leave days between from..to, skipping their weekly off days and holidays
// (company-wide ones and their own department's).
// halfDay: null | 'first' | 'second' (only valid when from === to).
function leaveDays(employeeId: number, from: string, to: string, halfDay: string | null) {
  const sch = schedule.load([employeeId]);
  const holiday = schedule.holidays([employeeId], from, to);
  let n = 0;
  for (const d of T.range(from, to)) if (!holiday(employeeId, d) && schedule.worksOn(sch(employeeId, d), d)) n++;
  if (halfDay && from === to && n === 1) return 0.5;
  return n;
}

function balanceRows(employeeId: number, year: number) {
  ensureBalances(employeeId, year);
  return all<BalanceRow>(
    `SELECT b.*, t.name, t.code, t.unlimited,
            (b.entitled + b.carried - b.used - b.pending) remaining
       FROM leave_balances b JOIN leave_types t ON t.id=b.leave_type_id
      WHERE b.employee_id=? AND b.year=? AND t.active=1 ORDER BY t.id`, employeeId, year);
}

// Move days between "pending" and "used" for the application's year.
// A leave that spans two years is booked against the year it starts in.
function adjust(app: Pick<LeaveApplication, 'employee_id' | 'leave_type_id' | 'from_date'>, { pending = 0, used = 0 }: { pending?: number; used?: number }) {
  const year = Number(app.from_date.slice(0, 4));
  ensureBalances(app.employee_id, year);
  run('UPDATE leave_balances SET pending=MAX(0,pending+?), used=MAX(0,used+?) WHERE employee_id=? AND leave_type_id=? AND year=?',
    pending, used, app.employee_id, app.leave_type_id, year);
}

function availableFor(employeeId: number, leaveTypeId: number, year: number) {
  ensureBalances(employeeId, year);
  const t = get<LeaveType>('SELECT unlimited FROM leave_types WHERE id=?', leaveTypeId);
  if (t && t.unlimited) return Infinity;
  const b = get<LeaveBalance>('SELECT entitled,carried,used,pending FROM leave_balances WHERE employee_id=? AND leave_type_id=? AND year=?', employeeId, leaveTypeId, year);
  return b ? b.entitled + b.carried - b.used - b.pending : 0;
}

export { leaveDays, balanceRows, adjust, availableFor };
