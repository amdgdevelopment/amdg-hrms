// The page opened by scanning an ID card. No sign-in: a finder or a medic sees who it is, the blood group and whom
// to call. The company's administrator and the card's owner, signed in, also see address, mobile and date of birth.
// Nothing else is ever read for this page. The company comes from the signed link, not from the session.
import { Router } from 'express';
const router = Router();
import fs from 'fs';
import path from 'path';
import type { Request, RequestHandler, Response } from 'express';
import { get, setting, allSettings, DEFAULT_SETTINGS } from '../db';
import * as saas from '../saas';
import * as tenant from '../tenant';
import { readCardToken } from '../cardLink';
import { pickPhone } from '../phone';
import { UPLOAD_DIR, MIME } from '../util';
import type { Company, StoredFile } from '../types/rows';

// Per address, kept in memory. A scan takes up to three requests (page, photo, logo).
const LIMIT = 200, WINDOW_MS = 10 * 60000;
const hits = new Map<string, { count: number; first: number }>();
const resetCardLimits = () => hits.clear(); // tests

const guard: RequestHandler = (req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
  const now = Date.now(), key = String(req.ip);
  let h = hits.get(key);
  if (!h || now - h.first > WINDOW_MS) {
    if (hits.size >= 10000) for (const [k, v] of hits) if (now - v.first > WINDOW_MS) hits.delete(k);
    hits.set(key, h = { count: 0, first: now });
  }
  if (++h.count > LIMIT) return res.status(429).set('Retry-After', String(Math.ceil((h.first + WINDOW_MS - now) / 1000))).type('text/plain').send('Too many requests. Please try again in a few minutes.');
  next();
};

type Person = {
  name: string; photo: string | null; blood_group: string | null; emergency_contact: string | null; address: string | null;
  mobile: string | null; dob: string | null; designation: string | null; status: string;
};
const person = (id: number) => get<Person>(
  `SELECT e.name, e.photo, e.blood_group, e.emergency_contact, e.address, e.mobile, e.dob, g.name designation, u.status
     FROM employees e JOIN users u ON u.employee_id=e.id LEFT JOIN designations g ON g.id=e.designation_id WHERE e.id=?`, id);

// Runs "fn" inside the company named by a valid link. A suspended company shows nothing.
function withCard(req: Request, res: Response, fn: (company: Company, employeeId: number, token: string) => void, refuse: (status: number) => void) {
  const token = String(req.params.token);
  const card = readCardToken(token);
  if (!card) return refuse(404);
  if (saas.state(card.company) === 'suspended') return refuse(403);
  tenant.runAs(card.company, () => fn(card.company, card.employeeId, token));
}

// The page stands alone: whoever is signed in, it gets no menu and nothing of their own company.
function page(res: Response, status: number, data: { card: object | null; message?: string; signInUrl?: string | null }, org = DEFAULT_SETTINGS) {
  Object.assign(res.locals, { user: null, org, csrf: '', flash: null });
  res.status(status).render('card-scan', { title: 'ID card', message: '', signInUrl: null, ...data });
}
const NOT_VALID = 'This card link is not valid.';

router.get('/id/:token', guard, (req, res) => {
  withCard(req, res, (company, employeeId, token) => {
    const p = person(employeeId);
    if (!p) return page(res, 404, { card: null, message: NOT_VALID });
    const user = req.user, sameCompany = !!user && req.company?.id === company.id && !user.must_change;
    const full = sameCompany && (user.role === 'admin' || user.employee_id === employeeId);
    page(res, 200, {
      card: {
        name: p.name, designation: p.designation || '', company: setting('org_name'), active: p.status === 'active',
        bloodGroup: p.blood_group || '', emergencyContact: p.emergency_contact || '', emergencyTel: pickPhone(p.emergency_contact || ''),
        photoUrl: p.photo ? `/id/${token}/photo` : null, logoUrl: setting('logo') ? `/id/${token}/logo` : '/static/img/logo-emblem.png',
        full: full ? { address: p.address || '', mobile: p.mobile || '', dob: p.dob || '' } : null,
      },
      signInUrl: user ? null : `/id/${token}/signin`,
    }, allSettings());
  }, (status) => page(res, status, { card: null, message: status === 403 ? 'Card details are not available at the moment.' : NOT_VALID }));
});

// Signs in and comes back to the card.
router.get('/id/:token/signin', guard, (req, res) => {
  withCard(req, res, (company, _id, token) => {
    req.session.returnTo = `/id/${token}`;
    res.redirect(`/login?company=${company.slug}`);
  }, (status) => res.sendStatus(status));
});

// The card's own photo and the company logo, and no other file.
function sendImage(res: Response, name: string | null | undefined) {
  if (!name) return void res.sendStatus(404);
  const row = get<StoredFile>('SELECT mime,data FROM stored_files WHERE name=?', name);
  if (row) return void res.type(row.mime || 'image/jpeg').send(Buffer.from(row.data));
  // Photos saved by older versions of the app live on disk (local installs only).
  const legacy = path.join(UPLOAD_DIR, path.basename(name)), type = MIME[path.extname(name).toLowerCase()];
  if (type?.startsWith('image/') && fs.existsSync(legacy)) return void res.sendFile(legacy, { cacheControl: false });
  res.sendStatus(404);
}
router.get('/id/:token/photo', guard, (req, res) => {
  withCard(req, res, (_c, employeeId) => sendImage(res, person(employeeId)?.photo), () => res.sendStatus(404));
});
router.get('/id/:token/logo', guard, (req, res) => {
  withCard(req, res, (_c, employeeId) => sendImage(res, person(employeeId) ? setting('logo') : null), () => res.sendStatus(404));
});

export { resetCardLimits };
export default router;
