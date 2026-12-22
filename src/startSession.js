// Starts a fresh signed-in session for a person of a company (after login or sign-up).
const { run } = require('./db');
const T = require('./time');
const { audit } = require('./audit');
const { sessionKey } = require('./auth');
const tenant = require('./tenant');

module.exports = function startSession(req, res, company, user, fail, flash) {
  const returnTo = req.session.returnTo;
  req.session.regenerate((err) => tenant.runAs(company, () => {
    if (err) return fail('Could not start a session. Please try again.');
    req.session.companyId = company.id;
    req.session.userId = user.id;
    req.session.sk = sessionKey(user.id);
    if (flash) req.session.flash = flash;
    run('UPDATE users SET last_login=? WHERE id=?', T.stamp(), user.id);
    audit(req, 'login', 'user', user.id, {});
    res.cookie('hr.company', company.slug, { maxAge: 365 * 86400000, sameSite: 'lax', httpOnly: true });
    const safe = returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.startsWith('/platform');
    res.redirect(user.must_change ? '/account/password' : safe ? returnTo : '/');
  }));
};
