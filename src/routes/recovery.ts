// Self-service password reset and email verification. These pages work without signing in.
import express, { Router } from 'express';
const router = Router();
const platformRecovery = express.Router(); // mounted at /platform, before the main administrator's sign-in gate
import bcrypt from 'bcryptjs';
import { get, run } from '../db';
import * as A from '../auth';
import { audit } from '../audit';
import { flash } from '../util';
import * as saas from '../saas';
import * as tenant from '../tenant';
import * as mailer from '../mailer';
import * as tokens from '../tokens';
import * as verification from '../verification';
import * as platformAdmins from '../platformAdmins';
import * as loginCode from '../loginCode';
import type { Request, Response, RequestHandler } from 'express';
import type { PlatformAdmin } from '../types/rows';
import type { Form } from '../types/express';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const text = (v: unknown) => String(v ?? '').trim();
const codeFrom = (v: unknown) => text(v).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);

// Reset requests per address in the last hour, so one visitor cannot make the portal send piles of mail.
const asked = new Map<string, number[]>();
const IP_LIMIT = 10;
function overLimit(key: string) {
  const hits = (asked.get(key) || []).filter((t) => Date.now() - t < 3600000);
  const over = hits.length >= IP_LIMIT;
  asked.set(key, over ? hits : [...hits, Date.now()]);
  return over;
}
const resetLimits = () => asked.clear(); // tests

// Pages whose address carries a secret: not cached, and the address is not passed on to other sites.
const secretPage: RequestHandler = (req, res, next) => { res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); next(); };
const guest: RequestHandler = (req, res, next) => { res.locals.platformAdmin = null; res.locals.user = null; next(); };
const tokenOf = (req: Request) => (typeof req.query.token === 'string' ? req.query.token : '');

// ---------------------------------------------------------------- company accounts
type Account = { id: number; status: string; password_hash: string; email: string | null; mobile: string | null; emp_code: string; name: string };
const ACCOUNT = 'SELECT u.id,u.status,u.password_hash,e.email,e.mobile,e.emp_code,e.name FROM users u JOIN employees e ON e.id=u.employee_id';
const userSubject = (companyId: number, accountId: number): tokens.Subject => ({ purpose: 'reset', scope: 'user', companyId, accountId });

const forgotPage = (res: Response, extra: { sent?: boolean; code?: string }) =>
  res.render('forgot', { title: 'Forgot password', enabled: mailer.linksEnabled(), sent: false, code: '', ...extra });

router.get('/forgot', (req, res) => forgotPage(res, { code: codeFrom(req.query.company) }));

router.post('/forgot', (req, res) => {
  if (!mailer.linksEnabled()) return forgotPage(res, {});
  const b = req.body as Form;
  const code = codeFrom(b.company), ident = text(b.identifier);
  const skip = overLimit(`user|${req.ip}`);
  // The same reply whatever happens, sent before looking anything up, so it says nothing about who has an account.
  forgotPage(res, { sent: true, code });
  if (!skip && code && ident) mailer.later(() => mailReset(code, ident));
});

function mailReset(code: string, ident: string) {
  const company = saas.companyBySlug(code);
  if (!company) return;
  return tenant.runAs(company, () => {
    const u = get<Account>(`${ACCOUNT} WHERE lower(e.email)=lower(?) OR e.mobile=? OR upper(e.emp_code)=upper(?)`, ident, ident, ident);
    if (!u || u.status !== 'active' || !u.email) return;
    const token = tokens.issue(userSubject(company.id, u.id), u.email, u.password_hash);
    if (!token) return;
    return mailer.sendNow({ to: u.email, subject: 'Reset your password', text: `Hello ${u.name},\n\nUse this link within 30 minutes to choose a new password for ${company.name} (company code "${company.slug}"):\n${mailer.appUrl()}/reset?token=${token}\n\nIf you did not ask for it, ignore this email. Your password stays as it is.\n` }) || undefined;
  });
}

// The account a reset link is for, if the link still works. The company comes from the link's own record.
function userLink(raw: string) {
  const t = raw ? tokens.find(raw, 'reset', 'user') : null;
  const company = t && saas.companyById(t.company_id);
  if (!t || !company) return null;
  const user = tenant.runAs(company, () => get<Account>(`${ACCOUNT} WHERE u.id=?`, t.account_id));
  return user && user.status === 'active' && tokens.matches(t, user.email, user.password_hash) ? { t, company, user } : null;
}

const resetPage = (res: Response, view: string, token: string, error: string | null, status = 200) =>
  res.status(status).render(view, { title: 'Choose a new password', valid: true, token, error });
const deadLink = (res: Response, view: string) =>
  res.status(400).render(view, { title: 'Choose a new password', valid: false, token: '', error: null });
const passwordProblem = (b: Form, oldHash: string) => A.newPasswordError(b.next, b.confirm)
  || (bcrypt.compareSync(String(b.next), oldHash) ? 'New password must be different from the current one.' : null);

router.get('/reset', secretPage, (req, res) => (userLink(tokenOf(req)) ? resetPage(res, 'reset', tokenOf(req), null) : deadLink(res, 'reset')));

router.post('/reset', secretPage, (req, res) => {
  const link = userLink(tokenOf(req));
  if (!link) return deadLink(res, 'reset');
  const b = req.body as Form;
  const error = passwordProblem(b, link.user.password_hash); // checked first, so a weak password does not use the link up
  if (error) return resetPage(res, 'reset', tokenOf(req), error, 422);
  if (!tokens.consume(link.t)) return deadLink(res, 'reset');
  const { company, user, t } = link;
  tenant.runAs(company, () => {
    run('UPDATE users SET password_hash=?, must_change=0 WHERE id=?', bcrypt.hashSync(b.next!, 10), user.id);
    A.dropSessions(user.id);
  });
  verification.markVerified(company.id, t.email); // the link proved the address
  signedOut(req, res, (fn) => tenant.runAs(company, fn), () => {
    for (const id of [user.email, user.mobile, user.emp_code]) if (id) A.clearFailures(req, `${company.slug}|${id}`);
    audit(req, 'password_reset_self', 'user', user.id, {});
  }, `/login?company=${company.slug}`);
});

// A fresh session, then the follow-up in the right database, then the sign-in page.
function signedOut(req: Request, res: Response, inScope: (fn: () => void) => void, then: () => void, to: string) {
  req.session.regenerate((err) => inScope(() => {
    req.platformAdmin = null; // the old session is gone, so the log must not name whoever was signed in with it
    then();
    if (!err) flash(req, 'ok', 'Password changed. Sign in with your new password.');
    res.redirect(to);
  }));
}

// ---------------------------------------------------------------- email verification
// The link waiting behind a secret, if it still works.
function verifyLink(raw: string) {
  const t = raw ? tokens.find(raw, 'verify', 'user') : null;
  const row = t && verification.unverified(t.company_id);
  const company = t && saas.companyById(t.company_id);
  return t && company && row && row.email.toLowerCase() === t.email.toLowerCase() ? { t, company } : null;
}

// The signed-in company administrator who may resend or change the address, else null.
const manager = (req: Request) => (req.user && req.user.role === 'admin' && !req.support ? verification.unverified(req.company!.id) : null);

function verifyPage(req: Request, res: Response, extra: { token?: string; valid?: boolean; done?: boolean; dead?: boolean; canManage?: boolean; error?: string | null }, status = 200) {
  const pending = manager(req);
  res.status(status).render('verify-email', {
    title: 'Verify your email', token: '', valid: false, done: false, dead: false, error: null,
    canManage: !!pending, email: pending ? pending.email : null, ...extra,
  });
}

router.get('/verify-email', secretPage, (req, res) => {
  const token = tokenOf(req);
  if (!token) return manager(req) ? verifyPage(req, res, {}) : res.redirect('/');
  const link = verifyLink(token);
  if (!link) return verifyPage(req, res, { dead: true }, 400);
  // Opening the link changes nothing: mail scanners open links too. Another company's link: no forms for your own.
  const other = !!req.company && req.company.id !== link.company.id;
  verifyPage(req, res, { token, valid: true, ...(other && { canManage: false }) });
});

router.post('/verify-email', secretPage, (req, res) => {
  const link = verifyLink(tokenOf(req));
  if (!link || !tokens.consume(link.t) || !verification.markVerified(link.company.id, link.t.email)) return verifyPage(req, res, { dead: true }, 400);
  const sameCompany = req.session.companyId === link.company.id;
  tenant.runAs(link.company, () => audit(sameCompany ? req : null, 'email_verified', 'company', link.company.id, { email: link.t.email }));
  if (sameCompany) res.locals.unverified = null;
  verifyPage(req, res, { done: true });
});

const admin = [A.requireLogin, A.requireRole('admin')];
const LINKS_OFF = 'Email is not set up on this portal. Please contact us to verify your address.';
const WAIT = 'A link was sent recently. Please wait a while before asking for another (at most 3 an hour).';
const welcome = (req: Request) => `Hello ${req.user!.name},\n\nPlease confirm this email address for ${req.company!.name}.\n`;

router.post('/verify-email/resend', ...admin, (req, res) => {
  const pending = manager(req);
  if (!pending) return res.redirect('/');
  if (!mailer.linksEnabled()) flash(req, 'err', LINKS_OFF);
  else if (!verification.sendLink(req.company!.id, pending.email, 'Verify your email address', welcome(req))) flash(req, 'err', WAIT);
  else {
    audit(req, 'verification_resend', 'company', req.company!.id, { email: pending.email });
    flash(req, 'ok', `A new link was sent to ${pending.email}.`);
  }
  res.redirect('/verify-email');
});

router.post('/verify-email/change', ...admin, (req, res) => {
  const pending = manager(req);
  if (!pending) return res.redirect('/');
  const b = req.body as Form;
  const email = text(b.email), me = req.user!, company = req.company!;
  const fail = (error: string, status = 422) => verifyPage(req, res, { error }, status);
  const throttle = `verify-change:${me.id}`;
  if (A.tooManyAttempts(req, throttle)) return fail('Too many failed attempts. Please wait 15 minutes.', 429);
  const hash = get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=?', me.id)!.password_hash;
  if (!bcrypt.compareSync(String(b.password || ''), hash)) { A.recordFailure(req, throttle); return fail('Your password is incorrect.'); }
  A.clearFailures(req, throttle);
  if (!EMAIL_RE.test(email) || email.length > 200) return fail('A valid email address is required.');
  if (email.toLowerCase() === pending.email.toLowerCase()) return fail('That is already the address. Use "Send again" instead.');
  if (get('SELECT 1 FROM employees WHERE lower(email)=lower(?) AND id<>?', email, me.employee_id)) return fail('That email is already used by another employee.');
  const links = mailer.linksEnabled();
  if (links && verification.limited(company.id)) return fail(WAIT, 429); // nothing changes unless a link can go out
  run('UPDATE employees SET email=? WHERE id=?', email, me.employee_id);
  tenant.platform(() => run('UPDATE companies SET contact_email=? WHERE id=?', email, company.id));
  verification.changeEmail(company.id, email);
  if (links) verification.sendLink(company.id, email, 'Verify your email address', welcome(req));
  audit(req, 'contact_email_change', 'company', company.id, { from: pending.email, to: email });
  flash(req, links ? 'ok' : 'err', links ? `Email changed. Sign in with ${email} from now on. A verification link was sent there.` : `Email changed. ${LINKS_OFF}`);
  res.redirect('/verify-email');
});

// ---------------------------------------------------------------- main administrator
const platformSubject = (accountId: number): tokens.Subject => ({ purpose: 'reset', scope: 'platform', companyId: 0, accountId });
const platformForgot = (res: Response, sent: boolean) =>
  res.render('platform/forgot', { title: 'Forgot password', enabled: mailer.linksEnabled(), sent });
const asPlatform: RequestHandler = (req, res, next) => tenant.platform(next);

platformRecovery.get('/forgot', asPlatform, guest, (req, res) => platformForgot(res, false));
platformRecovery.post('/forgot', asPlatform, guest, (req, res) => {
  if (!mailer.linksEnabled()) return platformForgot(res, false);
  const email = text((req.body as Form).email);
  const skip = overLimit(`platform|${req.ip}`);
  platformForgot(res, true);
  if (!skip && email) mailer.later(() => tenant.platform(() => {
    const a = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE lower(email)=lower(?)', email);
    if (!a || platformAdmins.isDisabled(a.id)) return;
    const token = tokens.issue(platformSubject(a.id), a.email, a.password_hash);
    if (!token) return;
    return mailer.sendNow({ to: a.email, subject: 'Reset your main administrator password', text: `Hello ${a.name},\n\nUse this link within 30 minutes to choose a new password:\n${mailer.appUrl()}/platform/reset?token=${token}\n\nIf you did not ask for it, ignore this email.\n` }) || undefined;
  }));
});

function platformLink(raw: string) {
  const t = raw ? tokens.find(raw, 'reset', 'platform') : null;
  const a = t && platformAdmins.activeById(t.account_id);
  return t && a && tokens.matches(t, a.email, a.password_hash) ? { t, a } : null;
}

platformRecovery.get('/reset', asPlatform, guest, secretPage, (req, res) => (platformLink(tokenOf(req)) ? resetPage(res, 'platform/reset', tokenOf(req), null) : deadLink(res, 'platform/reset')));
platformRecovery.post('/reset', asPlatform, guest, secretPage, (req, res) => {
  const link = platformLink(tokenOf(req));
  if (!link) return deadLink(res, 'platform/reset');
  const b = req.body as Form;
  const error = passwordProblem(b, link.a.password_hash);
  if (error) return resetPage(res, 'platform/reset', tokenOf(req), error, 422);
  if (!tokens.consume(link.t)) return deadLink(res, 'platform/reset');
  run('UPDATE platform_admins SET password_hash=?,must_change=0 WHERE id=?', bcrypt.hashSync(b.next!, 10), link.a.id);
  A.dropPlatformSessions(link.a.id, '');
  signedOut(req, res, tenant.platform, () => {
    A.clearFailures(req, link.a.email);
    audit(req, 'platform_password_reset', 'platform_admin', link.a.id, { email: link.a.email });
  }, '/platform/login');
});

// A new email address for a main administrator. Opening the link changes nothing: it has to be confirmed.
function emailLink(raw: string) {
  const t = raw ? tokens.find(raw, 'verify', 'platform') : null;
  const a = t && platformAdmins.activeById(t.account_id);
  return t && a && tokens.matches(t, t.email, a.password_hash) ? { t, a } : null;
}
const emailPage = (res: Response, extra: { valid?: boolean; done?: boolean; token?: string; email?: string }, status = 200) =>
  res.status(status).render('platform/confirm-email', { title: 'Confirm your new email address', valid: false, done: false, token: '', email: '', ...extra });

platformRecovery.get('/confirm-email', asPlatform, guest, secretPage, (req, res) => {
  const link = emailLink(tokenOf(req));
  if (!link) return emailPage(res, {}, 400);
  emailPage(res, { valid: true, token: tokenOf(req), email: link.t.email });
});
platformRecovery.post('/confirm-email', asPlatform, guest, secretPage, (req, res) => {
  const link = emailLink(tokenOf(req));
  if (!link || get('SELECT 1 FROM platform_admins WHERE lower(email)=lower(?) AND id<>?', link.t.email, link.a.id) || !tokens.consume(link.t)) return emailPage(res, {}, 400);
  const { a, t } = link;
  run('UPDATE platform_admins SET email=? WHERE id=?', t.email, a.id);
  A.dropPlatformSessions(a.id, req.session.platformId === a.id ? req.sessionID : '');
  loginCode.cancel(a.id); // sent to the old address
  mailer.send({ to: a.email, subject: 'Your main administrator email address was changed', text: `Hello ${a.name},\n\nThe sign-in address of your main administrator account is now ${t.email}. This address no longer signs in.\n\nIf this was not you, contact whoever runs the server at once.\n` });
  audit(req, 'platform_email_change', 'platform_admin', a.id, { from: a.email, to: t.email });
  emailPage(res, { done: true, email: t.email });
});

export { platformRecovery, resetLimits };
export default router;
