// Companies, plans and subscriptions.
import * as tenant from './tenant';
import { get, all, run, tx, drv, initCompanyData, createEmployeeWithUser } from './db';
import T from './time';
import type { Company, Count, Payment, Plan, PlanDetails } from './types/rows';
import { MODULES, everything, type ModuleKey, type Modules } from './modules';
import type { Form } from './types/express';

// 'expired' is left only for a platform without a Free plan, which start-up does not allow.
export type SubscriptionState = 'trial' | 'active' | 'free' | 'expired' | 'suspended';

const TRIAL_DAYS = Number(process.env.TRIAL_DAYS) || 14;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;

const inPlatform = tenant.platform;
const companyById = (id: number | string | undefined) => inPlatform(() => get<Company>('SELECT * FROM companies WHERE id=?', Number(id) || 0)) || null;
const companyBySlug = (slug: string | null | undefined) => {
  const s = String(slug || '').trim().toLowerCase();
  return (s && inPlatform(() => get<Company>('SELECT * FROM companies WHERE lower(slug)=?', s))) || null;
};
// A plan with its quarterly and annual prices (null = not sold that way).
const PLAN_SQL = 'SELECT p.*, x.price_quarter, x.price_year FROM plans p LEFT JOIN plan_prices x ON x.plan_id=p.id';
const planById = (id: number | string | undefined) => inPlatform(() => get<Plan>(`${PLAN_SQL} WHERE p.id=?`, Number(id) || 0)) || null;
const plans = () => inPlatform(() => all<Plan>(`${PLAN_SQL} ORDER BY p.price_month,p.id`));

// The billing periods a plan can be bought for.
const PERIODS = [
  { key: 'monthly', label: 'Monthly', months: 1, price: 'price_month' },
  { key: 'quarterly', label: 'Quarterly', months: 3, price: 'price_quarter' },
  { key: 'annual', label: 'Annual', months: 12, price: 'price_year' },
] as const;
export interface PlanPeriod { key: (typeof PERIODS)[number]['key']; label: string; months: number; price: number }
type Prices = Pick<Plan, 'price_month' | 'price_quarter' | 'price_year'>;
// The periods this plan is sold for, monthly first.
const periodsOf = (plan: Prices): PlanPeriod[] => PERIODS.flatMap((p) => {
  const price = plan[p.price];
  return price === null || price === undefined ? [] : [{ key: p.key, label: p.label, months: p.months, price }];
});
const priceFor = (plan: Prices, months: number) => periodsOf(plan).find((p) => p.months === months)?.price ?? null;
// Months asked for by a form: its "period", or else "months" when that is 1, 3 or 12. Null for anything else.
const periodMonths = (f: Form) => PERIODS.find((p) => (f.period !== undefined ? p.key === f.period : String(p.months) === f.months))?.months ?? null;
const payments = (companyId: number) => inPlatform(() => all<Payment & { plan: string }>('SELECT p.*, l.name plan FROM payments p JOIN plans l ON l.id=p.plan_id WHERE company_id=? ORDER BY p.created_at DESC, p.id DESC', companyId));

// The plan marked as free (see ensureFreePlan in db.ts). The mark never moves once set, so it is read once.
let freeId = 0;
function freePlanId() {
  if (!freeId) freeId = Number(inPlatform(() => get<{ value: string }>("SELECT value FROM settings WHERE key='free_plan_id'"))?.value) || 0;
  return freeId;
}
const isFreePlan = (planId: number) => planId === freePlanId();
const freePlan = () => planById(freePlanId());

// On the Free plan, or with the trial and paid dates behind it. Worked out on each read; no company row is changed.
const onFree = (company: Company, today = T.today()) => !!freePlanId() && (isFreePlan(company.plan_id)
  || !((company.paid_until && company.paid_until >= today) || (company.trial_ends && company.trial_ends >= today)));
// The plan whose staff limit, modules and name apply now, suspended or not.
const effectivePlanId = (company: Company) => (onFree(company) ? freePlanId() : company.plan_id);
const planOf = (company: Company) => planById(effectivePlanId(company))!;

// trial | active | free | expired | suspended
function state(company: Company, today = T.today()): SubscriptionState {
  if (company.status === 'suspended') return 'suspended';
  if (onFree(company, today)) return 'free';
  if (company.paid_until && company.paid_until >= today) return 'active';
  if (company.trial_ends && company.trial_ends >= today) return 'trial';
  return 'expired';
}
const usable = (company: Company, today = T.today()) => ['trial', 'active', 'free'].includes(state(company, today));
const endsOn = (company: Company) => [company.paid_until, company.trial_ends].filter(Boolean).sort().pop() || null;

const activeStaff = (company: Company) => tenant.runAs(company, () => get<Count>("SELECT COUNT(*) c FROM users WHERE status='active'")!.c);

const fullMessage = (plan: Plan) => `Your ${plan.name} plan allows ${plan.max_staff} active staff. Deactivate someone or upgrade the plan.`;
// Message when the plan has no room for another active account, otherwise null. For showing a form: whatever adds
// or reactivates an account goes through takePlace.
function staffLimitError(company: Company) {
  const plan = planOf(company);
  return activeStaff(company) < plan.max_staff ? null : fullMessage(plan);
}

// Adds or reactivates an active account only if the plan has room. "write" runs in the company's database, in the
// same locked transaction as the count, so two requests cannot take the last place. The plan is read first: the
// platform database cannot be reached from inside that transaction. "needed" false: the account is active already.
function takePlace<T>(company: Company, write: () => T, needed: () => boolean = () => true): { full: string; value?: undefined } | { full?: undefined; value: T } {
  const plan = planOf(company);
  return tenant.runAs(company, () => tx(() => {
    drv.lockTx();
    if (needed() && activeStaff(company) >= plan.max_staff) return { full: fullMessage(plan) };
    return { value: write() };
  }));
}

// A free company with more active accounts than the plan allows (after a trial or a subscription ends). Nothing is
// removed; only its administrator can work until there are few enough. Null otherwise.
function overLimit(company: Company) {
  if (state(company) !== 'free') return null;
  const max = planOf(company).max_staff, used = activeStaff(company);
  return used > max ? { used, max } : null;
}

// The plan a new company starts on: the one asked for, else the cheapest active paid one. None if no such plan is active.
const signupPlan = (planId: number | undefined) => inPlatform(() => (planId && planById(planId)) || get<Plan>(`${PLAN_SQL} WHERE p.active=1 AND p.id<>? ORDER BY p.price_month,p.id LIMIT 1`, freePlanId()));

function validateSignup(f: Form, planId?: number) {
  const errors: string[] = [];
  const slug = String(f.slug || '').trim().toLowerCase();
  if (!String(f.company || '').trim()) errors.push('Company name is required.');
  if (!SLUG_RE.test(slug)) errors.push('Company code must be 3–30 characters: small letters, numbers and hyphens.');
  else if (companyBySlug(slug)) errors.push('That company code is already taken.');
  if (!String(f.name || '').trim()) errors.push('Administrator name is required.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(f.email || '').trim())) errors.push('A valid email address is required.');
  const pw = String(f.password || '');
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) errors.push('Password needs at least 8 characters, with letters and numbers.');
  if (!signupPlan(planId)) errors.push('No subscription plan is active, so a new company cannot be created right now.');
  return errors;
}

// Creates the company, its private database and its first administrator.
function createCompany(f: Form, { mustChange = 0, planId }: { mustChange?: number; planId?: number } = {}): Company {
  const slug = String(f.slug).trim().toLowerCase();
  const name = String(f.company).trim().slice(0, 100);
  const email = String(f.email).trim();
  const phone = String(f.phone || '').trim() || null;
  const company = inPlatform(() => {
    const plan = signupPlan(planId)!;
    const id = Number(run('INSERT INTO companies(slug,name,plan_id,trial_ends,contact_name,contact_email,contact_phone,created_at) VALUES(?,?,?,?,?,?,?,?)',
      slug, name, plan.id, isFreePlan(plan.id) ? null : T.addDays(T.today(), TRIAL_DAYS), String(f.name).trim(), email, phone, T.stamp()).lastInsertRowid);
    return get<Company>('SELECT * FROM companies WHERE id=?', id)!;
  });
  try {
    tenant.runAs(company, () => {
      initCompanyData({ org_name: name, emp_prefix: slug.replace(/[^a-z0-9]/g, '').slice(0, 6).toUpperCase() });
      const empId = createEmployeeWithUser({ name: String(f.name).trim(), email, mobile: phone, role: 'admin', password: String(f.password), designation: 'Administrator', department: 'Administration', mustChange });
      run('UPDATE employees SET track_attendance=0 WHERE id=?', empId);
    });
  } catch (e) {
    inPlatform(() => run('DELETE FROM companies WHERE id=?', company.id));
    throw e;
  }
  return company;
}

// Records a payment and extends the subscription from whichever is later: today or the current paid-until date.
function recordPayment(company: Company, { planId, months, amount, note, by }: { planId: number; months: number; amount: number; note?: string | null; by?: string | null }) {
  return inPlatform(() => {
    const today = T.today();
    const from = company.paid_until && company.paid_until > today ? company.paid_until : today;
    const d = new Date(`${from}T00:00:00Z`);
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
    d.setUTCDate(Math.min(day, T.daysInMonth(d.toISOString().slice(0, 7))));
    const until = d.toISOString().slice(0, 10);
    run('INSERT INTO payments(company_id,plan_id,months,amount,note,paid_until,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)', company.id, planId, months, amount, note || null, until, by || null, T.stamp());
    run('UPDATE companies SET plan_id=?,paid_until=? WHERE id=?', planId, until, company.id);
    return until;
  });
}

// ---- plan cards and the modules a plan includes
const detailsOf = (planId: number) => inPlatform(() => get<PlanDetails>('SELECT * FROM plan_details WHERE plan_id=?', planId));
const disabledIn = (d: Pick<PlanDetails, 'disabled_modules'> | undefined) => String(d?.disabled_modules || '').split(',').filter(Boolean);

export interface PlanCard extends Plan {
  tagline: string; original_price: number | null; save: number; off: number; features: string[]; sort_order: number;
  modules: ModuleKey[]; ticks: string[]; periods: PlanPeriod[]; free: boolean;
}

// Plans as shown to people, in the order chosen by the main administrator. This order does not decide the trial plan.
function planCards(offeredOnly = false): PlanCard[] {
  const details = new Map(inPlatform(() => all<PlanDetails>('SELECT * FROM plan_details')).map((d) => [d.plan_id, d]));
  return plans().filter((p) => !offeredOnly || p.active).map((p) => {
    const d = details.get(p.id);
    const off = disabledIn(d);
    const included = MODULES.filter((m) => !off.includes(m.key));
    const features = String(d?.features || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const original = d?.original_price && d.original_price > p.price_month ? d.original_price : null;
    return {
      ...p, free: isFreePlan(p.id), tagline: d?.tagline || '', original_price: original,
      save: original ? Math.round((original - p.price_month) * 100) / 100 : 0,
      off: original ? Math.round(((original - p.price_month) / original) * 100) : 0,
      periods: periodsOf(p), features, sort_order: d?.sort_order || 0, modules: included.map((m) => m.key),
      ticks: [`Up to ${p.max_staff} active staff`, ...included.map((m) => m.label), ...features],
    };
  }).sort((a, b) => a.sort_order - b.sort_order || a.price_month - b.price_month || a.id - b.id);
}

// What a company may use now. A free trial has every module; otherwise the company's plan decides.
function modulesFor(company: Company | null): Modules {
  const out = everything();
  if (!company || state(company) === 'trial') return out;
  for (const key of disabledIn(detailsOf(effectivePlanId(company)))) if (key in out) out[key as ModuleKey] = false;
  return out;
}
const hasModule = (company: Company | null, key: ModuleKey) => modulesFor(company)[key];

// Who a company writes to about its subscription.
function contacts() {
  const rows = inPlatform(() => all<{ key: string; value: string }>("SELECT key,value FROM settings WHERE key IN ('sales_name','sales_email','sales_phone')"));
  const v = (k: string) => rows.find((r) => r.key === k)?.value || '';
  return { name: v('sales_name'), email: v('sales_email') || process.env.SALES_EMAIL || '', phone: v('sales_phone') };
}

export {
  TRIAL_DAYS, PERIODS, periodsOf, priceFor, periodMonths, companyById, companyBySlug, planById, plans, payments, state, usable, endsOn,
  freePlanId, freePlan, isFreePlan, effectivePlanId, planOf, signupPlan, takePlace, overLimit,
  activeStaff, staffLimitError, validateSignup, createCompany, recordPayment, detailsOf, planCards, modulesFor, hasModule, contacts,
};
