// All dates are handled as 'YYYY-MM-DD' strings and times as 'HH:MM:SS' strings
// in the organisation's configured timezone.
const TZ = process.env.TZ_NAME || 'Asia/Kolkata';

const fmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function parts(d: Date = new Date()) {
  const o: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const p of fmt.formatToParts(d)) o[p.type] = p.value;
  return o;
}
const today = (d?: Date) => { const p = parts(d); return `${p.year}-${p.month}-${p.day}`; };
const nowTime = (d?: Date) => { const p = parts(d); return `${p.hour}:${p.minute}:${p.second}`; };
const stamp = (d?: Date) => `${today(d)} ${nowTime(d)}`;
const thisMonth = () => today().slice(0, 7);
const thisYear = () => Number(today().slice(0, 4));

const toUTC = (s: string) => new Date(s + 'T00:00:00Z');
const fromUTC = (d: Date) => d.toISOString().slice(0, 10);
function addDays(s: string, n: number) { const d = toUTC(s); d.setUTCDate(d.getUTCDate() + n); return fromUTC(d); }
const dow = (s: string) => toUTC(s).getUTCDay(); // 0 = Sunday
function daysInMonth(ym: string) { const [y, m] = ym.split('-').map(Number) as [number, number]; return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function monthDates(ym: string) {
  return Array.from({ length: daysInMonth(ym) }, (_, i) => `${ym}-${String(i + 1).padStart(2, '0')}`);
}
// Stops at the edges of four-digit years: beyond them the strings no longer sort, and the loop would never end.
function range(a: string, b: string) { const r: string[] = []; for (let d = a; d <= b && /^\d/.test(d); d = addDays(d, 1)) r.push(d); return r; }
// Number of days from a to b, both included. Use it to check a limit before building a range.
const spanDays = (a: string, b: string) => (toUTC(b).getTime() - toUTC(a).getTime()) / 86400000 + 1;
function addMonths(ym: string, n: number) {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
function mins(t: string): number;
function mins(t: string | null | undefined): number | null;
function mins(t: string | null | undefined) { if (!t) return null; const [h, m] = String(t).split(':').map(Number) as [number, number?]; return h * 60 + (m || 0); }
function fmtDate(s: string | null | undefined) { if (!s) return ''; const [y, m, d] = String(s).slice(0, 10).split('-'); return `${d}-${m}-${y}`; }
function fmtTime(t: string | null | undefined) {
  if (!t) return '';
  const [h, m] = String(t).split(':').map(Number) as [number, number];
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}
function fmtStamp(s: string | null | undefined) { if (!s) return ''; const [d, t] = String(s).split(' '); return `${fmtDate(d)} ${fmtTime(t)}`; }
function fmtDur(m: number | string | null | undefined) { m = Math.round(Number(m) || 0); return m <= 0 ? '0h 00m' : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; }
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function monthLabel(ym: string) { const [y, m] = ym.split('-').map(Number) as [number, number]; return `${MONTHS[m - 1]} ${y}`; }
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const isDate = (s: unknown): s is string => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(s || ''));
const isMonth = (s: unknown): s is string => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const isTime = (s: unknown): s is string => /^\d{2}:\d{2}(:\d{2})?$/.test(String(s || ''));

// One object, so that a test can stand in for one of the functions.
export default {
  TZ, today, nowTime, stamp, thisMonth, thisYear, addDays, dow, daysInMonth, monthDates, range, spanDays,
  addMonths, mins, fmtDur, fmtDate, fmtTime, fmtStamp, monthLabel, MONTHS, DAY_NAMES, isDate, isMonth, isTime,
};
