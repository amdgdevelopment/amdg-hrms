// Past payments from a CSV or Excel file: a record of history only. No company's plan or dates change.
// Every batch is remembered, so it can be undone; only payments that came in this way can ever be deleted.
import { get, all, run as exec, tx, drv } from './db';
import * as saas from './saas';
import { dateText, text, type Record_ } from './sheetFile';
import T from './time';
import type { Company, ImportBatch } from './types/rows';

const COLUMNS = ['Company code', 'Plan', 'Date (YYYY-MM-DD)', 'Months', 'Amount (INR)', 'Note'];
const REQUIRED = COLUMNS.slice(0, 5);
const MAX_ROWS = 1000;

export interface RowNote { line: number; message: string }
export interface Row { line: number; companyId: number; company: string; planId: number; plan: string; date: string; months: number; amount: number; note: string }
export interface Outcome { mode: 'check' | 'import'; done: boolean; total: number; amount: number; errors: RowNote[]; warnings: RowNote[]; rows: Row[] }

const addMonths = (date: string, months: number) => {
  const ym = T.addMonths(date.slice(0, 7), months);
  return `${ym}-${String(Math.min(Number(date.slice(8)), T.daysInMonth(ym))).padStart(2, '0')}`;
};
const key = (r: { companyId: number; date: string; amount: number }) => `${r.companyId}|${r.date}|${r.amount}`;

function check(records: Record_[]) {
  const companies = new Map(all<Company>('SELECT * FROM companies').map((c) => [c.slug.toLowerCase(), c]));
  const plans = new Map(saas.plans().map((p) => [p.name.toLowerCase(), p]));
  const known = new Set(all<{ company_id: number; amount: number; created_at: string | null }>('SELECT company_id,amount,created_at FROM payments')
    .map((p) => key({ companyId: p.company_id, date: String(p.created_at).slice(0, 10), amount: p.amount })));
  const errors: RowNote[] = [], warnings: RowNote[] = [], rows: Row[] = [], seen = new Map<string, number>();
  const today = T.today();
  for (const { line, cells } of records) {
    const bad: string[] = [];
    const code = text(cells['company code']), planName = text(cells.plan);
    const company = companies.get(code.toLowerCase()), plan = plans.get(planName.toLowerCase());
    if (!company) bad.push(`Unknown company code "${code.slice(0, 30)}".`);
    if (!plan) bad.push(`Unknown plan "${planName.slice(0, 30)}".`);
    else if (saas.isFreePlan(plan.id)) bad.push('The Free plan takes no payments.');
    const date = dateText(cells.date);
    if (!date) bad.push('Date must be a real date as YYYY-MM-DD.');
    else if (date > today) bad.push('Date is in the future.');
    const monthsGiven = text(cells.months), months = /^\d+$/.test(monthsGiven) ? Number(monthsGiven) : NaN;
    if (!Number.isInteger(months) || months < 1 || months > 36) bad.push('Months must be a whole number from 1 to 36.');
    const given = text(cells.amount).replace(/,/g, '');
    const amount = /^\d+(\.\d+)?$/.test(given) ? Number(given) : NaN;
    if (!Number.isFinite(amount) || amount > 1e9) bad.push('Amount must be a number of rupees, 0 or more.');
    const note = text(cells.note);
    if (note.length > 500) bad.push('Note can be at most 500 characters.');
    if (bad.length) { errors.push({ line, message: bad.join(' ') }); continue; }
    const row: Row = { line, companyId: company!.id, company: company!.name, planId: plan!.id, plan: plan!.name, date: date!, months, amount: Math.round(amount * 100) / 100, note };
    const k = key(row), first = seen.get(k);
    if (known.has(k)) warnings.push({ line, message: 'Likely duplicate: a payment with this company, date and amount is already recorded.' });
    else if (first) warnings.push({ line, message: `Likely duplicate of row ${first}.` });
    seen.set(k, line);
    rows.push(row);
  }
  return { errors, warnings, rows };
}

// Runs in the platform database. The batch id is null unless something was written.
function run(records: Record_[], { write, filename, by }: { write: boolean; filename: string; by: string }): Outcome & { batchId: number | null } {
  return tx(() => {
    if (write) drv.lockTx();
    const { errors, warnings, rows } = check(records);
    const amount = Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
    const done = write && !errors.length;
    let batchId: number | null = null;
    if (done) {
      batchId = Number(exec('INSERT INTO payment_import_batches(filename,rows_count,total,created_by,created_at) VALUES(?,?,?,?,?)', filename.slice(0, 120), rows.length, amount, by, T.stamp()).lastInsertRowid);
      for (let i = 0; i < rows.length; i += 100) {
        const part = rows.slice(i, i + 100);
        const ids = all<{ id: number }>(`INSERT INTO payments(company_id,plan_id,months,amount,note,paid_until,created_by,created_at) VALUES ${part.map(() => '(?,?,?,?,?,?,?,?)').join(',')} RETURNING id`,
          ...part.flatMap((r) => [r.companyId, r.planId, r.months, r.amount, r.note || null, addMonths(r.date, r.months), by, `${r.date} 00:00:00`]));
        exec(`INSERT INTO payment_import_items(batch_id,payment_id) VALUES ${ids.map(() => '(?,?)').join(',')}`, ...ids.flatMap((p) => [batchId, p.id]));
      }
    }
    return { mode: write ? 'import' : 'check', done, total: records.length, amount, errors, warnings, rows: rows.slice(0, 50), batchId };
  });
}

// Deletes exactly the payments that batch added. Null when there is no such batch left to undo.
function undo(batchId: number, by: string): ImportBatch | null {
  return tx(() => {
    drv.lockTx();
    if (!Number(exec('UPDATE payment_import_batches SET undone_by=?,undone_at=? WHERE id=? AND undone_at IS NULL', by, T.stamp(), batchId).changes)) return null;
    exec('DELETE FROM payments WHERE id IN (SELECT payment_id FROM payment_import_items WHERE batch_id=?)', batchId);
    return get<ImportBatch>('SELECT * FROM payment_import_batches WHERE id=?', batchId)!;
  });
}

const batches = () => all<ImportBatch>('SELECT * FROM payment_import_batches ORDER BY id DESC LIMIT 50');

export { COLUMNS, REQUIRED, MAX_ROWS, run, undo, batches };
