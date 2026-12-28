// Each person's working hours and weekly work days. A row in employee_schedules applies from its effective_from
// date until a later one; a NULL field (or no row) means the organisation default from Settings.
import { all, setting } from './db';
import T from './time';

export interface Schedule { start: string; end: string; days: number[]; custom: boolean }
export interface ScheduleRow { effective_from: string; start_time: string | null; end_time: string | null; working_days: string | null }

const parseDays = (s: string) => String(s).split(',').filter(Boolean).map(Number); // 0 = Sunday

function defaults(): Schedule {
  return { start: setting('office_start'), end: setting('office_end'), days: parseDays(setting('working_days')), custom: false };
}

// Turns a stored row (or nothing) into the values that are actually in force.
function effective(row: Omit<ScheduleRow, 'effective_from'> | null | undefined, def = defaults()): Schedule {
  return {
    start: row?.start_time || def.start,
    end: row?.end_time || def.end,
    days: row?.working_days ? parseDays(row.working_days) : def.days,
    custom: !!(row && (row.start_time || row.end_time || row.working_days)),
  };
}

// One query for a list of people. Returns a lookup: (employeeId, date) -> schedule.
function load(employeeIds: number[]) {
  const def = defaults();
  const byEmp = new Map<number, { from: string; value: Schedule }[]>();
  if (employeeIds.length) {
    const rows = all<ScheduleRow & { employee_id: number }>(
      `SELECT employee_id,effective_from,start_time,end_time,working_days FROM employee_schedules
        WHERE employee_id IN (${employeeIds.map(() => '?').join(',')}) ORDER BY effective_from`, ...employeeIds);
    for (const r of rows) {
      if (!byEmp.has(r.employee_id)) byEmp.set(r.employee_id, []);
      byEmp.get(r.employee_id)!.push({ from: r.effective_from, value: effective(r, def) });
    }
  }
  return (employeeId: number, date: string): Schedule => {
    let found = def;
    for (const r of byEmp.get(Number(employeeId)) || []) {
      if (r.from > date) break;
      found = r.value;
    }
    return found;
  };
}

// Who has a holiday when: company-wide ones apply to everyone, a department's only to that department.
// Returns a lookup: (employeeId, date) -> true on that person's holiday.
function holidays(employeeIds: number[], from: string, to: string) {
  const company = new Set<string>(), byDept = new Map<number, Set<string>>(), deptOf = new Map<number, number | null>();
  if (employeeIds.length) {
    for (const h of all<Holiday>("SELECT start_date,end_date,department_id FROM calendar_events WHERE type='holiday' AND start_date<=? AND COALESCE(end_date,start_date)>=?", to, from)) {
      let days = company;
      if (h.department_id) {
        if (!byDept.has(h.department_id)) byDept.set(h.department_id, new Set());
        days = byDept.get(h.department_id)!;
      }
      for (const d of T.range(h.start_date < from ? from : h.start_date, (h.end_date || h.start_date) > to ? to : h.end_date || h.start_date)) days.add(d);
    }
    if (byDept.size) {
      for (const e of all<{ id: number; department_id: number | null }>(`SELECT id,department_id FROM employees WHERE id IN (${employeeIds.map(() => '?').join(',')})`, ...employeeIds)) deptOf.set(e.id, e.department_id);
    }
  }
  return (employeeId: number, date: string) => company.has(date) || !!byDept.get(deptOf.get(Number(employeeId)) || 0)?.has(date);
}
type Holiday = { start_date: string; end_date: string | null; department_id: number | null };

const scheduleFor = (employeeId: number, date: string) => load([employeeId])(employeeId, date);
const worksOn = (schedule: Schedule, date: string) => schedule.days.includes(T.dow(date));

export { defaults, effective, load, holidays, scheduleFor, worksOn };
