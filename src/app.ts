import 'dotenv/config';
import path from 'path';
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import T from './time';
import type { ErrorRequestHandler } from 'express';
import { ROOT } from './paths';
import type { Punch } from './types/rows';
import { allSettings, DEFAULT_SETTINGS, PLATFORM_NAME, get, drv } from './db';
import * as tenant from './tenant';
import * as saas from './saas';
import secret from './secret';
import * as auth from './auth';
import * as notify from './notify';
import * as modules from './modules';
import platformRoutes from './routes/platform';
import registerRoutes from './routes/register';
import recoveryRoutes, { platformRecovery } from './routes/recovery';
import * as verification from './verification';
import authRoutes from './routes/auth';
import billingRoutes from './routes/billing';
import dashboardRoutes from './routes/dashboard';
import staffRoutes from './routes/staff';
import attendanceRoutes from './routes/attendance';
import leaveRoutes from './routes/leave';
import calendarRoutes from './routes/calendar';
import announcementsRoutes from './routes/announcements';
import notificationsRoutes from './routes/notifications';
import reportsRoutes from './routes/reports';
import settingsRoutes from './routes/settings';
import idcardRoutes from './routes/idcard';
import cardScanRoutes from './routes/cardScan';
import filesRoutes from './routes/files';
import cronRoutes from './routes/cron';

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));
// Behind Vercel (or any HTTPS proxy) the client address and protocol come from the proxy headers.
const BEHIND_PROXY = !!(process.env.VERCEL || process.env.TRUST_PROXY);
app.set('trust proxy', BEHIND_PROXY ? 1 : false);
app.disable('x-powered-by');

// On the office LAN the portal is plain HTTP, so HSTS / upgrade-insecure-requests are off (Vercel adds its own HSTS).
app.use(helmet({
  hsts: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }, // map tiles (OpenStreetMap) require a referrer; only the site's origin is sent
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'script-src': ["'self'"],
      'script-src-attr': ["'none'"],
      'img-src': ["'self'", 'data:', 'https://tile.openstreetmap.org', 'https://*.tile.openstreetmap.org'], // map tiles
      'connect-src': ["'self'", 'https://nominatim.openstreetmap.org'], // address search on the office map
      'upgrade-insecure-requests': null,
    },
  },
}));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
app.use('/static', express.static(path.join(ROOT, 'public'), { maxAge: 0, etag: true }));

app.get('/favicon.ico', (req, res) => res.sendFile(path.join(ROOT, 'public', 'img', 'favicon.ico'), { maxAge: '1d' }));
app.use(cronRoutes); // before sessions: a scheduler has none
app.use(session({
  name: 'hr.sid',
  secret: secret(),
  resave: false,
  saveUninitialized: false,
  store: new auth.DbStore(),
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 12 * 3600 * 1000, secure: BEHIND_PROXY && process.env.COOKIE_SECURE !== '0' },
}));
// Everything after this point reads and writes the database of the company in the session.
app.use((req, res, next) => {
  req.company = req.session.companyId ? saas.companyById(req.session.companyId) : null;
  tenant.runAs(req.company, () => next());
});
app.use(auth.loadUser);

app.use((req, res, next) => {
  res.locals.org = req.company ? allSettings() : DEFAULT_SETTINGS;
  res.locals.company = req.company;
  res.locals.signupOpen = process.env.ALLOW_SIGNUP !== '0';
  res.locals.platformName = PLATFORM_NAME;
  res.locals.T = T;
  res.locals.path = req.path;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.unread = req.user ? notify.unreadCount(req.user.id) : 0;
  if (req.company) {
    const state = saas.state(req.company), ends = saas.endsOn(req.company);
    // "soon": a paid subscription ending within 3 days (a trial always shows its banner).
    // "overLimit": { used, max } on a free plan with too many active accounts, else null.
    res.locals.subscription = { state, ends, soon: state === 'active' && !!ends && ends <= T.addDays(T.today(), 3), overLimit: saas.overLimit(req.company) };
  } else res.locals.subscription = null;
  // The main administrator in support mode has every module.
  res.locals.modules = req.support ? modules.everything() : saas.modulesFor(req.company);
  res.locals.title = '';
  // Address a self-registered company still has to verify (see verification.ts), else null. Support mode is exempt.
  res.locals.unverified = req.company && req.user && !req.support ? verification.unverified(req.company.id)?.email || null : null;
  res.locals.punchText = (ps?: Punch[]) => (ps || []).map((p) => `${p.in_time ? T.fmtTime(p.in_time) : '?'}–${p.out_time ? T.fmtTime(p.out_time) : 'in office'}`).join(', ');
  // Colour class for a status label
  res.locals.badge = (s: unknown) => (({
    approved: 'b-ok', active: 'b-ok', present: 'b-ok', pending: 'b-warn', ad_approved: 'b-info', clarification: 'b-warn',
    rejected: 'b-err', cancelled: 'b-err', inactive: 'b-err', suspended: 'b-err',
  } as Record<string, string>)[String(s).toLowerCase()] || '');
  res.locals.statusText = (s: string) => (({ ad_approved: 'Reviewed – awaiting Director', clarification: 'Clarification requested' } as Record<string, string>)[s] || String(s).charAt(0).toUpperCase() + String(s).slice(1));
  next();
});

// What the QR on a printed ID card opens. Public, and GET only. Ahead of the CSRF token, so a visitor who is not
// signed in gets no session, and of the plan checks, so a printed card keeps working.
app.use(cardScanRoutes);
app.use(auth.csrf);

// Health check: confirms the app can reach its database. No login, no data.
app.get('/healthz', (req, res) => {
  try { tenant.platform(() => get('SELECT 1 AS ok')); res.set('Cache-Control', 'no-store').json({ ok: true, database: drv.dialect === 'pg' ? 'postgres' : 'sqlite' }); }
  catch { res.status(503).json({ ok: false }); }
});

app.use('/platform', platformRecovery); // before the main administrator's sign-in gate
app.use('/platform', platformRoutes);
// An address the platform routers did not take goes on in the session's own scope, not in theirs.
app.use('/platform', (req, res, next) => tenant.runAs(req.company, () => next()));
app.use(registerRoutes);
app.use(authRoutes);
app.use(recoveryRoutes);
// Public homepage. Signed-in users fall through to their dashboard.
app.get('/', (req, res, next) => (req.user ? next() : res.render('home', {
  title: 'Home', days: saas.TRIAL_DAYS, freeStaff: saas.freePlan()?.max_staff ?? null, plans: saas.planCards(true), salesEmail: saas.contacts().email, sales: saas.contacts(),
})));
app.use(auth.requireLogin);

// Suspended companies can sign in and see why, but not use the portal. A free company with too many active accounts
// leaves its administrator only what is needed to get below the limit or to pay. The main administrator always can.
const BILLING = ['/billing', '/billing/request', '/billing/request/cancel'];
const freesPlaces = (req: express.Request) => BILLING.includes(req.path)
  || (req.method === 'GET' && /^\/(staff(\/\d+)?\/?|files\/[^/]+)$/.test(req.path))
  || (req.method === 'POST' && /^\/staff\/\d+\/status\/?$/.test(req.path));
app.use((req, res, next) => {
  if (req.support) return next();
  const usable = saas.usable(req.company!), over = res.locals.subscription.overLimit as ReturnType<typeof saas.overLimit>;
  if (usable ? !over || (req.user!.role === 'admin' && freesPlaces(req)) : BILLING.includes(req.path)) return next();
  const why = over ? `This company is on the free plan, which allows ${over.max} active staff, and has ${over.used}.`
    : saas.state(req.company!) === 'suspended' ? 'This company account is suspended.' : 'The trial or subscription for this company has ended.';
  res.status(402).render('blocked', { title: over ? 'Too many active staff' : 'Subscription needed', why, overLimit: over });
});
// Modules the plan does not include are refused here, by address. Their data is kept.
app.use((req, res, next) => {
  const missing = modules.needs(req.path).find((key) => !res.locals.modules[key]);
  if (!missing) return next();
  res.status(403).render('not-in-plan', { title: 'Not in your plan', feature: modules.label(missing) });
});
app.use(billingRoutes);
app.use(dashboardRoutes);
app.use(staffRoutes);
app.use(attendanceRoutes);
app.use(leaveRoutes);
app.use(calendarRoutes);
app.use(announcementsRoutes);
app.use(notificationsRoutes);
app.use(reportsRoutes);
app.use(settingsRoutes);
app.use(idcardRoutes);
app.use(filesRoutes);

app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'That page does not exist.' }));
const onError: ErrorRequestHandler = (err, req, res, _next) => {
  console.error(err);
  if (res.headersSent) return;
  res.status(500).render('error', { title: 'Something went wrong', message: 'An unexpected error occurred. Please try again.' });
};
app.use(onError);


export default app;
