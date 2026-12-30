import { Router } from 'express';
const router = Router();
import bcrypt from 'bcryptjs';
import { get, run } from '../db';
import * as A from '../auth';
import { audit } from '../audit';
import T from '../time';
import type { Request } from 'express';
import { flash } from '../util';
import * as saas from '../saas';
import * as tenant from '../tenant';
import startSession from '../startSession';
import type { User } from '../types/rows';
import type { Form } from '../types/express';

// The company code is remembered on this device so staff do not retype it.
const remembered = (req: Request) => (/(?:^|;\s*)hr\.company=([a-z0-9-]+)/.exec(req.headers.cookie || '') || [])[1] || '';
const codeFrom = (v: unknown) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  const code = codeFrom(req.query.company) || remembered(req);
  res.render('login', { title: 'Sign in', error: null, ident: '', code, found: saas.companyBySlug(code) });
});

router.post('/login', (req, res) => {
  const b = req.body as Form;
  const ident = String(b.identifier || '').trim();
  const pw = String(b.password || '');
  const code = codeFrom(b.company);
  const company = saas.companyBySlug(code);
  const fail = (msg: string) => res.status(401).render('login', { title: 'Sign in', error: msg, ident, code, found: company });
  return tenant.runAs(company, () => {
    const key = `${code}|${ident}`;
    if (A.tooManyAttempts(req, key)) return fail('Too many failed attempts. Please wait 15 minutes or ask Administration to reset your password.');
    const u = company && get<User>(
      `SELECT u.* FROM users u JOIN employees e ON e.id=u.employee_id
        WHERE lower(e.email)=lower(?) OR e.mobile=? OR upper(e.emp_code)=upper(?)`, ident, ident, ident);
    const ok = u && bcrypt.compareSync(pw, u.password_hash);
    if (!ok) { A.recordFailure(req, key); return fail('Incorrect login details.'); }
    if (u.status !== 'active') return fail('This account is not active. Please contact Administration.');
    A.clearFailures(req, key);
    try { A.purgeSessions(); } catch { /* ignore */ }
    return startSession(req, res, company!, u!, fail);
  });
});

router.post('/logout', (req, res) => {
  // A main administrator in support mode is signing out of the platform: the company's sign-in history is not theirs.
  if (req.platformAdmin) {
    const { id, email } = req.platformAdmin;
    tenant.platform(() => audit(req, 'platform_logout', 'platform_admin', id, { email }));
  } else if (req.user) audit(req, 'logout', 'user', req.user.id, {});
  req.session.destroy(() => res.redirect('/login'));
});

router.get('/account/password', A.requireLogin, (req, res) => {
  if (req.support) { flash(req, 'err', 'Not available while managing a company as main administrator.'); return res.redirect('/'); }
  res.render('password', { title: 'Change password', error: null });
});
router.post('/account/password', A.requireLogin, (req, res) => {
  if (req.support) return res.redirect('/');
  const { current, next: np, confirm } = req.body as Form;
  const u = get<User>('SELECT * FROM users WHERE id=?', req.user!.id);
  let error = null;
  if (!bcrypt.compareSync(String(current || ''), u!.password_hash)) error = 'Current password is incorrect.';
  else error = A.newPasswordError(np, confirm) || (np === current ? 'New password must be different from the current one.' : null);
  if (error) return res.render('password', { title: 'Change password', error });
  run('UPDATE users SET password_hash=?, must_change=0 WHERE id=?', bcrypt.hashSync(np!, 10), req.user!.id);
  A.dropSessions(req.user!.id, req.sessionID); // other devices must sign in again
  audit(req, 'password_change', 'user', req.user!.id, {});
  flash(req, 'ok', 'Password updated.');
  res.redirect('/');
});

export default router;
