// Companies, plans and subscriptions.
const tenant = require('./tenant');
const { get, all, run, initCompanyData, createEmployeeWithUser } = require('./db');
const T = require('./time');
const mailer = require('./mailer');

const TRIAL_DAYS = Number(process.env.TRIAL_DAYS) || 14;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;

const inPlatform = (fn) => tenant.platform(fn);
const companyById = (id) => inPlatform(() => get('SELECT * FROM companies WHERE id=?', Number(id) || 0)) || null;
const companyBySlug = (slug) => {
  const s = String(slug || '').trim().toLowerCase();
  return (s && inPlatform(() => get('SELECT * FROM companies WHERE lower(slug)=?', s))) || null;
};
const planById = (id) => inPlatform(() => get('SELECT * FROM plans WHERE id=?', Number(id) || 0)) || null;
const plans = () => inPlatform(() => all('SELECT * FROM plans ORDER BY price_month,id'));
const payments = (companyId) => inPlatform(() => all('SELECT p.*, l.name plan FROM payments p JOIN plans l ON l.id=p.plan_id WHERE company_id=? ORDER BY p.id DESC', companyId));

// trial | active | expired | suspended
function state(company, today = T.today()) {
  if (company.status === 'suspended') return 'suspended';
  if (company.paid_until && company.paid_until >= today) return 'active';
  if (company.trial_ends && company.trial_ends >= today) return 'trial';
  return 'expired';
}
const usable = (company) => ['trial', 'active'].includes(state(company));
const endsOn = (company) => [company.paid_until, company.trial_ends].filter(Boolean).sort().pop() || null;

const activeStaff = (company) => tenant.runAs(company, () => get("SELECT COUNT(*) c FROM users WHERE status='active'").c);

// Message when the plan has no room for another active account, otherwise null.
function staffLimitError(company) {
  const plan = planById(company.plan_id);
  if (activeStaff(company) < plan.max_staff) return null;
  return `Your ${plan.name} plan allows ${plan.max_staff} active staff. Deactivate someone or upgrade the plan.`;
}

// The plan a new company starts on: the one asked for, else the cheapest active one. None if no plan is active.
const signupPlan = (planId) => inPlatform(() => (planId && get('SELECT * FROM plans WHERE id=?', planId)) || get('SELECT * FROM plans WHERE active=1 ORDER BY price_month,id LIMIT 1'));

function validateSignup(f, planId) {
  const errors = [];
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
function createCompany(f, { mustChange = 0, planId } = {}) {
  const slug = String(f.slug).trim().toLowerCase();
  const name = String(f.company).trim().slice(0, 100);
  const email = String(f.email).trim();
  const phone = String(f.phone || '').trim() || null;
  const company = inPlatform(() => {
    const plan = signupPlan(planId);
    const id = Number(run('INSERT INTO companies(slug,name,plan_id,trial_ends,contact_name,contact_email,contact_phone,created_at) VALUES(?,?,?,?,?,?,?,?)',
      slug, name, plan.id, T.addDays(T.today(), TRIAL_DAYS), String(f.name).trim(), email, phone, T.stamp()).lastInsertRowid);
    return get('SELECT * FROM companies WHERE id=?', id);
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
function recordPayment(company, { planId, months, amount, note, by }) {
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
  for (const c of inPlatform(() => all("SELECT * FROM companies WHERE status='active'"))) {
    const end = endsOn(c);
    if (!end || end < today || end > soon || c.reminded_for === end || !c.contact_email) continue;
    mailer.send({ to: c.contact_email, subject: `${c.name}: subscription ends on ${T.fmtDate(end)}`, text: `Hello ${c.contact_name || ''},\n\nThe subscription for ${c.name} ends on ${T.fmtDate(end)}. Please renew it to keep your staff's access.\n\n${mailer.signInLine(c)}\n` });
    inPlatform(() => run('UPDATE companies SET reminded_for=? WHERE id=?', end, c.id));
    n++;
  }
  return n;
}
function start() {
  const tick = () => { try { sendRenewalReminders(); } catch (e) { console.error('[reminders]', e.message); } };
  setTimeout(tick, 5000).unref();
  setInterval(tick, 6 * 3600000).unref();
}

module.exports = {
  TRIAL_DAYS, companyById, companyBySlug, planById, plans, payments, state, usable, endsOn,
  activeStaff, staffLimitError, validateSignup, createCompany, recordPayment, sendRenewalReminders, start,
};
