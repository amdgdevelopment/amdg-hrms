// Main administrator console: all companies, their subscriptions and administrators, plans and email.
import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { drv, get, all, run, createEmployeeWithUser } from '../db';
import * as A from '../auth';
import { audit } from '../audit';
import { flash } from '../util';
import * as saas from '../saas';
import * as mailer from '../mailer';
import * as dbCopy from '../dbCopy';
import * as tenant from '../tenant';
import T from '../time';
import type { Request, Response } from 'express';

type Account = { id: number; status: string; name: string; email: string };
import type { AuditLog, Company, Id, PlatformAdmin, Plan, User } from '../types/rows';
import type { Form } from '../types/express';

const router = express.Router();
router.use((req, res, next) => tenant.platform(next)); // everything here works on the platform database
router.use((req, res, next) => { res.locals.platformAdmin = req.platformAdmin; res.locals.user = null; next(); });

const tempPassword = () => crypto.randomBytes(5).toString('base64url') + '@' + (10 + crypto.randomInt(90));
const notFound = (res: Response) => res.status(404).render('error', { title: 'Not found', message: 'That company does not exist.' });
const strong = (pw: string) => pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);

// ---- sign in
router.get('/login', (req, res) => (req.platformAdmin ? res.redirect('/platform') : res.render('platform/login', { title: 'Main administrator', error: null, email: '' })));
router.post('/login', (req, res) => {
  const b = req.body as Form;
  const email = String(b.email || '').trim();
  const fail = (error: string) => res.status(401).render('platform/login', { title: 'Main administrator', error, email });
  if (A.tooManyAttempts(req, email)) return fail('Too many failed attempts. Please wait 15 minutes.');
  const a = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE lower(email)=lower(?)', email);
  if (!a || !bcrypt.compareSync(String(b.password || ''), a.password_hash)) { A.recordFailure(req, email); return fail('Incorrect login details.'); }
  A.clearFailures(req, email);
  req.session.regenerate((err) => {
    if (err) return fail('Could not start a session. Please try again.');
    req.session.platformId = a.id;
    tenant.platform(() => audit(req, 'platform_login', 'platform_admin', a.id, { email: a.email }));
    res.redirect('/platform');
  });
});

router.use((req, res, next) => {
  if (!req.platformAdmin) return res.redirect('/platform/login');
  if (req.platformAdmin.must_change && req.path !== '/password' && req.path !== '/logout') return res.redirect('/platform/password');
  next();
});

router.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/platform/login')));

router.get('/password', (req, res) => res.render('platform/password', { title: 'Change password', error: null }));
router.post('/password', (req, res) => {
  const { current, next: np, confirm } = req.body as Form;
  const me = req.platformAdmin!;
  let error = null;
  if (!bcrypt.compareSync(String(current || ''), me.password_hash)) error = 'Current password is incorrect.';
  else if (!strong(String(np || ''))) error = 'New password needs at least 8 characters, with letters and numbers.';
  else if (np !== confirm) error = 'The two new passwords do not match.';
  else if (np === current) error = 'New password must be different from the current one.';
  if (error) return res.render('platform/password', { title: 'Change password', error });
  run('UPDATE platform_admins SET password_hash=?,must_change=0 WHERE id=?', bcrypt.hashSync(np!, 10), me.id);
  A.dropPlatformSessions(me.id, req.sessionID); // other devices must sign in again
  audit(req, 'platform_password_change', 'platform_admin', me.id, {});
  flash(req, 'ok', 'Password updated.');
  res.redirect('/platform');
});

// ---- leave support mode
router.post('/exit', (req, res) => {
  const id = req.session.companyId;
  delete req.session.companyId; delete req.session.userId; delete req.session.sk;
  res.redirect(id ? `/platform/companies/${id}` : '/platform');
});

// ---- companies
function overview(c: Company) {
  return { ...c, state: saas.state(c), ends: saas.endsOn(c), used: saas.activeStaff(c) };
}
router.get('/', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const plans = new Map(saas.plans().map((p) => [p.id, p]));
  const companies = all<Company>('SELECT * FROM companies ORDER BY id DESC').map((c) => ({ ...overview(c), plan: plans.get(c.plan_id) }));
  const counts = { total: companies.length, trial: 0, active: 0, expired: 0, suspended: 0 };
  for (const c of companies) counts[c.state]++;
  const rows = q ? companies.filter((c) => `${c.name} ${c.slug} ${c.contact_email || ''}`.toLowerCase().includes(q)) : companies;
  res.render('platform/companies', { title: 'Companies', rows, counts, q });
});

router.get('/companies/new', (req, res) => res.render('platform/company-new', { title: 'Add company', f: {}, errors: [], plans: saas.plans() }));
router.post('/companies', (req, res) => {
  const b = req.body as Form;
  const password = String(b.password || '').trim() || tempPassword();
  const f: Form = { ...b, password };
  const planId = Number(b.plan_id) || undefined;
  const errors = saas.validateSignup(f, planId);
  if (errors.length) return res.status(422).render('platform/company-new', { title: 'Add company', f: b, errors, plans: saas.plans() });
  const company = saas.createCompany(f, { mustChange: 1, planId });
  audit(req, 'company_create', 'company', company.id, { slug: company.slug });
  tenant.runAs(company, () => mailer.accountEmail({ to: company.contact_email, name: company.contact_name, loginId: company.contact_email, password }));
  flash(req, 'ok', `${company.name} created. Company code: ${company.slug} | Login: ${company.contact_email} | Temporary password: ${password} (not shown again).`);
  res.redirect(`/platform/companies/${company.id}`);
});

router.param('id', (req, res, next, id) => {
  req.target = saas.companyById(id);
  if (!req.target!) return notFound(res);
  next();
});
const back = (req: Request) => `/platform/companies/${req.target!.id}`;
const admins = (c: Company) => tenant.runAs(c, () => all<User & { name: string; email: string | null; mobile: string | null; emp_code: string }>(`SELECT u.id,u.status,u.last_login,e.name,e.email,e.mobile,e.emp_code FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.role='admin' ORDER BY u.id`));

router.get('/companies/:id', (req, res) => {
  res.render('platform/company', { title: req.target!.name, c: overview(req.target!), plans: saas.plans(), admins: admins(req.target!), payments: saas.payments(req.target!.id) });
});

router.post('/companies/:id/status', (req, res) => {
  const status = (req.body as Form).status === 'suspended' ? 'suspended' : 'active';
  run('UPDATE companies SET status=? WHERE id=?', status, req.target!.id);
  audit(req, 'company_status', 'company', req.target!.id, { status });
  mailer.send({ to: req.target!.contact_email, subject: `${req.target!.name}: account ${status === 'suspended' ? 'suspended' : 'reactivated'}`, text: `Hello ${req.target!.contact_name || ''},\n\nThe HR portal account for ${req.target!.name} has been ${status === 'suspended' ? 'suspended. Please contact us' : 'reactivated'}.\n` });
  flash(req, 'ok', `Company ${status === 'suspended' ? 'suspended. Its staff can no longer use the portal' : 'reactivated'}.`);
  res.redirect(back(req));
});

router.post('/companies/:id/subscription', (req, res) => {
  const b = req.body as Form;
  const plan = saas.planById(b.plan_id);
  const date = (v: string | undefined) => (v ? (T.isDate(v) ? v : undefined) : null);
  const trial = date(b.trial_ends), paid = date(b.paid_until);
  if (!plan || trial === undefined || paid === undefined) { flash(req, 'err', 'Choose a plan and valid dates.'); return res.redirect(back(req)); }
  run('UPDATE companies SET plan_id=?,trial_ends=?,paid_until=? WHERE id=?', plan.id, trial, paid, req.target!.id);
  audit(req, 'subscription_update', 'company', req.target!.id, { plan: plan.name, trial_ends: trial, paid_until: paid });
  flash(req, 'ok', 'Subscription updated.');
  res.redirect(back(req));
});

router.post('/companies/:id/payment', (req, res) => {
  const b = req.body as Form;
  const plan = saas.planById(b.plan_id);
  const months = Number(b.months), amount = Number(b.amount);
  if (!plan || !Number.isInteger(months) || months < 1 || months > 36 || !Number.isFinite(amount) || amount < 0) { flash(req, 'err', 'Enter a plan, 1–36 months and the amount received.'); return res.redirect(back(req)); }
  const until = saas.recordPayment(req.target!, { planId: plan.id, months, amount, note: String(b.note || '').trim(), by: req.platformAdmin!.email });
  audit(req, 'payment_record', 'company', req.target!.id, { plan: plan.name, months, amount, until });
  mailer.send({ to: req.target!.contact_email, subject: `${req.target!.name}: payment received`, text: `Hello ${req.target!.contact_name || ''},\n\nWe received ${amount} for the ${plan.name} plan (${months} month(s)). Your subscription is paid until ${T.fmtDate(until)}.\n` });
  flash(req, 'ok', `Payment recorded. Paid until ${T.fmtDate(until)}.`);
  res.redirect(back(req));
});

// ---- the company's administrators
router.post('/companies/:id/admins', (req, res) => {
  const b = req.body as Form;
  const name = String(b.name || '').trim(), email = String(b.email || '').trim();
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { flash(req, 'err', 'Enter a name and a valid email address.'); return res.redirect(back(req)); }
  const full = saas.staffLimitError(req.target!);
  if (full) { flash(req, 'err', full); return res.redirect(back(req)); }
  const password = tempPassword();
  const added = tenant.runAs(req.target!, () => {
    if (get('SELECT 1 FROM employees WHERE lower(email)=lower(?)', email)) return false;
    const empId = createEmployeeWithUser({ name, email, role: 'admin', password, designation: 'Administrator', department: 'Administration' });
    run('UPDATE employees SET track_attendance=0 WHERE id=?', empId);
    mailer.accountEmail({ to: email, name, loginId: email, password });
    return true;
  });
  if (!added) { flash(req, 'err', 'Someone in this company already uses that email.'); return res.redirect(back(req)); }
  audit(req, 'company_admin_add', 'company', req.target!.id, { email });
  flash(req, 'ok', `Administrator added. Login: ${email} | Temporary password: ${password} (not shown again).`);
  res.redirect(back(req));
});

router.post('/companies/:id/admins/:uid/reset', (req, res) => {
  const password = tempPassword();
  const who = tenant.runAs(req.target!, (): (Account & { full?: undefined }) | { full: string; name?: undefined; email?: undefined } | null => {
    const u = get<Account>("SELECT u.id,u.status,e.name,e.email FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.id=? AND u.role='admin'", Number(req.params.uid));
    if (!u) return null;
    // A reset reactivates the account, so it must fit the plan like any other reactivation.
    const full = u.status === 'active' ? null : saas.staffLimitError(req.target!);
    if (full) return { full };
    run("UPDATE users SET password_hash=?,must_change=1,status='active' WHERE id=?", bcrypt.hashSync(password, 10), u.id);
    A.dropSessions(u.id);
    mailer.accountEmail({ to: u.email, name: u.name, loginId: u.email, password, reset: true });
    return u;
  });
  if (!who) { flash(req, 'err', 'Administrator not found.'); return res.redirect(back(req)); }
  if (who.full) { flash(req, 'err', who.full); return res.redirect(back(req)); }
  audit(req, 'company_admin_reset', 'company', req.target!.id, { email: who.email });
  flash(req, 'ok', `Temporary password for ${who.name}: ${password} (not shown again).`);
  res.redirect(back(req));
});

router.post('/companies/:id/admins/:uid/status', (req, res) => {
  const status = (req.body as Form).status;
  if (status !== 'active' && status !== 'inactive') { flash(req, 'err', 'Choose whether to activate or deactivate.'); return res.redirect(back(req)); }
  const out = tenant.runAs(req.target!, (): { error: string; u?: undefined } | { error?: undefined; u: Account } => {
    const u = get<Account>("SELECT u.id,u.status,e.name,e.email FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.id=? AND u.role='admin'", Number(req.params.uid) || 0);
    if (!u) return { error: 'Administrator not found.' };
    if (status === 'inactive' && !get("SELECT 1 FROM users WHERE role='admin' AND status='active' AND id<>?", u.id)) {
      return { error: 'A company needs at least one active administrator. Add or reactivate another one first.' };
    }
    if (status === 'active' && u.status !== 'active') {
      const full = saas.staffLimitError(req.target!);
      if (full) return { error: full };
    }
    run('UPDATE users SET status=? WHERE id=?', status, u.id);
    if (status !== 'active') A.dropSessions(u.id); // force sign-out
    return { u };
  });
  if (out.error) { flash(req, 'err', out.error); return res.redirect(back(req)); }
  audit(req, 'company_admin_status', 'company', req.target!.id, { email: out.u!.email, status });
  flash(req, 'ok', `${out.u!.name} is now ${status}.`);
  res.redirect(back(req));
});

// ---- support mode: manage the company's staff, settings and office location
router.post('/companies/:id/support', (req, res) => {
  const admin = tenant.runAs(req.target!, () => get<Id>("SELECT id FROM users WHERE role='admin' AND status='active' ORDER BY id LIMIT 1"));
  if (!admin) { flash(req, 'err', 'This company has no active administrator. Reset or add one first.'); return res.redirect(back(req)); }
  req.session.companyId = req.target!.id;
  req.session.userId = admin.id;
  delete req.session.sk; // the company administrator's own sign-outs must not affect this session
  audit(req, 'support_enter', 'company', req.target!.id, { slug: req.target!.slug });
  res.redirect((req.body as Form).to === 'settings' ? '/settings#office' : '/staff');
});

// ---- plans
router.get('/plans', (req, res) => res.render('platform/plans', { title: 'Plans', plans: saas.plans() }));
function planFields(b: Form): [string, number, number] | null {
  const name = String(b.name || '').trim(), max = Number(b.max_staff), price = Number(b.price_month);
  return name && Number.isInteger(max) && max > 0 && Number.isFinite(price) && price >= 0 ? [name, max, price] : null;
}
router.post(['/plans', '/plans/:planId'], (req, res) => {
  const b = req.body as Form;
  const f = planFields(b);
  const planId = Number(req.params.planId) || 0;
  if (!f) flash(req, 'err', 'Enter a name, a staff limit and a monthly price.');
  else if (get('SELECT 1 FROM plans WHERE lower(name)=lower(?) AND id<>?', f[0], planId)) flash(req, 'err', 'A plan with that name exists.');
  else {
    if (planId) run('UPDATE plans SET name=?,max_staff=?,price_month=?,active=? WHERE id=?', ...f, b.active ? 1 : 0, planId);
    else run('INSERT INTO plans(name,max_staff,price_month) VALUES(?,?,?)', ...f);
    audit(req, 'plan_save', 'plan', planId, { name: f[0] });
    flash(req, 'ok', 'Plan saved.');
  }
  res.redirect('/platform/plans');
});

// ---- email and activity
router.get('/email', (req, res) => res.render('platform/email', { title: 'Email', s: mailer.status(), from: process.env.SMTP_USER || '' }));
router.post('/email/test', (req, res) => {
  if (!mailer.send({ to: req.platformAdmin!.email, subject: 'Test email from the HR platform', text: 'Email notifications are working.\n' })) flash(req, 'err', 'Email is not configured. Set SMTP_USER and SMTP_PASS.');
  else flash(req, 'ok', `Test email queued for ${req.platformAdmin!.email}. Refresh in a moment to see the result.`);
  res.redirect('/platform/email');
});
router.post('/email/retry', (req, res) => {
  run("UPDATE email_outbox SET status='queued',attempts=0 WHERE status='queued'");
  mailer.flush().catch(() => {});
  flash(req, 'ok', 'Sending waiting messages.');
  res.redirect('/platform/email');
});
// ---- move the whole platform to another database
// The connection string is used for the one request (or copy) only: never stored, logged or sent back to the page.
const databasePage = (res: Response, extra: { test?: dbCopy.Inspection; error?: string } = {}, code = 200) => {
  res.set('Cache-Control', 'no-store').status(code).render('platform/database', {
    title: 'Database', current: drv.dialect === 'pg' ? 'Postgres' : 'SQLite', job: dbCopy.status(),
    envSecret: !!process.env.SESSION_SECRET, test: null, error: null, ...extra,
  });
};
const BAD_URL = 'Paste a Postgres connection string such as postgresql://user:password@host/database.';

router.get('/database', (req, res) => databasePage(res));
router.post('/database/test', async (req, res) => {
  const config = dbCopy.parseTarget((req.body as Form).url);
  if (!config) return databasePage(res, { error: BAD_URL }, 422);
  try {
    const test = await dbCopy.inspect(config);
    audit(req, 'database_test', 'database', null, { hasData: test.hasData });
    databasePage(res, { test });
  } catch (e) {
    const reason = dbCopy.safeError(e);
    audit(req, 'database_test', 'database', null, { error: reason });
    databasePage(res, { error: reason }, 422);
  }
});

router.post('/database/copy', async (req, res) => {
  const b = req.body as Form;
  const me = req.platformAdmin!;
  const throttle = `dbcopy:${me.email}`;
  if (A.tooManyAttempts(req, throttle)) return databasePage(res, { error: 'Too many failed attempts. Please wait 15 minutes.' }, 429);
  if (!bcrypt.compareSync(String(b.password || ''), me.password_hash)) {
    A.recordFailure(req, throttle);
    audit(req, 'database_copy_denied', 'database', null, { reason: 'wrong password' });
    return databasePage(res, { error: 'Your password is incorrect.' }, 422);
  }
  A.clearFailures(req, throttle);
  const config = dbCopy.parseTarget(b.url);
  if (!config) return databasePage(res, { error: BAD_URL }, 422);
  if (dbCopy.running()) return databasePage(res, { error: 'A copy is already running.' }, 409);
  audit(req, 'database_copy_start', 'database', null, {}); // written first, so it is part of the copy
  const copy = dbCopy.start(config)!;
  const done = copy.done.then((j) => tenant.platform(() => audit(req, j.error ? 'database_copy_failed' : 'database_copy', 'database', null,
    j.error ? { error: j.error } : { companies: j.companies, rows: j.rows.reduce((n, r) => n + r.target, 0), differences: j.rows.filter((r) => r.source !== r.target).length })))
    .catch((e: unknown) => console.error('[database copy]', dbCopy.safeError(e)));
  if (!process.env.VERCEL) return res.redirect('/platform/database'); // the page follows the progress
  await done; // serverless: nothing runs after the reply
  databasePage(res);
});

router.get('/activity', (req, res) => res.render('platform/activity', { title: 'Activity', rows: all<AuditLog>('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200') }));

export default router;
