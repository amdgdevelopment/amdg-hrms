import crypto from 'crypto';
import session from 'express-session';
import { get, run, hasPerm } from './db';
import * as tenant from './tenant';
import * as platformAdmins from './platformAdmins';
import type { RequestHandler, Request } from 'express';
import type { Role, StoredSession } from './types/rows';
import type { SessionUser } from './types/express';

type Done = (err?: unknown) => void;

// ---- database-backed session store (in the platform database, shared by all companies)
class DbStore extends session.Store {
  // Callbacks run outside tenant.platform() so the rest of the request keeps its own company context.
  get(sid: string, cb: (err: unknown, sess?: session.SessionData | null) => void) {
    let out: session.SessionData | null;
    try {
      const r = tenant.platform(() => get<StoredSession>('SELECT sess,expires FROM sessions WHERE sid=?', sid));
      out = !r || r.expires < Date.now() ? null : JSON.parse(r.sess) as session.SessionData;
    } catch (e) { return cb(e); }
    cb(null, out);
  }
  set(sid: string, sess: session.SessionData, cb?: Done) {
    try {
      const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 86400000;
      tenant.platform(() => run('INSERT INTO sessions(sid,sess,expires) VALUES(?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess,expires=excluded.expires', sid, JSON.stringify(sess), exp));
    } catch (e) { return cb && cb(e); }
    cb && cb(null);
  }
  destroy(sid: string, cb?: Done) {
    try { tenant.platform(() => run('DELETE FROM sessions WHERE sid=?', sid)); } catch (e) { return cb && cb(e); }
    cb && cb(null);
  }
  touch(sid: string, sess: session.SessionData, cb?: Done) { this.set(sid, sess, cb); }
}
const purgeSessions = () => tenant.platform(() => run('DELETE FROM sessions WHERE expires < ?', Date.now()));
if (!process.env.VERCEL) setInterval(() => { try { purgeSessions(); } catch { /* ignore */ } }, 3600000).unref();

// Signs one person of the current company out everywhere (except the session "keepSid", if given). "sk" identifies company + user inside the session.
const sessionKey = (userId: number) => `${tenant.current()!.id}:${userId}`;
function dropSessions(userId: number, keepSid?: string) {
  const like = `%"sk":"${sessionKey(userId)}"%`;
  tenant.platform(() => run('DELETE FROM sessions WHERE sess LIKE ? AND sid<>?', like, keepSid || ''));
}

// Signs a main administrator out everywhere except the session "keepSid". The id is followed by "," or "}" in the JSON.
function dropPlatformSessions(adminId: number, keepSid: string) {
  const like = (end: string) => `%"platformId":${Number(adminId)}${end}%`;
  tenant.platform(() => run('DELETE FROM sessions WHERE (sess LIKE ? OR sess LIKE ?) AND sid<>?', like(','), like('}'), keepSid));
}

const ROLE_LABEL: Record<Role, string> = { admin: 'Administration', director: 'Director', asst_director: 'Assistant Director', staff: 'Staff' };

// Loads the logged-in user into req.user / res.locals.
const loadUser: RequestHandler = (req, res, next) => {
  req.user = null;
  req.support = false;
  const pid = req.session && req.session.platformId;
  req.platformAdmin = pid ? platformAdmins.activeById(pid) : null;
  // A disabled main administrator loses the whole session, support mode included.
  if (pid && !req.platformAdmin) { delete req.session.platformId; delete req.session.companyId; req.session.userId = null; }
  const uid = req.session && req.session.userId;
  if (uid && tenant.current()) {
    const u = get<SessionUser>(
      `SELECT u.id,u.role,u.status,u.must_change,e.id employee_id,e.emp_code,e.name,e.photo,e.email,e.mobile,
              e.department_id,d.name department,g.name designation
         FROM users u JOIN employees e ON e.id=u.employee_id
         LEFT JOIN departments d ON d.id=e.department_id
         LEFT JOIN designations g ON g.id=e.designation_id
        WHERE u.id=?`, uid);
    if (u && u.status === 'active') req.user = u;
    else req.session.userId = null; // inactive / suspended users are logged out immediately
  }
  // Main administrator working inside a company ("support mode"): acts with that company's administrator access.
  if (req.user && req.platformAdmin) {
    req.support = true;
    req.user.must_change = 0;
  }
  res.locals.support = req.support;
  res.locals.user = req.user;
  res.locals.roleLabel = ROLE_LABEL;
  next();
};

// CSRF: token kept in session, checked on every state-changing request.
const csrf: RequestHandler = (req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.csrf = req.session.csrf;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const t = (req.body && req.body._csrf) || req.get('x-csrf-token') || req.query._csrf;
    if (t !== req.session.csrf) return res.status(403).render('error', { title: 'Session expired', message: 'Your form expired. Please go back, refresh the page and try again.' });
  }
  next();
};

const requireLogin: RequestHandler = (req, res, next) => {
  if (!req.user) {
    if (req.session) req.session.returnTo = req.originalUrl;
    const scan = /^\/a\/([a-z0-9-]+)\./.exec(req.path); // attendance QR: the link carries the company code
    return res.redirect(scan ? `/login?company=${scan[1]}` : '/login');
  }
  if (req.user.must_change && !req.path.startsWith('/account/password') && req.path !== '/logout') {
    return res.redirect('/account/password');
  }
  next();
};

const requireRole = (...roles: Role[]): RequestHandler => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).render('error', { title: 'Not allowed', message: 'You do not have permission to open this page.' });
  }
  next();
};

const requirePerm = (perm: string): RequestHandler => (req, res, next) => {
  if (!req.user || !hasPerm(req.user.role, perm)) {
    return res.status(403).render('error', { title: 'Not allowed', message: 'You do not have permission to do this.' });
  }
  next();
};

// Rules for a password a person chooses. Returns what is wrong with it, or null.
function newPasswordError(np: unknown, confirm: unknown) {
  const p = String(np || '');
  if (p.length < 8) return 'New password must be at least 8 characters.';
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'New password must contain letters and numbers.';
  if (np !== confirm) return 'The two new passwords do not match.';
  return null;
}

// Simple in-memory login throttle (per IP+identifier)
const attempts = new Map<string, { count: number; first: number }>();
// Not a database call: attempts outside any company (unknown code, main administrator) share the "platform" label.
function throttleKey(req: Request, id: unknown) {
  const company = tenant.current();
  return `${company ? `t_${company.id}` : 'platform'}|${req.ip}|${String(id || '').toLowerCase()}`;
}
function tooManyAttempts(req: Request, id: unknown) {
  const a = attempts.get(throttleKey(req, id));
  return !!(a && a.count >= 8 && Date.now() - a.first < 15 * 60000);
}
function recordFailure(req: Request, id: unknown) {
  const k = throttleKey(req, id);
  const a = attempts.get(k);
  if (!a || Date.now() - a.first > 15 * 60000) attempts.set(k, { count: 1, first: Date.now() });
  else a.count++;
}
function clearFailures(req: Request, id: unknown) { attempts.delete(throttleKey(req, id)); }

export { DbStore, purgeSessions, sessionKey, dropSessions, dropPlatformSessions, loadUser, csrf, requireLogin, requireRole, requirePerm, newPasswordError, tooManyAttempts, recordFailure, clearFailures, ROLE_LABEL };
