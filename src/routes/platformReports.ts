// The main administrator's dashboard, finance statements, payment import and the list of people.
// Mounted inside the main administrator router, after its sign-in gate, in the platform database.
import express from 'express';
import { all, PLATFORM_NAME } from '../db';
import { ROLE_LABEL } from '../auth';
import { audit } from '../audit';
import { flash, one, intParam, importUpload, safeUpload } from '../util';
import * as saas from '../saas';
import * as tenant from '../tenant';
import * as finance from '../finance';
import * as financeImport from '../financeImport';
import * as sheetFile from '../sheetFile';
import * as kit from '../reportKit';
import T from '../time';
import type { Response } from 'express';
import type { Role } from '../types/rows';
import type { Form } from '../types/express';

const router = express.Router();

router.get('/dashboard', (req, res) => {
  const list = finance.companies();
  const months = finance.lastMonths();
  const everything = finance.ledger(finance.filters({}));
  const byMonth = new Map(finance.byPeriod(everything, 'month').map((t) => [t.key, t]));
  const collections = months.map((m) => ({ key: m, label: T.monthLabel(m), count: byMonth.get(m)?.count || 0, amount: byMonth.get(m)?.amount || 0 }));
  const fy = finance.fyOf(T.today());
  const thisFy = everything.filter((r) => r.date && finance.fyOf(r.date) === fy);
  const plans = saas.planCards();
  const counts = finance.statusCounts(list);
  const pending = all<{ id: number; company_id: number; company: string; plan: string; months: number; created_at: string | null }>(
    "SELECT r.id,r.company_id,c.name company,p.name plan,r.months,r.created_at FROM plan_requests r JOIN companies c ON c.id=r.company_id JOIN plans p ON p.id=r.plan_id WHERE r.status='pending' ORDER BY r.id");
  res.render('platform/dashboard', {
    title: 'Dashboard', counts, pending, collections,
    fyLabel: finance.fyLabel(fy), fyTotal: finance.totalOf(thisFy), monthTotal: collections[collections.length - 1]!.amount,
    allTime: finance.totalOf(everything), estimatedMonthly: finance.estimatedMonthly(list),
    revenueByPlan: finance.byPlan(thisFy),
    companiesByPlan: plans.map((p) => ({ id: p.id, name: p.name, count: list.filter((c) => saas.effectivePlanId(c) === p.id).length })),
    signups: finance.signups(list),
    topStaff: list.map((c) => ({ id: c.id, name: c.name, slug: c.slug, count: saas.activeStaff(c) })).sort((a, b) => b.count - a.count).slice(0, 10),
    ...finance.renewals(list),
  });
});

router.get('/finance', (req, res) => {
  const f = finance.filters(req.query);
  const rows = finance.ledger(f);
  const list = finance.companies();
  const thisFy = finance.fyOf(T.today());
  const first = all<{ d: string | null }>('SELECT MIN(created_at) d FROM payments')[0]?.d;
  const firstFy = first ? finance.fyOf(first.slice(0, 10)) : thisFy;
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString();
  res.render('platform/finance', {
    title: 'Finance', f, range: finance.rangeOf(f), qs, rows, total: finance.totalOf(rows),
    byPeriod: finance.byPeriod(rows, f.group), byCompany: finance.byCompany(rows), byPlan: finance.byPlan(rows),
    companies: list.map((c) => ({ id: c.id, name: c.name, slug: c.slug })), plans: saas.plans().map((p) => ({ id: p.id, name: p.name })),
    years: Array.from({ length: Math.max(1, thisFy - firstFy + 1) }, (_, i) => ({ value: String(thisFy - i), label: finance.fyLabel(thisFy - i) })),
    counts: finance.statusCounts(list), signups: finance.signups(list), estimatedMonthly: finance.estimatedMonthly(list),
    ...finance.renewals(list),
  });
});

router.get('/finance/export', async (req, res) => {
  const format = one(req.query.format);
  const kind = finance.STATEMENTS.find((s) => s === (one(req.query.statement) || 'ledger'));
  if (!kind || !['csv', 'xlsx', 'pdf'].includes(format)) return res.status(422).render('error', { title: 'Export', message: 'Choose a statement and Excel, CSV or PDF.' });
  const f = finance.filters(req.query);
  const rep = finance.statement(kind, f);
  audit(req, 'finance_export', 'payments', null, { statement: kind, format, rows: rep.rows.length, ...finance.rangeOf(f), company: f.company || undefined, plan: f.plan || undefined });
  if (format === 'csv') return kit.sendCsv(res, rep, rep.file!);
  if (format === 'pdf') return kit.sendPdf(res, rep, rep.file!, PLATFORM_NAME);
  return kit.sendExcel(res, rep, rep.file!, PLATFORM_NAME);
});

// ---- past payments from a file
const importPage = (res: Response, extra: { result?: financeImport.Outcome | null; error?: string | null }, status = 200) =>
  res.status(status).render('platform/finance-import', { title: 'Import past payments', columns: financeImport.COLUMNS, maxRows: financeImport.MAX_ROWS, batches: financeImport.batches(), result: null, error: null, ...extra });

router.get('/finance/import', (req, res) => importPage(res, {}));
router.get('/finance/import/template', (req, res) => sheetFile.sendTemplate(res, one(req.query.format), 'payments-import-template', financeImport.COLUMNS));
router.post('/finance/import', safeUpload(importUpload, 'file'), async (req, res) => {
  const b = req.body as Form;
  const fail = (error: string) => importPage(res, { error }, 422);
  if (req.uploadError) return fail(req.uploadError);
  if (!req.file) return fail('Choose a CSV or Excel (.xlsx) file.');
  const read = await sheetFile.readTable(req.file, financeImport.COLUMNS, financeImport.REQUIRED, financeImport.MAX_ROWS);
  if ('error' in read) return fail(read.error);
  const { batchId, ...result } = financeImport.run(read.records, { write: b.action === 'import', filename: req.file.originalname, by: req.platformAdmin!.email });
  if (batchId) audit(req, 'finance_import', 'payment_import', batchId, { file: req.file.originalname.slice(0, 120), payments: result.total, amount: result.amount });
  importPage(res, { result }, result.mode === 'import' && !result.done ? 422 : 200);
});
router.post('/finance/import/:batch/undo', (req, res) => {
  const batch = financeImport.undo(intParam(req.params.batch), req.platformAdmin!.email);
  if (batch) audit(req, 'finance_import_undo', 'payment_import', batch.id, { payments: batch.rows_count, amount: batch.total });
  flash(req, batch ? 'ok' : 'err', batch ? `Import undone: ${batch.rows_count} payment(s) removed.` : 'That import was not found or is already undone.');
  res.redirect('/platform/finance/import');
});

// ---- everyone in every company: a read-only list, with no more than is shown here
interface Person { name: string; emp_code: string; email: string; role: Role; status: string; company: string; company_id: number; last_login: string }
const SORTS = ['name', 'emp_code', 'email', 'role', 'status', 'company', 'last_login'] as const;
const PER_PAGE = 50;

router.get('/users', (req, res) => {
  const q = one(req.query.q).trim().toLowerCase();
  const company = intParam(req.query.company);
  const role = Object.hasOwn(ROLE_LABEL, one(req.query.role)) ? one(req.query.role) : '';
  const status = ['active', 'inactive', 'suspended'].includes(one(req.query.status)) ? one(req.query.status) : '';
  const sort = SORTS.find((s) => s === one(req.query.sort)) || 'name';
  const dir = one(req.query.dir) === 'desc' ? 'desc' : 'asc';
  const companies = finance.companies();
  const people: Person[] = [];
  for (const c of companies.filter((x) => !company || x.id === company)) {
    const rows = tenant.runAs(c, () => all<Omit<Person, 'company' | 'company_id'>>(
      'SELECT e.name,e.emp_code,e.email,u.role,u.status,u.last_login FROM users u JOIN employees e ON e.id=u.employee_id'));
    for (const u of rows) {
      if ((role && u.role !== role) || (status && u.status !== status)) continue;
      if (q && !`${u.name} ${u.emp_code} ${u.email || ''}`.toLowerCase().includes(q)) continue;
      people.push({ ...u, email: u.email || '', last_login: u.last_login || '', company: c.name, company_id: c.id });
    }
  }
  people.sort((a, b) => a[sort].localeCompare(b[sort], 'en', { sensitivity: 'base' }) * (dir === 'asc' ? 1 : -1) || a.name.localeCompare(b.name));
  const pages = Math.max(1, Math.ceil(people.length / PER_PAGE));
  const page = Math.min(pages, Math.max(1, intParam(req.query.page)));
  const f = { q: one(req.query.q).trim(), company, role, status, sort, dir };
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v).map(([k, v]) => [k, String(v)])).toString();
  res.render('platform/users', {
    title: 'Users', rows: people.slice((page - 1) * PER_PAGE, page * PER_PAGE), total: people.length, page, pages, f, qs,
    companies: companies.map((c) => ({ id: c.id, name: c.name })), roles: ROLE_LABEL,
  });
});

export default router;
