// Starts a fresh signed-in session for a person of a company (after login or sign-up).
import { run } from './db';
import T from './time';
import type { Request, Response } from 'express';
import type { Company, User } from './types/rows';
import type { Flash } from './types/express';
import { audit } from './audit';
import { sessionKey } from './auth';
import * as tenant from './tenant';

export default function startSession(req: Request, res: Response, company: Company, user: User, fail: (message: string) => void, flash?: Flash) {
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
