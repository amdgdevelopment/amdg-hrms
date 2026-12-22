const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { get, run } = require('../db');
const A = require('../auth');
const { audit } = require('../audit');
const T = require('../time');
const { flash } = require('../util');
const saas = require('../saas');
const tenant = require('../tenant');
const startSession = require('../startSession');

// The company code is remembered on this device so staff do not retype it.
const remembered = (req) => (/(?:^|;\s*)hr\.company=([a-z0-9-]+)/.exec(req.headers.cookie || '') || [])[1] || '';
const codeFrom = (v) => String(v || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30);

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  const code = codeFrom(req.query.company) || remembered(req);
  res.render('login', { title: 'Sign in', error: null, ident: '', code, found: saas.companyBySlug(code) });
});

router.post('/login', (req, res) => {
  const ident = String(req.body.identifier || '').trim();
  const pw = String(req.body.password || '');
  const code = codeFrom(req.body.company);
  const company = saas.companyBySlug(code);
  const fail = (msg) => res.status(401).render('login', { title: 'Sign in', error: msg, ident, code, found: company });
  return tenant.runAs(company, () => {
    const key = `${code}|${ident}`;
    if (A.tooManyAttempts(req, key)) return fail('Too many failed attempts. Please wait 15 minutes or ask Administration to reset your password.');
    const u = company && get(
      `SELECT u.* FROM users u JOIN employees e ON e.id=u.employee_id
        WHERE lower(e.email)=lower(?) OR e.mobile=? OR upper(e.emp_code)=upper(?)`, ident, ident, ident);
    const ok = u && bcrypt.compareSync(pw, u.password_hash);
    if (!ok) { A.recordFailure(req, key); return fail('Incorrect login details.'); }
    if (u.status !== 'active') return fail('This account is not active. Please contact Administration.');
    A.clearFailures(req, key);
    try { A.purgeSessions(); } catch { /* ignore */ }
    return startSession(req, res, company, u, fail);
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

router.get('/forgot', (req, res) => res.render('forgot', { title: 'Forgot password' }));

router.get('/account/password', A.requireLogin, (req, res) => {
  if (req.support) { flash(req, 'err', 'Not available while managing a company as main administrator.'); return res.redirect('/'); }
  res.render('password', { title: 'Change password', error: null });
});
router.post('/account/password', A.requireLogin, (req, res) => {
  if (req.support) return res.redirect('/');
  const { current, next: np, confirm } = req.body;
  const u = get('SELECT * FROM users WHERE id=?', req.user.id);
  let error = null;
  if (!bcrypt.compareSync(String(current || ''), u.password_hash)) error = 'Current password is incorrect.';
  else if (String(np || '').length < 8) error = 'New password must be at least 8 characters.';
  else if (!/[A-Za-z]/.test(np) || !/\d/.test(np)) error = 'New password must contain letters and numbers.';
  else if (np !== confirm) error = 'The two new passwords do not match.';
  else if (np === current) error = 'New password must be different from the current one.';
  if (error) return res.render('password', { title: 'Change password', error });
  run('UPDATE users SET password_hash=?, must_change=0 WHERE id=?', bcrypt.hashSync(np, 10), req.user.id);
  A.dropSessions(req.user.id, req.sessionID); // other devices must sign in again
  audit(req, 'password_change', 'user', req.user.id, {});
  flash(req, 'ok', 'Password updated.');
  res.redirect('/');
});

module.exports = router;
