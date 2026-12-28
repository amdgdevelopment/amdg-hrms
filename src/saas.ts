// Companies, plans and subscriptions.
import * as tenant from './tenant';
import { get, all, run, tx, initCompanyData, createEmployeeWithUser } from './db';
import T from './time';
import type { Company, Count, Payment, Plan } from './types/rows';
import type { Form } from './types/express';

export type SubscriptionState = 'trial' | 'active' | 'expired' | 'suspended';
import * as mailer from './mailer';

const TRIAL_DAYS = Number(process.env.TRIAL_DAYS) || 14;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;

const inPlatform = tenant.platform;
const companyById = (id: number | string | undefined) => inPlatform(() => get<Company>('SELECT * FROM companies WHERE id=?', Number(id) || 0)) || null;
const companyBySlug = (slug: string | null | undefined) => {
  const s = String(slug || '').trim().toLowerCase();
  return (s && inPlatform(() => get<Company>('SELECT * FROM companies WHERE lower(slug)=?', s))) || null;
};
const planById = (id: number | string | undefined) => inPlatform(() => get<Plan>('SELECT * FROM plans WHERE id=?', Number(id) || 0)) || null;
const plans = () => inPlatform(() => all<Plan>('SELECT * FROM plans ORDER BY price_month,id'));
const payments = (companyId: number) => inPlatform(() => all<Payment & { plan: string }>('SELECT p.*, l.name plan FROM payments p JOIN plans l ON l.id=p.plan_id WHERE company_id=? ORDER BY p.id DESC', companyId));

// trial | active | expired | suspended
function state(company: Company, today = T.today()): SubscriptionState {
  if (company.status === 'suspended') return 'suspended';
  if (company.paid_until && company.paid_until >= today) return 'active';
  if (company.trial_ends && company.trial_ends >= today) return 'trial';
  return 'expired';
}
const usable = (company: Company) => ['trial', 'active'].includes(state(company));
const endsOn = (company: Company) => [company.paid_until, company.trial_ends].filter(Boolean).sort().pop() || null;

const activeStaff = (company: Company) => tenant.runAs(company, () => get<Count>("SELECT COUNT(*) c FROM users WHERE status='active'")!.c);

// Message when the plan has no room for another active account, otherwise null.
function staffLimitError(company: Company) {
  const plan = planById(company.plan_id)!;
  if (activeStaff(company) < plan.max_staff) return null;
  return `Your ${plan.name} plan allows ${plan.max_staff} active staff. Deactivate someone or upgrade the plan.`;
}

// The plan a new company starts on: the one asked for, else the cheapest active one. None if no plan is active.
const signupPlan = (planId: number | undefined) => inPlatform(() => (planId && get<Plan>('SELECT * FROM plans WHERE id=?', planId)) || get<Plan>('SELECT * FROM plans WHERE active=1 ORDER BY price_month,id LIMIT 1'));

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
      slug, name, plan.id, T.addDays(T.today(), TRIAL_DAYS), String(f.name).trim(), email, phone, T.stamp()).lastInsertRowid);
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

// One email to each company whose trial or subscription ends within 3 days.
function sendRenewalReminders() {
  if (!mailer.configured()) return 0;
  const today = T.today(), soon = T.addDays(today, 3);
  let n = 0;
  for (const c of inPlatform(() => all<Company>("SELECT * FROM companies WHERE status='active'"))) {
    const end = endsOn(c);
    if (!end || end < today || end > soon || c.reminded_for === end || !c.contact_email) continue;
    // Claimed and queued together, so overlapping runs send one email.
    const claimed = inPlatform(() => tx(() => {
      if (!Number(run('UPDATE companies SET reminded_for=? WHERE id=? AND (reminded_for IS NULL OR reminded_for<>?)', end, c.id, end).changes)) return false;
      mailer.send({ to: c.contact_email, subject: `${c.name}: subscription ends on ${T.fmtDate(end)}`, text: `Hello ${c.contact_name || ''},\n\nThe subscription for ${c.name} ends on ${T.fmtDate(end)}. Please renew it to keep your staff's access.\n\n${mailer.signInLine(c)}\n` });
      return true;
    }));
    if (claimed) n++;
  }
  return n;
}
function start() {
  const tick = () => { try { sendRenewalReminders(); } catch (e) { console.error('[reminders]', (e as Error).message); } };
  setTimeout(tick, 5000).unref();
  setInterval(tick, 6 * 3600000).unref();
}

export {
  TRIAL_DAYS, companyById, companyBySlug, planById, plans, payments, state, usable, endsOn,
  activeStaff, staffLimitError, validateSignup, createCompany, recordPayment, sendRenewalReminders, start,
};
