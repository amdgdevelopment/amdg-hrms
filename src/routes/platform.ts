// Main administrator console: all companies, their subscriptions and administrators, plans and email.
import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { drv, get, all, run, tx, setSetting, createEmployeeWithUser } from '../db';
import * as A from '../auth';
import { audit } from '../audit';
import { flash, intParam } from '../util';
import * as saas from '../saas';
import * as mailer from '../mailer';
import * as verification from '../verification';
import * as dbCopy from '../dbCopy';
import * as tenant from '../tenant';
import * as platformAdmins from '../platformAdmins';
import * as loginCode from '../loginCode';
import * as tokens from '../tokens';
import T from '../time';
import { MODULES } from '../modules';
import platformReports from './platformReports';
import type { Request, Response } from 'express';

type Account = { id: number; status: string; name: string; email: string };
import type { AuditLog, Company, Count, Id, PlanRequest, PlatformAdmin, Plan, User } from '../types/rows';
import type { Form } from '../types/express';

const router = express.Router();
router.use((req, res, next) => tenant.platform(next)); // everything here works on the platform database
router.use((req, res, next) => { res.locals.platformAdmin = req.platformAdmin; res.locals.user = null; next(); });

const tempPassword = () => crypto.randomBytes(5).toString('base64url') + '@' + (10 + crypto.randomInt(90));
const notFound = (res: Response) => res.status(404).render('error', { title: 'Not found', message: 'That company does not exist.' });
const strong = (pw: string) => pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);

// ---- sign in
const loginPage = (res: Response, error: string | null, email = '', status = error ? 401 : 200) =>
  res.status(status).render('platform/login', { title: 'Main administrator', error, email });
const codePage = (res: Response, a: PlatformAdmin, extra: { error?: string; notice?: string }, status = 200) =>
  res.status(status).render('platform/code', { title: 'Enter your sign-in code', email: a.email.replace(/^(.).*(@.*)$/, '$1***$2'), error: null, notice: null, ...extra });
const newSession = (req: Request) => new Promise<boolean>((done) => req.session.regenerate((err) => done(!err)));
const passwordMark = (a: PlatformAdmin) => crypto.createHash('sha256').update(a.password_hash).digest('hex');
const NO_SESSION = 'Could not start a session. Please try again.';
const CODE_ERRORS = {
  wait: 'A code was requested moments ago. Please wait a minute and try again.',
  limit: 'Too many codes have been requested. Please try again in an hour.',
  failed: 'The sign-in code could not be emailed, so you have not been signed in. Please try again. If email is not working, set PLATFORM_2FA=0 on the server and restart.',
};

async function signIn(req: Request, res: Response, a: PlatformAdmin) {
  if (!(await newSession(req))) return loginPage(res, NO_SESSION, a.email);
  req.session.platformId = a.id;
  audit(req, 'platform_login', 'platform_admin', a.id, { email: a.email });
  res.redirect('/platform');
}

router.get('/login', (req, res) => (req.platformAdmin ? res.redirect('/platform') : loginPage(res, null)));
router.post('/login', async (req, res) => {
  const b = req.body as Form;
  const email = String(b.email || '').trim();
  if (A.tooManyAttempts(req, email)) return loginPage(res, 'Too many failed attempts. Please wait 15 minutes.', email);
  const a = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE lower(email)=lower(?)', email);
  if (!a || !bcrypt.compareSync(String(b.password || ''), a.password_hash)) { A.recordFailure(req, email); return loginPage(res, 'Incorrect login details.', email); }
  if (platformAdmins.isDisabled(a.id)) return loginPage(res, 'This account is disabled.', email);
  A.clearFailures(req, email);
  if (!loginCode.required()) return signIn(req, res, a);

  const sent = await loginCode.send(a);
  // Signing in again soon after keeps the code already sent, with the tries it has left.
  const earlier = 'error' in sent && sent.error !== 'failed' ? loginCode.live(a.id) : null;
  const codeId = 'id' in sent ? sent.id : earlier?.id;
  if (!codeId) return loginPage(res, CODE_ERRORS[(sent as { error: keyof typeof CODE_ERRORS }).error], email);
  if (!(await newSession(req))) return loginPage(res, NO_SESSION, email);
  req.session.pending2fa = { adminId: a.id, codeId, pw: passwordMark(a), at: Date.now() };
  if (earlier) flash(req, 'ok', 'Use the code we already emailed you.');
  res.redirect('/platform/login/code');
});

// The account waiting for its code: password accepted recently, and neither changed nor disabled since.
function waiting(req: Request) {
  const p = req.session.pending2fa;
  const a = p && Date.now() - p.at < 30 * 60000 ? platformAdmins.activeById(p.adminId) : null;
  return a && p && passwordMark(a) === p.pw ? { a, p } : null;
}

router.get('/login/code', (req, res) => {
  const w = waiting(req);
  if (!w) return res.redirect('/platform/login');
  codePage(res, w.a, {});
});
router.post('/login/code', async (req, res) => {
  const w = waiting(req);
  if (!w) return res.redirect('/platform/login');
  const code = String((req.body as Form).code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return codePage(res, w.a, { error: 'Enter the 6-digit code from the email.' }, 422);
  const result = loginCode.check(w.p.codeId, w.a.id, code);
  if (result === 'ok') return signIn(req, res, w.a);
  audit(req, 'platform_login_code_failed', 'platform_admin', w.a.id, { email: w.a.email });
  codePage(res, w.a, { error: result === 'wrong' ? 'That code is not correct.' : 'That code can no longer be used. Send a new one.' }, 401);
});
router.post('/login/code/resend', async (req, res) => {
  const w = waiting(req);
  if (!w) return res.redirect('/platform/login');
  const sent = await loginCode.send(w.a);
  if ('error' in sent) return codePage(res, w.a, { error: CODE_ERRORS[sent.error] }, sent.error === 'failed' ? 502 : 429);
  req.session.pending2fa = { ...w.p, codeId: sent.id };
  codePage(res, w.a, { notice: 'A new code was sent. The earlier one no longer works.' });
});

router.use((req, res, next) => {
  if (!req.platformAdmin) return res.redirect('/platform/login');
  if (req.platformAdmin.must_change && req.path !== '/password' && req.path !== '/logout') return res.redirect('/platform/password');
  res.locals.pendingRequests = get<Count>("SELECT COUNT(*) c FROM plan_requests WHERE status='pending'")!.c;
  next();
});
router.use(platformReports); // dashboard, finance, users: behind the same sign-in

router.post('/logout', (req, res) => {
  const me = req.platformAdmin!; // the sign-in gate above lets nobody else through
  audit(req, 'platform_logout', 'platform_admin', me.id, { email: me.email });
  req.session.destroy(() => res.redirect('/platform/login'));
});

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

// ---- change your own email address: confirmed by a link sent to the new one (see recovery.ts)
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const emailTaken = (email: string) => !!get('SELECT 1 FROM platform_admins WHERE lower(email)=lower(?)', email);
router.post('/account/email', async (req, res) => {
  const b = req.body as Form;
  const me = req.platformAdmin!;
  const email = String(b.email || '').trim();
  const done = (type: 'ok' | 'err', msg: string) => { flash(req, type, msg); res.redirect('/platform/password'); };
  const throttle = `email-change:${me.email}`;
  if (A.tooManyAttempts(req, throttle)) return done('err', 'Too many failed attempts. Please wait 15 minutes.');
  if (!bcrypt.compareSync(String(b.password || ''), me.password_hash)) { A.recordFailure(req, throttle); return done('err', 'Current password is incorrect.'); }
  A.clearFailures(req, throttle);
  if (!EMAIL_RE.test(email) || email.length > 200) return done('err', 'Enter a valid email address.');
  if (email.toLowerCase() === me.email.toLowerCase()) return done('err', 'That is already your address.');
  if (emailTaken(email)) return done('err', 'Another main administrator uses that address.');
  if (!mailer.linksEnabled()) return done('err', 'Changing the address needs email: set SMTP_USER, SMTP_PASS and APP_URL.');
  const token = tokens.issue({ purpose: 'verify', scope: 'platform', companyId: 0, accountId: me.id }, email, me.password_hash);
  if (!token) return done('err', 'A link was sent recently. Please wait a while before asking for another (at most 3 an hour).');
  const sent = await mailer.sendNow({ to: email, subject: 'Confirm your new email address', text: `Hello ${me.name},\n\nUse this link within 60 minutes to make this your main administrator sign-in address:\n${mailer.appUrl()}/platform/confirm-email?token=${token}\n\nIf you did not ask for it, ignore this email.\n` });
  if (!sent) return done('err', 'The confirmation email could not be sent, so nothing changed. Please try again later.');
  mailer.send({ to: me.email, subject: 'A change of your email address was requested', text: `Hello ${me.name},\n\nSomeone signed in as you asked to change the main administrator sign-in address to ${email}. It changes only if the link sent there is confirmed.\n\nIf this was not you, change your password now.\n` });
  audit(req, 'platform_email_change_request', 'platform_admin', me.id, { from: me.email, to: email });
  done('ok', `A confirmation link was sent to ${email}. Your address changes when you confirm it.`);
});

// ---- the other main administrators
type AdminRow = Pick<PlatformAdmin, 'id' | 'name' | 'email' | 'must_change' | 'created_at'> & { disabled_at: string | null };
router.get('/admins', (req, res) => res.render('platform/admins', {
  title: 'Administrators', me: req.platformAdmin!.id,
  admins: all<AdminRow>(`SELECT a.id,a.name,a.email,a.must_change,a.created_at,d.disabled_at FROM platform_admins a
    LEFT JOIN platform_admin_disabled d ON d.admin_id=a.id ORDER BY a.id`),
}));

// Sends the temporary password at once (never stored) and says on screen whether it went.
async function givePassword(req: Request, who: Pick<PlatformAdmin, 'name' | 'email'>, password: string, done: string) {
  const link = mailer.appUrl() ? `\nSign in: ${mailer.appUrl()}/platform/login` : '';
  const sent = await mailer.sendNow({ to: who.email, subject: 'Your main administrator password', secret: password, text: `Hello ${who.name},\n\n${done}\n\nLogin: ${who.email}\nTemporary password: ${password}\nYou must change it when you sign in.\n${link}\n` });
  flash(req, 'ok', `${done} Login: ${who.email} | Temporary password: ${password} (not shown again).${sent ? ' It was also emailed to them.' : ' It was not emailed: pass it on yourself.'}`);
}

router.post('/admins', async (req, res) => {
  const b = req.body as Form;
  const name = String(b.name || '').trim(), email = String(b.email || '').trim();
  const refuse = (msg: string) => { flash(req, 'err', msg); res.redirect('/platform/admins'); };
  if (!name || name.length > 100 || !EMAIL_RE.test(email) || email.length > 200) return refuse('Enter a name and a valid email address.');
  if (emailTaken(email)) return refuse('A main administrator with that email already exists.');
  const password = tempPassword();
  const id = Number(run('INSERT INTO platform_admins(name,email,password_hash,must_change,created_at) VALUES(?,?,?,1,?)', name, email, bcrypt.hashSync(password, 10), T.stamp()).lastInsertRowid);
  audit(req, 'platform_admin_add', 'platform_admin', id, { email });
  await givePassword(req, { name, email }, password, 'Main administrator added.');
  res.redirect('/platform/admins');
});

router.post('/admins/:aid/status', (req, res) => {
  const status = (req.body as Form).status;
  const me = req.platformAdmin!;
  const refuse = (msg: string) => { flash(req, 'err', msg); res.redirect('/platform/admins'); };
  if (status !== 'active' && status !== 'disabled') return refuse('Choose whether to enable or disable.');
  const out = tx((): { error: string } | { target: PlatformAdmin } => {
    drv.lockTx(); // two administrators must not disable each other at the same moment
    const target = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE id=?', intParam(req.params.aid));
    if (!target) return { error: 'Administrator not found.' };
    if (status === 'active') run('DELETE FROM platform_admin_disabled WHERE admin_id=?', target.id);
    else {
      if (target.id === me.id) return { error: 'You cannot disable your own account.' };
      if (platformAdmins.isDisabled(me.id) || !get('SELECT 1 FROM platform_admins a WHERE a.id<>? AND NOT EXISTS (SELECT 1 FROM platform_admin_disabled d WHERE d.admin_id=a.id)', target.id)) {
        return { error: 'At least one main administrator must stay active.' };
      }
      run('INSERT OR IGNORE INTO platform_admin_disabled(admin_id,disabled_by,disabled_at) VALUES(?,?,?)', target.id, me.id, T.stamp());
      A.dropPlatformSessions(target.id, '');
      loginCode.cancel(target.id);
    }
    return { target };
  });
  if ('error' in out) return refuse(out.error);
  audit(req, status === 'active' ? 'platform_admin_enable' : 'platform_admin_disable', 'platform_admin', out.target.id, { email: out.target.email });
  flash(req, 'ok', `${out.target.name} is now ${status}.`);
  res.redirect('/platform/admins');
});

router.post('/admins/:aid/reset', async (req, res) => {
  const target = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE id=?', intParam(req.params.aid));
  const refuse = (msg: string) => { flash(req, 'err', msg); res.redirect('/platform/admins'); };
  if (!target) return refuse('Administrator not found.');
  if (target.id === req.platformAdmin!.id) return refuse('Change your own password on the Password page.');
  if (platformAdmins.isDisabled(target.id)) return refuse('Enable the account before resetting its password.');
  const password = tempPassword();
  run('UPDATE platform_admins SET password_hash=?,must_change=1 WHERE id=?', bcrypt.hashSync(password, 10), target.id);
  A.dropPlatformSessions(target.id, '');
  loginCode.cancel(target.id);
  audit(req, 'platform_admin_reset', 'platform_admin', target.id, { email: target.email });
  await givePassword(req, target, password, `Password reset for ${target.name}.`);
  res.redirect('/platform/admins');
});

// ---- leave support mode
router.post('/exit', (req, res) => {
  const id = req.session.companyId;
  delete req.session.companyId; delete req.session.userId; delete req.session.sk;
  res.redirect(id ? `/platform/companies/${id}` : '/platform');
});

// ---- companies
function overview(c: Company) {
  return { ...c, state: saas.state(c), ends: saas.endsOn(c), used: saas.activeStaff(c), effectivePlanId: saas.effectivePlanId(c) };
}
router.get('/', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const plans = new Map(saas.plans().map((p) => [p.id, p]));
  const companies = all<Company>('SELECT * FROM companies ORDER BY id DESC').map((c) => { const o = overview(c); return { ...o, plan: plans.get(o.effectivePlanId) }; });
  const counts = { total: companies.length, trial: 0, active: 0, free: 0, expired: 0, suspended: 0 };
  for (const c of companies) counts[c.state]++;
  const rows = q ? companies.filter((c) => `${c.name} ${c.slug} ${c.contact_email || ''}`.toLowerCase().includes(q)) : companies;
  res.render('platform/companies', { title: 'Companies', rows, counts, q });
});

// "defaultPlanId" is the plan a trial starts on, preselected in the form.
const newCompanyPage = (res: Response, f: Form, errors: string[], status = 200): void => res.status(status).render('platform/company-new', {
  title: 'Add company', f, errors, plans: saas.plans(), defaultPlanId: saas.signupPlan(undefined)?.id ?? null, freePlanId: saas.freePlanId(),
});
router.get('/companies/new', (req, res) => newCompanyPage(res, {}, []));
router.post('/companies', (req, res) => {
  const b = req.body as Form;
  const password = String(b.password || '').trim() || tempPassword();
  const f: Form = { ...b, password };
  const planId = Number(b.plan_id) || undefined;
  const errors = saas.validateSignup(f, planId);
  if (errors.length) return newCompanyPage(res, b, errors, 422);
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
const NO_FREE_PAYMENT = 'The Free plan takes no payments. Choose a paid plan.';
const back = (req: Request) => `/platform/companies/${req.target!.id}`;
const admins = (c: Company) => tenant.runAs(c, () => all<User & { name: string; email: string | null; mobile: string | null; emp_code: string }>(`SELECT u.id,u.status,u.last_login,e.name,e.email,e.mobile,e.emp_code FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.role='admin' ORDER BY u.id`));

router.get('/companies/:id', (req, res) => {
  res.render('platform/company', { title: req.target!.name, c: overview(req.target!), plans: saas.plans().map((p) => ({ ...p, periods: saas.periodsOf(p), free: saas.isFreePlan(p.id) })), admins: admins(req.target!), payments: saas.payments(req.target!.id), unverified: verification.unverified(req.target!.id) });
});

router.post('/companies/:id/status', (req, res) => {
  const status = (req.body as Form).status === 'suspended' ? 'suspended' : 'active';
  run('UPDATE companies SET status=? WHERE id=?', status, req.target!.id);
  audit(req, 'company_status', 'company', req.target!.id, { status });
  flash(req, 'ok', `Company ${status === 'suspended' ? 'suspended. Its staff can no longer use the portal' : 'reactivated'}.`);
  res.redirect(back(req));
});

// Confirms a company's email address by hand, for when the link never arrived.
router.post('/companies/:id/verify', (req, res) => {
  if (verification.markVerified(req.target!.id)) {
    audit(req, 'company_verify', 'company', req.target!.id, { slug: req.target!.slug });
    flash(req, 'ok', 'Email address marked as verified.');
  } else flash(req, 'ok', 'This company does not need verification.');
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
  const months = saas.periodMonths(b), amount = Number(b.amount);
  if (!plan || !months || saas.priceFor(plan, months) === null || !String(b.amount ?? '').trim() || !Number.isFinite(amount) || amount < 0 || amount > 1e9) { flash(req, 'err', 'Enter a plan, a billing period it offers and the amount received.'); return res.redirect(back(req)); }
  if (saas.isFreePlan(plan.id)) { flash(req, 'err', NO_FREE_PAYMENT); return res.redirect(back(req)); }
  const until = saas.recordPayment(req.target!, { planId: plan.id, months, amount, note: String(b.note || '').trim(), by: req.platformAdmin!.email });
  audit(req, 'payment_record', 'company', req.target!.id, { plan: plan.name, months, amount, until });
  flash(req, 'ok', `Payment recorded. Paid until ${T.fmtDate(until)}.`);
  res.redirect(back(req));
});

// ---- the company's administrators
router.post('/companies/:id/admins', (req, res) => {
  const b = req.body as Form;
  const name = String(b.name || '').trim(), email = String(b.email || '').trim();
  if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { flash(req, 'err', 'Enter a name and a valid email address.'); return res.redirect(back(req)); }
  const password = tempPassword();
  const added = saas.takePlace(req.target!, () => {
    if (get('SELECT 1 FROM employees WHERE lower(email)=lower(?)', email)) return false;
    const empId = createEmployeeWithUser({ name, email, role: 'admin', password, designation: 'Administrator', department: 'Administration' });
    run('UPDATE employees SET track_attendance=0 WHERE id=?', empId);
    return true;
  });
  if (added.full !== undefined) { flash(req, 'err', added.full); return res.redirect(back(req)); }
  if (!added.value) { flash(req, 'err', 'Someone in this company already uses that email.'); return res.redirect(back(req)); }
  tenant.runAs(req.target!, () => mailer.accountEmail({ to: email, name, loginId: email, password }));
  audit(req, 'company_admin_add', 'company', req.target!.id, { email });
  flash(req, 'ok', `Administrator added. Login: ${email} | Temporary password: ${password} (not shown again).`);
  res.redirect(back(req));
});

router.post('/companies/:id/admins/:uid/reset', (req, res) => {
  const password = tempPassword();
  const who = tenant.runAs(req.target!, () => get<Account>("SELECT u.id,u.status,e.name,e.email FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.id=? AND u.role='admin'", Number(req.params.uid) || 0));
  if (!who) { flash(req, 'err', 'Administrator not found.'); return res.redirect(back(req)); }
  const hash = bcrypt.hashSync(password, 10);
  // A reset reactivates the account, so it must fit the plan like any other reactivation.
  const { full } = saas.takePlace(req.target!,
    () => run("UPDATE users SET password_hash=?,must_change=1,status='active' WHERE id=?", hash, who.id),
    () => get<User>('SELECT status FROM users WHERE id=?', who.id)?.status !== 'active');
  if (full) { flash(req, 'err', full); return res.redirect(back(req)); }
  tenant.runAs(req.target!, () => {
    A.dropSessions(who.id);
    mailer.accountEmail({ to: who.email, name: who.name, loginId: who.email, password, reset: true });
  });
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
    const save = () => run('UPDATE users SET status=? WHERE id=?', status, u.id);
    if (status === 'active') {
      const { full } = saas.takePlace(req.target!, save, () => get<User>('SELECT status FROM users WHERE id=?', u.id)?.status !== 'active');
      if (full) return { error: full };
    } else {
      save();
      A.dropSessions(u.id); // force sign-out
    }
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
// Why a plan must stay, or null when it can be deleted. Companies and payments keep pointing at their plan.
function keptBecause(planId: number): string | null {
  const count = (sql: string) => get<Count>(sql, planId)!.c;
  if (saas.isFreePlan(planId)) return 'the Free plan is always needed';
  const companies = count('SELECT COUNT(*) c FROM companies WHERE plan_id=?');
  if (companies) return `${companies} company(ies) are on it`;
  if (count('SELECT COUNT(*) c FROM payments WHERE plan_id=?')) return 'payments are recorded against it';
  if (count("SELECT COUNT(*) c FROM plan_requests WHERE plan_id=? AND status='pending'")) return 'a request for it is waiting';
  return null;
}
router.get('/plans', (req, res) => {
  const used = new Map(all<{ plan_id: number; c: number }>('SELECT plan_id, COUNT(*) c FROM companies GROUP BY plan_id').map((r) => [r.plan_id, r.c]));
  res.render('platform/plans', { title: 'Plans', modules: MODULES, plans: saas.planCards().map((p) => ({ ...p, companies: used.get(p.id) || 0, kept: keptBecause(p.id) })) });
});
function planFields(b: Form): [string, number, number] | null {
  const name = String(b.name || '').trim(), max = Number(b.max_staff), price = Number(b.price_month);
  return name && name.length <= 60 && String(b.price_month ?? '').trim() &&Number.isInteger(max) && max > 0 && max <= 1000000 && Number.isFinite(price) && price >= 0 && price <= 1e9 ? [name, max, price] : null;
}
// The quarterly and annual prices. Empty means the plan is not sold that way; a field that was not sent keeps its value.
function periodPrices(b: Form, planId: number): { error: string } | { values: [number | null, number | null] } {
  const now = planId ? saas.planById(planId) : null;
  const read = (sent: string | undefined, stored: number | null | undefined) => (sent === undefined ? stored ?? null : String(sent).trim() ? Number(sent) : null);
  const values: [number | null, number | null] = [read(b.price_quarter, now?.price_quarter), read(b.price_year, now?.price_year)];
  return values.every((v) => v === null || (Number.isFinite(v) && v >= 0 && v <= 1e9)) ? { values } : { error: 'Enter valid quarterly and annual prices, or leave them empty.' };
}
// The card fields. A field that was not sent keeps its stored value. Returns a message when something is wrong.
type PlanForm = Form & { modules?: string | string[] };
function cardFields(b: PlanForm, planId: number): { error: string } | { values: [string | null, number | null, string | null, string | null, number] } {
  const now = planId ? saas.detailsOf(planId) : undefined;
  const tagline = b.tagline === undefined ? now?.tagline || null : String(b.tagline).trim() || null;
  if (tagline && tagline.length > 120) return { error: 'The tagline can be at most 120 characters.' };
  let original = now?.original_price ?? null;
  if (b.original_price !== undefined) {
    original = String(b.original_price).trim() ? Number(b.original_price) : null;
    if (original !== null && !(Number.isFinite(original) && original >= 0 && original <= 1e9)) return { error: 'Enter a valid original price, or leave it empty.' };
  }
  let features = now?.features || null;
  if (b.features !== undefined) {
    const lines = String(b.features).split('\n').map((s) => s.trim()).filter(Boolean);
    if (lines.length > 20 || lines.some((l) => l.length > 100)) return { error: 'Use at most 20 feature lines of 100 characters each.' };
    features = lines.join('\n') || null;
  }
  const order = b.sort_order === undefined ? now?.sort_order || 0 : Number(b.sort_order || 0);
  if (!Number.isInteger(order) || order < 0 || order > 999) return { error: 'The position must be a whole number from 0 to 999.' };
  // "has_modules" says the tick boxes were on the form, so none ticked means none included.
  let disabled = now?.disabled_modules || null;
  if (b.has_modules !== undefined) {
    const ticked = ([] as string[]).concat(b.modules || []);
    if (ticked.some((k) => !MODULES.some((m) => m.key === k))) return { error: 'Unknown module.' };
    disabled = MODULES.filter((m) => !ticked.includes(m.key)).map((m) => m.key).join(',') || null;
  }
  return { values: [tagline, original, features, disabled, order] };
}
router.post(['/plans', '/plans/:planId'], (req, res) => {
  const b = req.body as PlanForm;
  const f = planFields(b);
  const planId = intParam(req.params.planId);
  const done = (type: 'ok' | 'err', msg: string) => { flash(req, type, msg); res.redirect('/platform/plans'); };
  if (!f || (req.params.planId && !saas.planById(planId))) return done('err', 'Enter a name, a staff limit and a monthly price.');
  if (get('SELECT 1 FROM plans WHERE lower(name)=lower(?) AND id<>?', f[0], planId)) return done('err', 'A plan with that name exists.');
  const card = cardFields(b, planId);
  if ('error' in card) return done('err', card.error);
  const longer = periodPrices(b, planId);
  if ('error' in longer) return done('err', longer.error);
  if (planId && saas.isFreePlan(planId) && (f[2] !== 0 || longer.values.some((v) => v !== null))) return done('err', 'The Free plan stays at ₹0 a month, with no quarterly or annual price.');
  const id = tx(() => {
    let saved = planId;
    if (planId) run('UPDATE plans SET name=?,max_staff=?,price_month=?,active=? WHERE id=?', ...f, b.active ? 1 : 0, planId);
    else saved = Number(run('INSERT INTO plans(name,max_staff,price_month) VALUES(?,?,?)', ...f).lastInsertRowid);
    run(`INSERT INTO plan_details(plan_id,tagline,original_price,features,disabled_modules,sort_order) VALUES(?,?,?,?,?,?)
      ON CONFLICT(plan_id) DO UPDATE SET tagline=excluded.tagline,original_price=excluded.original_price,features=excluded.features,disabled_modules=excluded.disabled_modules,sort_order=excluded.sort_order`, saved, ...card.values);
    run(`INSERT INTO plan_prices(plan_id,price_quarter,price_year) VALUES(?,?,?)
      ON CONFLICT(plan_id) DO UPDATE SET price_quarter=excluded.price_quarter,price_year=excluded.price_year`, saved, ...longer.values);
    return saved;
  });
  audit(req, 'plan_save', 'plan', id, { name: f[0], max_staff: f[1], price_month: f[2], price_quarter: longer.values[0], price_year: longer.values[1], disabled_modules: card.values[3] });
  done('ok', 'Plan saved.');
});

router.post('/plans/:planId/delete', (req, res) => {
  const planId = intParam(req.params.planId);
  const done = (type: 'ok' | 'err', msg: string) => { flash(req, type, msg); res.redirect('/platform/plans'); };
  const out = tx((): { error: string } | { name: string } => {
    drv.lockTx();
    const plan = saas.planById(planId);
    if (!plan) return { error: 'That plan does not exist.' };
    const why = keptBecause(plan.id);
    if (why) return { error: `${plan.name} cannot be deleted: ${why}.` };
    // Only rejected and cancelled requests can be left by now; the activity log still records them.
    for (const table of ['plan_requests', 'plan_details', 'plan_prices']) run(`DELETE FROM ${table} WHERE plan_id=?`, plan.id);
    run('DELETE FROM plans WHERE id=?', plan.id);
    return { name: plan.name };
  });
  if ('error' in out) return done('err', out.error);
  audit(req, 'plan_delete', 'plan', planId, { name: out.name });
  done('ok', `${out.name} plan deleted.`);
});

// ---- plan requests: approved by hand once the money has arrived
type RequestRow = PlanRequest & { company: string; slug: string; plan: string; price_month: number; price_quarter: number | null; price_year: number | null; max_staff: number };
router.get('/requests', (req, res) => {
  const rows = all<RequestRow>(
    `SELECT r.*, c.name company, c.slug, p.name plan, p.price_month, p.max_staff, x.price_quarter, x.price_year FROM plan_requests r
       JOIN companies c ON c.id=r.company_id JOIN plans p ON p.id=r.plan_id LEFT JOIN plan_prices x ON x.plan_id=p.id
      ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END, r.id DESC LIMIT 200`)
    .map((r) => {
      const c = r.status === 'pending' ? saas.companyById(r.company_id)! : null;
      // The period asked for is preselected; if the plan no longer offers it (or an old request asked for other months), monthly is.
      const periods = saas.periodsOf(r);
      const chosen = periods.find((p) => p.months === r.months) || periods[0]!;
      return { ...r, state: c ? saas.state(c) : null, used: c ? saas.activeStaff(c) : null, periods, period: chosen.key, suggested_amount: chosen.price };
    });
  res.render('platform/requests', { title: 'Plan requests', rows, sales: saas.contacts() });
});

router.post('/requests/:rid/approve', (req, res) => {
  const b = req.body as Form;
  const done = (type: 'ok' | 'err', msg: string) => { flash(req, type, msg); res.redirect('/platform/requests'); };
  const id = intParam(req.params.rid);
  const months = saas.periodMonths(b), amount = Number(b.amount);
  if (!String(b.amount ?? '').trim() || !months || !Number.isFinite(amount) || amount < 0 || amount > 1e9) return done('err', 'Choose monthly, quarterly or annual and enter the amount received.');
  const asked = get<PlanRequest>('SELECT * FROM plan_requests WHERE id=?', id);
  if (asked && saas.isFreePlan(asked.plan_id)) return done('err', NO_FREE_PAYMENT);
  if (asked && saas.priceFor(saas.planById(asked.plan_id)!, months) === null) return done('err', 'That plan is not sold for this period. Choose another one.');
  const note = String(b.note || '').trim().slice(0, 500);
  // Claiming the request and recording the payment happen together, so it can never be paid twice.
  const out = tx(() => {
    drv.lockTx();
    const claimed = Number(run("UPDATE plan_requests SET status='approved',months=?,decided_by=?,decided_at=? WHERE id=? AND status='pending'", months, req.platformAdmin!.email, T.stamp(), id).changes);
    if (!claimed) return null;
    const r = get<PlanRequest>('SELECT * FROM plan_requests WHERE id=?', id)!;
    const company = saas.companyById(r.company_id)!, plan = saas.planById(r.plan_id)!;
    const until = saas.recordPayment(company, { planId: plan.id, months, amount, note: note || `Plan request #${id}`, by: req.platformAdmin!.email });
    return { company, plan, until };
  });
  if (!out) return done('err', 'That request was already handled.');
  audit(req, 'plan_request_approve', 'company', out.company.id, { request: id, plan: out.plan.name, months, amount, until: out.until });
  done('ok', `${out.company.name}: ${out.plan.name} approved, paid until ${T.fmtDate(out.until)}.${out.company.status === 'suspended' ? ' The company is still suspended.' : ''}`);
});

router.post('/requests/:rid/reject', (req, res) => {
  const id = intParam(req.params.rid);
  const changed = Number(run("UPDATE plan_requests SET status='rejected',decided_by=?,decided_at=? WHERE id=? AND status='pending'", req.platformAdmin!.email, T.stamp(), id).changes);
  if (changed) audit(req, 'plan_request_reject', 'company', get<PlanRequest>('SELECT * FROM plan_requests WHERE id=?', id)!.company_id, { request: id });
  flash(req, changed ? 'ok' : 'err', changed ? 'Request rejected.' : 'That request was already handled.');
  res.redirect('/platform/requests');
});

// Who companies are told to contact about plans and payment.
router.post('/contact', (req, res) => {
  const b = req.body as Form;
  const name = String(b.sales_name || '').trim(), email = String(b.sales_email || '').trim(), phone = String(b.sales_phone || '').trim();
  const done = (type: 'ok' | 'err', msg: string) => { flash(req, type, msg); res.redirect('/platform/requests'); };
  if (name.length > 100) return done('err', 'The name can be at most 100 characters.');
  if (email && (email.length > 200 || !EMAIL_RE.test(email))) return done('err', 'Enter a valid email address, or leave it empty.');
  if (phone && !/^[0-9+()\- ]{5,30}$/.test(phone)) return done('err', 'Enter a valid phone number, or leave it empty.');
  for (const [k, v] of [['sales_name', name], ['sales_email', email], ['sales_phone', phone]] as const) setSetting(k, v);
  audit(req, 'sales_contact_update', 'settings', null, { name, email, phone });
  done('ok', 'Contact details saved.');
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
