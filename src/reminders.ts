// Timed notifications: holidays, attendance not marked, missed check-outs and the administrators' daily list.
// Every send is recorded in the company's reminders_sent table, so restarts and repeated runs never repeat one.
// Only the current day is looked at (yesterday for a missed check-out): nothing piles up after downtime.
// An always-on server runs the job itself (see server.ts); on Vercel a scheduler calls it (see routes/cron.ts).
import { get, all, run, tx, setting, setSetting } from './db';
import * as tenant from './tenant';
import * as saas from './saas';
import { notify } from './notify';
import * as schedule from './schedule';
import T from './time';
import type { CalendarEvent, Company, Id } from './types/rows';

const AFTER_GRACE = 30; // minutes
const LAST_RUN = 23 * 60 + 30; // the daily list goes by now, however late someone starts

// True the first time only.
const claim = (kind: string, ref: string, userId: number) => Number(
  run('INSERT OR IGNORE INTO reminders_sent(kind,ref,user_id,created_at) VALUES(?,?,?,?)', kind, ref, userId, T.stamp()).changes) === 1;
// Recorded and sent together: a failure in between leaves neither.
const once = (kind: string, ref: string, userId: number, title: string, body: string, link: string) =>
  tx(() => { if (claim(kind, ref, userId)) notify(userId, title, body, link); });

// Approved leave on that day: 'first' or 'second' for a half day, 'full' otherwise, null when there is none.
const leaveOn = (employeeId: number, date: string) => {
  const l = get<{ half_day: string | null }>("SELECT half_day FROM leave_applications WHERE employee_id=? AND status='approved' AND from_date<=? AND to_date>=?", employeeId, date, date);
  return l ? l.half_day || 'full' : null;
};
// A second-half leave still has a working morning.
const morningOff = (employeeId: number, date: string) => ['full', 'first'].includes(leaveOn(employeeId, date) || '');
// A company-wide holiday, or one for this person's own department.
const onHoliday = (employeeId: number, date: string) => !!get(
  `SELECT 1 FROM calendar_events WHERE type='holiday' AND start_date<=? AND COALESCE(end_date,start_date)>=?
      AND (department_id IS NULL OR department_id=(SELECT department_id FROM employees WHERE id=?))`, date, date, employeeId);

// Called for the first check-in of a day when it is late.
function lateCheckIn(userId: number, employeeId: number, time: string) {
  const today = T.today();
  if (!schedule.worksOn(schedule.scheduleFor(employeeId, today), today) || onHoliday(employeeId, today) || morningOff(employeeId, today)) return;
  once('late', today, userId, 'Late check-in', `You checked in at ${T.fmtTime(time)} on ${T.fmtDate(today)}, after the grace period.`, '/attendance/my');
}

// Everyone concerned is told the day before, once their own working hours have begun.
function holidayReminders(date: string, now: number) {
  const tomorrow = T.addDays(date, 1);
  for (const h of all<CalendarEvent>("SELECT id,title,start_date,department_id FROM calendar_events WHERE type='holiday' AND start_date=?", tomorrow)) {
    const people = h.department_id
      ? all<Person>("SELECT u.id user_id, e.id employee_id FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.status='active' AND e.department_id=?", h.department_id)
      : all<Person>("SELECT u.id user_id, e.id employee_id FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.status='active'");
    const sch = schedule.load(people.map((p) => p.employee_id));
    for (const p of people) {
      if (now < T.mins(sch(p.employee_id, date).start)) continue;
      once('holiday', `${h.id}:${tomorrow}`, p.user_id, `Holiday tomorrow: ${h.title}`, T.fmtDate(tomorrow), `/calendar?date=${tomorrow}`);
    }
  }
}

type Person = { user_id: number; employee_id: number };
type Tracked = Person & { name: string; check_in: string | null; check_out: string | null; late: number | null; marked: number | null };
// Active people who mark attendance and had joined by that day, with their record for it.
const tracked = (date: string) => all<Tracked>(
  `SELECT u.id user_id, e.id employee_id, e.name, a.check_in, a.check_out, a.late, a.id marked
     FROM users u JOIN employees e ON e.id=u.employee_id
     LEFT JOIN attendance a ON a.employee_id=e.id AND a.date=?
    WHERE u.status='active' AND e.track_attendance=1 AND (e.doj IS NULL OR e.doj<=?) ORDER BY e.name`, date, date);

// Runs inside one company's context. "now" is minutes after midnight. Hours and work days are each person's own.
function forCompany(date: string, now: number) {
  holidayReminders(date, now);
  // Holidays are calendar notices; the rest is attendance, which nobody can act on while a Free company is over its limit.
  if (!saas.hasModule(tenant.current(), 'attendance') || saas.overLimit(tenant.current()!)) return;
  const today = tracked(date);
  const sch = schedule.load(today.map((p) => p.employee_id));
  const mine = (p: Person) => sch(p.employee_id, date);
  const working = (p: Person) => schedule.worksOn(mine(p), date);

  const yesterday = T.addDays(date, -1);
  const todayOf = new Map(today.map((p) => [p.employee_id, p]));
  for (const p of tracked(yesterday)) {
    const t = todayOf.get(p.employee_id);
    if (!t || !working(t) || now < T.mins(mine(t).start)) continue;
    if (!p.check_in || p.check_out || leaveOn(p.employee_id, date) === 'full' || onHoliday(p.employee_id, date)) continue;
    once('checkout', yesterday, p.user_id, 'Check-out missing', `No check-out was recorded on ${T.fmtDate(yesterday)}. You can ask for a correction.`, '/corrections');
  }

  const grace = (Number(setting('grace_minutes')) || 0) + AFTER_GRACE;
  const dueAt = (p: Person) => T.mins(mine(p).start) + grace;
  const people = today.filter((p) => working(p) && !morningOff(p.employee_id, date) && !onHoliday(p.employee_id, date));
  for (const p of people) {
    if (p.marked || now < dueAt(p) || now >= T.mins(mine(p).end)) continue;
    once('unmarked', date, p.user_id, 'Attendance not marked', `Your attendance for ${T.fmtDate(date)} has not been marked yet.`, '/scan');
  }

  // One list a day for the administrators, when everyone expected today is due.
  if (!people.length || now < Math.min(Math.max(...people.map(dueAt)), LAST_RUN)) return;
  const missing = people.filter((p) => !p.marked && now >= dueAt(p));
  const late = people.filter((p) => p.late);
  if (!missing.length && !late.length) return;
  const body = [
    missing.length ? `Not marked: ${missing.map((p) => p.name).join(', ')}.` : '',
    late.length ? `Late: ${late.map((p) => `${p.name} (${T.fmtTime(p.check_in)})`).join(', ')}.` : '',
  ].filter(Boolean).join(' ');
  for (const u of all<Id>("SELECT id FROM users WHERE role='admin' AND status='active'")) once('digest', date, u.id, 'Attendance today', body, `/attendance?date=${date}`);
}

// One pass over every company that may use the portal. Tests pass the time. A pass that reaches "until" (a clock time
// in ms) stops between companies, and the next one carries on from there. True when every company was looked at.
async function tick(at: Date = new Date(), until = Infinity) {
  const date = T.today(at), now = T.mins(T.nowTime(at));
  const { companies, after } = tenant.platform(() => ({
    companies: all<Company>('SELECT * FROM companies ORDER BY id'),
    after: Number(get<{ value: string }>("SELECT value FROM settings WHERE key='reminder_cursor'")?.value) || 0,
  }));
  const remember = (id: number) => { if (id !== after) tenant.platform(() => setSetting('reminder_cursor', id)); };
  let last = after;
  for (const company of [...companies.filter((c) => c.id > after), ...companies.filter((c) => c.id <= after)]) {
    if (Date.now() >= until) { remember(last); return false; }
    last = company.id;
    if (!saas.usable(company, date)) continue;
    try { tenant.runAs(company, () => forCompany(date, now)); }
    catch (e) { console.error(`[reminders] company ${company.id}:`, (e as Error).message); }
    await new Promise((next) => setImmediate(next)); // let requests in between companies
  }
  remember(0);
  return true;
}

function start() {
  const go = () => { tick().catch((e: Error) => console.error('[reminders]', e.message)); };
  setTimeout(go, 10000).unref();
  setInterval(go, 5 * 60000).unref();
}

export { tick, start, lateCheckIn };
