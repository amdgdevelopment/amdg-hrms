// The main administrator's money figures, all from the platform's payments. There is no expense or balance data.
import { all } from './db';
import * as saas from './saas';
import { one, intParam } from './util';
import T from './time';
import type { Report, Value } from './reportKit';
import type { Company } from './types/rows';

const round = (n: number) => Math.round(n * 100) / 100;

// ---- periods. A financial year runs from April to March and is named by the year it starts in.
const fyOf = (date: string) => Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) < 4 ? 1 : 0);
const fyLabel = (y: number) => `FY ${y}-${String((y + 1) % 100).padStart(2, '0')}`;
const GROUPS = {
  month: (d: string) => ({ key: d.slice(0, 7), label: T.monthLabel(d.slice(0, 7)) }),
  quarter: (d: string) => { const q = Math.floor(((Number(d.slice(5, 7)) + 8) % 12) / 3) + 1; return { key: `${fyOf(d)}-Q${q}`, label: `Q${q} ${fyLabel(fyOf(d))}` }; },
  fy: (d: string) => ({ key: String(fyOf(d)), label: fyLabel(fyOf(d)) }),
};

// ---- filters from the address bar
const SORTS = { date: 'p.created_at', company: 'lower(c.name)', plan: 'lower(l.name)', months: 'p.months', amount: 'p.amount', until: 'p.paid_until' };
export interface Filters { from: string; to: string; fy: string; company: number; plan: number; group: keyof typeof GROUPS; sort: keyof typeof SORTS; dir: 'asc' | 'desc' }
const real = (s: string) => (T.isDate(s) && T.addDays(s, 0) === s ? s : '');
function filters(q: Record<string, unknown>): Filters {
  const group = one(q.group), sort = one(q.sort);
  const fy = /^(19|20)\d\d$/.test(one(q.fy)) ? one(q.fy) : '';
  return {
    from: real(one(q.from)), to: real(one(q.to)), fy, company: intParam(q.company), plan: intParam(q.plan),
    group: Object.hasOwn(GROUPS, group) ? group as Filters['group'] : 'month',
    sort: Object.hasOwn(SORTS, sort) ? sort as Filters['sort'] : 'date',
    dir: one(q.dir) === 'asc' ? 'asc' : 'desc',
  };
}
// The dates actually used: the chosen ones, else the financial year's.
const rangeOf = (f: Filters) => ({
  from: f.from || (f.fy ? `${f.fy}-04-01` : ''),
  to: f.to || (f.fy ? `${Number(f.fy) + 1}-03-31` : ''),
});

export interface Entry {
  id: number; date: string; company_id: number; company: string; slug: string; plan_id: number; plan: string; months: number; amount: number;
  paid_until: string; note: string; recorded_by: string; imported: boolean;
}
function ledger(f: Filters): Entry[] {
  const where = ['1=1'], p: (string | number)[] = [];
  const { from, to } = rangeOf(f);
  if (from) { where.push('p.created_at>=?'); p.push(from); }
  if (to) { where.push('p.created_at<?'); p.push(T.addDays(to, 1)); }
  if (f.company) { where.push('p.company_id=?'); p.push(f.company); }
  if (f.plan) { where.push('p.plan_id=?'); p.push(f.plan); }
  // Column and direction come from the fixed lists above, never from the request itself.
  return all<Omit<Entry, 'date' | 'imported'> & { created_at: string | null; created_by: string | null; imported: number | null }>(
    `SELECT p.id,p.company_id,c.name company,c.slug,p.plan_id,l.name plan,p.months,p.amount,p.paid_until,p.note,p.created_by,p.created_at,
            (SELECT 1 FROM payment_import_items i WHERE i.payment_id=p.id) imported
       FROM payments p JOIN companies c ON c.id=p.company_id JOIN plans l ON l.id=p.plan_id
      WHERE ${where.join(' AND ')} ORDER BY ${SORTS[f.sort]} ${f.dir === 'asc' ? 'ASC' : 'DESC'}, p.id DESC`, ...p)
    .map(({ created_at, created_by, ...r }) => ({ ...r, date: String(created_at || '').slice(0, 10), note: r.note || '', recorded_by: created_by || '', imported: !!r.imported }));
}

export interface Total { key: string; label: string; count: number; months: number; amount: number }
function sumBy(rows: Entry[], by: (r: Entry) => { key: string; label: string }): Total[] {
  const out = new Map<string, Total>();
  for (const r of rows) {
    const { key, label } = by(r);
    const t = out.get(key) || { key, label, count: 0, months: 0, amount: 0 };
    t.count++; t.months += r.months; t.amount = round(t.amount + r.amount);
    out.set(key, t);
  }
  return [...out.values()];
}
const byPeriod = (rows: Entry[], group: Filters['group']) => sumBy(rows.filter((r) => r.date), (r) => GROUPS[group](r.date)).sort((a, b) => a.key.localeCompare(b.key));
const byCompany = (rows: Entry[]) => sumBy(rows, (r) => ({ key: String(r.company_id), label: r.company })).sort((a, b) => b.amount - a.amount);
const byPlan = (rows: Entry[]) => sumBy(rows, (r) => ({ key: String(r.plan_id), label: r.plan })).sort((a, b) => b.amount - a.amount);
const totalOf = (rows: Entry[]) => ({ count: rows.length, amount: round(rows.reduce((s, r) => s + r.amount, 0)) });

// ---- companies
const companies = () => all<Company>('SELECT * FROM companies ORDER BY lower(name)');
function statusCounts(list: Company[]) {
  const out = { total: list.length, trial: 0, active: 0, free: 0, expired: 0, suspended: 0 };
  for (const c of list) out[saas.state(c)]++;
  return out;
}
const lastMonths = (n = 12) => Array.from({ length: n }, (_, i) => T.addMonths(T.thisMonth(), i - n + 1));
const signups = (list: Company[]) => lastMonths().map((m) => ({ key: m, label: T.monthLabel(m), count: list.filter((c) => c.created_at?.startsWith(m)).length }));
// Trials and subscriptions ending within 30 days, and those already over (most of them now on the free plan).
function renewals(list: Company[]) {
  const plans = new Map(saas.plans().map((p) => [p.id, p.name]));
  const today = T.today();
  const rows = list.map((c) => {
    const ends = saas.endsOn(c), state = saas.state(c);
    return { id: c.id, name: c.name, slug: c.slug, plan: plans.get(saas.effectivePlanId(c)) || '', state, ends, daysLeft: ends && state !== 'free' ? T.spanDays(today, ends) - 1 : null };
  }).sort((a, b) => String(a.ends).localeCompare(String(b.ends)));
  return {
    upcoming: rows.filter((r) => (r.state === 'active' || r.state === 'trial') && r.daysLeft !== null && r.daysLeft <= 30),
    expired: rows.filter((r) => r.state === 'expired' || (r.state === 'free' && !!r.ends && r.ends < today)),
  };
}
// An estimate: the offer price of the plan of every company now paid up.
function estimatedMonthly(list: Company[]) {
  const price = new Map(saas.plans().map((p) => [p.id, p.price_month]));
  return round(list.filter((c) => saas.state(c) === 'active').reduce((s, c) => s + (price.get(c.plan_id) || 0), 0));
}

// ---- statements for export. "INR" rather than the rupee sign, which the PDF font lacks.
const STATEMENTS = ['ledger', 'period', 'company', 'plan'] as const;
export type Statement = (typeof STATEMENTS)[number];
const col = (header: string, width: number, align?: 'right') => ({ header, width, align });
function statement(kind: Statement, f: Filters): Report {
  const rows = ledger(f), total = totalOf(rows);
  const { from, to } = rangeOf(f);
  const subtitle = `${from ? T.fmtDate(from) : 'Start'} to ${to ? T.fmtDate(to) : 'today'}${f.company ? `, ${rows[0]?.company || 'one company'}` : ''}${f.plan ? `, ${rows[0]?.plan || 'one plan'} plan` : ''}`;
  if (kind === 'ledger') {
    return {
      title: 'Payment ledger', subtitle, file: 'payment-ledger',
      columns: [col('Date', 10), col('Company', 22), col('Code', 12), col('Plan', 12), col('Months', 7, 'right'), col('Amount (INR)', 12, 'right'), col('Paid until', 10), col('Recorded by', 18), col('Note', 20)],
      rows: rows.map((r): Value[] => [T.fmtDate(r.date), r.company, r.slug, r.plan, r.months, r.amount, T.fmtDate(r.paid_until), r.recorded_by, r.note]),
      totals: ['Total', '', '', '', rows.reduce((s, r) => s + r.months, 0), total.amount, '', '', ''],
    };
  }
  const [title, head, list] = kind === 'period' ? ['Collections by period', { month: 'Month', quarter: 'Quarter', fy: 'Financial year' }[f.group], byPeriod(rows, f.group)] as const
    : kind === 'company' ? ['Collections by company', 'Company', byCompany(rows)] as const
      : ['Collections by plan', 'Plan', byPlan(rows)] as const;
  return {
    title, subtitle, file: `collections-by-${kind === 'period' ? f.group : kind}`,
    columns: [col(head, 24), col('Payments', 9, 'right'), col('Months', 8, 'right'), col('Amount (INR)', 14, 'right')],
    rows: list.map((t): Value[] => [t.label, t.count, t.months, t.amount]),
    totals: ['Total', total.count, rows.reduce((s, r) => s + r.months, 0), total.amount],
  };
}

export { fyOf, fyLabel, filters, rangeOf, ledger, byPeriod, byCompany, byPlan, totalOf, companies, statusCounts, lastMonths, signups, renewals, estimatedMonthly, STATEMENTS, statement };
