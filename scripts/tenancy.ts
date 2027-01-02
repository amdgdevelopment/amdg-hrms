// Multi-company tests: sign-up, isolation between companies, main administrator, subscriptions, photos, email.
import { testDb } from './env/tenancy';
import net from 'net';
import nodemailer from 'nodemailer';
import type { AddressInfo, Socket } from 'net';
import * as qr from '../src/qr';

import * as dbm from '../src/db';
import * as tenant from '../src/tenant';
import * as saas from '../src/saas';
import * as mailer from '../src/mailer';
import * as emailTemplate from '../src/emailTemplate';
import * as reminders from '../src/reminders';
import T from '../src/time';
import app from '../src/app';
import bcrypt from 'bcryptjs';
import { resetLimits } from '../src/routes/recovery';
import sharp from 'sharp';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile, execFileSync, spawn } from 'child_process';
import ExcelJS from 'exceljs';
import * as pgsync from '../src/driver/pgsync';
import * as dbCopy from '../src/dbCopy';
import { setConnector } from '../src/driver/target';
import type { TargetDb } from '../src/driver/target';

type Mail = { to: string; subject: string; text: string };
// The columns these checks read back.
interface Cols {
  id: number; c: number; status: string; attempts: number; body: string; emp_code: string; photo: string; employee_id: number; password_hash: string;
}
const mails: Mail[] = [];
mailer.setTransport({ sendMail: async (m) => { mails.push(m as Mail); } });

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const settle = () => new Promise<unknown>((r) => setTimeout(r, 250));

type Body = Record<string, string> | FormData;

class Client {
  base: string; jar: Record<string, string>; csrf: string;
  constructor(base: string) { this.base = base; this.jar = {}; this.csrf = ''; }
  cookies() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method: string, p: string, body?: Body) {
    const headers: Record<string, string> = { Cookie: this.cookies() };
    let b: Body | string | undefined = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      b = new URLSearchParams({ _csrf: this.csrf, ...body }).toString();
    }
    const r = await fetch(this.base + p, { method, headers, body: b as string | FormData | undefined, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv = ''] = c.split(';'); const i = kv.indexOf('='); this.jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const type = r.headers.get('content-type') || '';
    const buf = Buffer.from(await r.arrayBuffer());
    const t = /text|json/.test(type) ? buf.toString('utf8') : '';
    const m = /name="_csrf" value="([a-f0-9]+)"/.exec(t) || /data-csrf="([a-f0-9]+)"/.exec(t);
    if (m) this.csrf = m[1]!;
    return { status: r.status, loc: r.headers.get('location'), t, type, buf, headers: r.headers };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: Body) { return this.req('POST', p, b || {}); }
  async login(company: string, identifier: string, password: string) { await this.get('/login'); const r = await this.post('/login', { company, identifier, password }); await this.get('/'); return r; }
}

const realError = console.error;

(async () => {
  const server = app.listen(0);
  server.keepAliveTimeout = 120000; // synchronous database calls block the loop; a reused socket must not have expired meanwhile
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const C = () => new Client(base);
  const inCo = <T>(slug: string, fn: () => T) => tenant.runAs(saas.companyBySlug(slug), fn);
  let r: Awaited<ReturnType<Client['req']>>;

  // ---------- public homepage
  r = await C().get('/'); ok(r.status === 200 && /Register your company/.test(r.t) && /Starter/.test(r.t) && /href="\/login"/.test(r.t), 'a signed-out visitor sees the homepage with plans');

  // ---------- company registration
  const acme = C(); await acme.get('/register');
  const signup = { company: 'Acme Traders', slug: 'acme', name: 'Anil Admin', email: 'anil@acme.test', password: 'Acme@12345', phone: '' };
  r = await acme.post('/register', signup); ok(r.status === 302 && r.loc === '/', 'a company administrator can register and is signed in');
  r = await acme.get('/'); ok(r.status === 200 && /Free trial/.test(r.t) && /company code is/.test(r.t) && /Acme Traders/.test(r.t), 'dashboard shows the trial and the company code');
  await settle();
  ok(mails.some((m) => m.to === 'anil@acme.test' && /Welcome/.test(m.subject)), 'welcome email sent');
  ok(mails.some((m) => m.to === 'anil@acme.test' && /free for up to 5 active staff/.test(m.text)), 'and says what happens after the trial');
  const beta = C(); await beta.get('/register');
  r = await beta.post('/register', { ...signup, company: 'Beta Ltd' }); ok(r.status === 422 && /already taken/.test(r.t), 'company codes are unique');
  r = await beta.post('/register', { ...signup, slug: 'No Spaces!' }); ok(r.status === 422, 'bad company code rejected');
  r = await beta.post('/register', { company: 'Beta Ltd', slug: 'beta', name: 'Bina', email: 'bina@beta.test', password: 'Beta@12345' }); ok(r.status === 302, 'second company registered');

  // ---------- a company that signed up itself verifies its email before adding staff
  const linkIn = (to: string, path: string) => new RegExp(`https://hr\\.example\\.test(${path}\\?token=[\\w-]+)`).exec(mails.filter((m) => m.to === to).pop()?.text || '')?.[1] || '';
  const outboxClean = () => tenant.platform(() => dbm.all<Cols>('SELECT body FROM email_outbox')).every((m) => !/token=/.test(m.body));
  ok(!!tenant.platform(() => dbm.get('SELECT 1 FROM company_verification WHERE verified_at IS NULL AND company_id=?', saas.companyBySlug('acme')!.id)), 'public sign-up leaves the company unverified');
  r = await acme.get('/staff/new'); ok(r.status === 302 && r.loc === '/staff', 'an unverified company gets no add-staff form');
  r = await acme.post('/staff', { name: 'Early', email: 'early@acme.test', role: 'staff' }); ok(r.status === 422 && /Verify your email/.test(r.t) && !inCo('acme', () => dbm.get("SELECT 1 FROM employees WHERE email='early@acme.test'")), 'and cannot add staff');
  r = await acme.get('/settings'); ok(r.status === 200, 'but can set up Settings');
  const verifyPath = linkIn('anil@acme.test', '/verify-email');
  ok(!!verifyPath && outboxClean(), 'the welcome email carries a verification link that is not kept in the database');
  ok(!tenant.platform(() => dbm.all('SELECT * FROM account_tokens')).some((t) => JSON.stringify(t).includes(verifyPath.split('=')[1]!)), 'only a hash of the link is stored');
  const clicker = C(); r = await clicker.get(verifyPath);
  ok(r.status === 200 && r.headers.get('cache-control') === 'no-store' && r.headers.get('referrer-policy') === 'no-referrer', 'the verification page is not cached and sends no referrer');
  ok((await acme.get('/staff/new')).status === 302, 'opening the link does not verify by itself');
  const good = clicker.csrf; clicker.csrf = 'x';
  r = await clicker.post(verifyPath); ok(r.status === 403, 'verifying needs the CSRF token');
  clicker.csrf = good;
  r = await clicker.post(verifyPath); ok(r.status === 200 && /is verified/.test(r.t), 'confirming verifies the address, without signing in');
  r = await clicker.post(verifyPath); ok(r.status === 400, 'a verification link works once');
  ok((await acme.get('/staff/new')).status === 200, 'staff can be added once verified');

  // ---------- staff, photo, isolation
  await acme.get('/staff/new');
  const wide = await sharp({ create: { width: 900, height: 300, channels: 3, background: '#336699' } }).png().toBuffer();
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: 'Sara Staff', email: 'sara@acme.test', role: 'staff', password: 'Sara@12345' })) fd.append(k, v);
  fd.append('photo', new Blob([wide], { type: 'image/png' }), 'wide.png');
  r = await acme.req('POST', `/staff?_csrf=${acme.csrf}`, fd); ok(r.status === 302, 'company admin adds staff with a photo');
  const saraId = Number(r.loc!.split('/').pop());
  const sara = inCo('acme', () => dbm.get<Cols>('SELECT * FROM employees WHERE id=?', saraId))!;
  ok(/^ACME-/.test(sara.emp_code), `employee ids carry the company prefix (${sara.emp_code})`);
  r = await acme.get('/files/' + sara.photo);
  const meta = await sharp(r.buf).metadata(); ok(meta.width === 600 && meta.height === 800, 'a wide photo is stored as a 3:4 portrait');
  const bad = new FormData(); bad.append('name', 'Bad Photo'); bad.append('email', 'bad@acme.test'); bad.append('role', 'staff'); bad.append('photo', new Blob(['not an image'], { type: 'image/png' }), 'x.png');
  r = await acme.req('POST', `/staff?_csrf=${acme.csrf}`, bad); ok(r.status === 422 && /could not be read/.test(r.t), 'a file that is not an image is refused');
  await settle();
  ok(mails.some((m) => m.to === 'sara@acme.test' && /Sara@12345/.test(m.text) && /company=acme/.test(m.text)), 'new staff receive their login by email');
  ok(tenant.platform(() => dbm.all<Cols>("SELECT body FROM email_outbox WHERE status='sent'")).every((m) => m.body === ''), 'sent email text is erased from the queue');

  await beta.get('/');
  r = await beta.get('/staff'); ok(r.status === 200 && !/Sara Staff|Anil Admin/.test(r.t), "one company cannot list another's staff");
  r = await beta.get('/staff/' + saraId); ok(r.status === 404, "nor open their record by id");
  r = await beta.get('/files/' + sara.photo); ok(r.status === 403, "nor fetch their photo");
  ok(inCo('beta', () => dbm.get<Cols>('SELECT COUNT(*) c FROM employees')!.c) === 1, 'each company has its own database');
  const cross = C(); r = await cross.login('beta', 'sara@acme.test', 'Sara@12345'); ok(r.status === 401, "staff cannot sign in under another company's code");

  const staff = C(); r = await staff.login('acme', 'sara@acme.test', 'Sara@12345'); ok(r.status === 302 && r.loc === '/account/password', 'staff sign in with company code; must change password');

  // ---------- attendance QR carries the company
  const session = inCo('acme', () => qr.startSession('both', 1));
  ok(session > 0, 'attendance session started');
  const anon = C(); r = await anon.get('/a/acme.sometoken'); ok(r.status === 302 && r.loc === '/login?company=acme', 'scanning signed out leads to that company\'s sign-in');
  r = await beta.get('/a/acme.sometoken'); ok(/another company/.test(r.t), "another company's QR is refused");
  r = await C().get('/login/qr.json?company=acme'); ok(!/data:image/.test(r.t), 'the live attendance QR is not public');
  r = await C().get('/login?company=acme'); ok(!/loginQr|login-qr/.test(r.t), 'sign-in page offers no attendance QR');

  // ---------- notifications by email
  await acme.get('/announcements');
  mails.length = 0;
  await acme.post('/announcements', { title: 'Office closed', body: 'Friday', department_id: '' });
  await settle(); await settle();
  ok(mails.some((m) => m.to === 'sara@acme.test' && /Office closed/.test(m.subject)) && !mails.some((m) => /beta/.test(m.to)), 'announcements are emailed to that company only');

  // ---------- ID card links and logos stay with their company
  {
    const beforeSara = inCo('acme', () => dbm.get<Cols>('SELECT u.must_change c FROM users u WHERE employee_id=?', saraId)!.c);
    inCo('acme', () => { dbm.run('UPDATE users SET must_change=0 WHERE employee_id=?', saraId); dbm.run("UPDATE employees SET mobile='9111100000', address='5 Acme Street', dob='1991-04-06', blood_group='B+', emergency_contact='Acme kin' WHERE id=?", saraId); });
    const art = await sharp({ create: { width: 20, height: 20, channels: 4, background: '#ff0000' } }).png().toBuffer();
    const upload = new FormData(); upload.append('logo', new Blob([art], { type: 'image/png' }), 'l.png');
    await acme.get('/settings'); await acme.req('POST', `/settings/logo?_csrf=${acme.csrf}`, upload);
    const logo = inCo('acme', () => dbm.setting('logo'));
    ok(!!logo && inCo('beta', () => dbm.setting('logo')) === '', 'a logo is set for its company only');
    r = await beta.get('/files/' + logo); ok(r.status === 403, "another company cannot read it");
    r = await beta.get('/idcard'); ok(!r.t.includes(logo), "nor does it appear on another company's card");

    await acme.get('/');
    r = await acme.get(`/idcard/${saraId}`);
    const jsQR = require(path.join(__dirname, '..', '..', 'public', 'js', 'vendor', 'jsQR.js')) as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
    const img = await sharp(Buffer.from(/class="qrimg" src="data:image\/png;base64,([^"]+)"/.exec(r.t)![1]!, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const link = jsQR(new Uint8ClampedArray(img.data), img.info.width, img.info.height)!.data;
    ok(link.startsWith('https://hr.example.test/id/acme.'), 'the card link uses APP_URL');
    const at = new URL(link).pathname;
    const private_ = /5 Acme Street|9111100000|1991/;
    r = await beta.get(at); ok(r.status === 200 && /Sara Staff/.test(r.t) && /B\+|B&#43;/.test(r.t) && !private_.test(r.t), "another company's administrator sees only what a stranger does");
    ok(!/Beta Ltd/.test(r.t) && !/class="side"/.test(r.t), 'and the page carries nothing of their own company');
    r = await C().get(at + '/logo'); ok(r.status === 200 && /png/.test(r.type), 'the logo comes with the card');
    r = await C().get(at + '/photo'); ok(r.status === 200 && /jpeg/.test(r.type), 'and so does the photo');
    const swapped = at.replace('/id/acme.', '/id/beta.');
    ok((await C().get(swapped)).status === 404 && (await C().get(swapped + '/photo')).status === 404, "a link moved to another company's code is refused");
    const acmeCo = saas.companyBySlug('acme')!.id;
    tenant.platform(() => dbm.run("UPDATE companies SET status='suspended' WHERE id=?", acmeCo));
    r = await C().get(at); ok(r.status === 403 && !/Sara Staff|Acme kin/.test(r.t), 'a suspended company shows no card details');
    ok((await C().get(at + '/photo')).status === 404 && (await C().get(at + '/logo')).status === 404, 'nor its pictures');
    const plan = tenant.platform(() => dbm.get<{ trial_ends: string; paid_until: string | null }>('SELECT trial_ends,paid_until FROM companies WHERE id=?', acmeCo))!;
    tenant.platform(() => dbm.run("UPDATE companies SET status='active', trial_ends='2000-01-01', paid_until=NULL WHERE id=?", acmeCo));
    r = await C().get(at); ok(r.status === 200 && /Acme kin/.test(r.t), 'after the trial ends the card still works');
    tenant.platform(() => dbm.run('UPDATE companies SET trial_ends=?, paid_until=? WHERE id=?', plan.trial_ends, plan.paid_until, acmeCo));
    await acme.get('/settings'); await acme.post('/settings/logo/delete');
    inCo('acme', () => dbm.run('UPDATE users SET must_change=? WHERE employee_id=?', beforeSara, saraId));
  }

  // ---------- main administrator
  r = await acme.get('/platform'); ok(r.status === 302 && r.loc === '/platform/login', 'company admins cannot open the main admin console');
  const root = C(); await root.get('/platform/login');
  r = await root.post('/platform/login', { email: 'root@platform.test', password: 'wrong' }); ok(r.status === 401, 'wrong main admin password refused');
  r = await root.post('/platform/login', { email: 'root@platform.test', password: 'Root@12345' }); ok(r.status === 302, 'main admin signs in');
  r = await root.get('/platform'); ok(r.status === 302 && r.loc === '/platform/password', 'first sign-in forces a new password');
  await root.get('/platform/password');
  await root.post('/platform/password', { current: 'Root@12345', next: 'Root@54321x', confirm: 'Root@54321x' });
  r = await root.get('/platform'); ok(r.status === 200 && /Acme Traders/.test(r.t) && /Beta Ltd/.test(r.t), 'sees every company');
  const acmeId = saas.companyBySlug('acme')!.id;
  for (const p of [`/platform/companies/${acmeId}`, '/platform/companies/new', '/platform/plans', '/platform/email', '/platform/activity']) { r = await root.get(p); ok(r.status === 200, `GET ${p} -> ${r.status}`); }

  // support mode: manage staff and set the office location
  await root.get(`/platform/companies/${acmeId}`);
  r = await root.post(`/platform/companies/${acmeId}/support`, { to: 'settings' }); ok(r.status === 302 && r.loc === '/settings#office', 'main admin enters a company');
  r = await root.get('/settings'); ok(r.status === 200 && /Main administrator is managing/.test(r.t) && !/id="cleardata"/.test(r.t), 'support banner shown; clearing data not offered');
  await root.post('/settings/general', { org_name: 'Acme Traders', tagline: 'T', office_start: '09:00', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: '1', qr_refresh_seconds: '45', approval_mode: 'either', location_check: '1', location_radius_m: '150', office_lat: '10.0', office_lng: '76.3' });
  ok(inCo('acme', () => dbm.setting('office_lat')) === '10.0' && inCo('beta', () => dbm.setting('office_lat')) === '', 'location set for that company only');
  r = await root.get('/staff'); ok(/Sara Staff/.test(r.t), 'main admin manages the staff');
  ok(!!inCo('acme', () => dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='settings_update' AND details LIKE '%root@platform.test%'")), "the company's audit log names the main admin");
  await root.get('/staff');
  r = await root.post('/platform/exit'); ok(r.status === 302, 'leaves the company');
  r = await root.get('/staff'); ok(r.status === 302 && r.loc === '/login', 'and no longer has access to its pages');

  // reset a company admin's password
  await root.get(`/platform/companies/${acmeId}`);
  const adminUid = inCo('acme', () => dbm.get<Cols>("SELECT id FROM users WHERE role='admin'")!.id);
  r = await root.post(`/platform/companies/${acmeId}/admins/${adminUid}/reset`);
  r = await acme.get('/staff'); ok(r.status === 302 && r.loc === '/login', 'resetting an admin password signs them out');
  ok(inCo('beta', () => dbm.get<Cols>('SELECT 1 FROM users')) && (await beta.get('/staff')).status === 200, 'the same user id in another company stays signed in');
  inCo('acme', () => dbm.run('UPDATE users SET must_change=0'));
  const tmp = async () => { await settle(); return /Temporary password: (\S+)/.exec(mails.filter((m) => m.to === 'anil@acme.test').pop()!.text)![1]!; };
  const anil = C(); r = await anil.login('acme', 'anil@acme.test', await tmp()); ok(r.status === 302, 'new temporary password works');
  inCo('acme', () => dbm.run('UPDATE users SET must_change=0'));

  // ---------- subscriptions
  await root.get('/platform/plans');
  await root.post('/platform/plans', { name: 'Tiny', max_staff: '2', price_month: '10' });
  const tiny = tenant.platform(() => dbm.get<Cols>("SELECT id FROM plans WHERE name='Tiny'")!.id);
  await root.post(`/platform/companies/${acmeId}/subscription`, { plan_id: String(tiny), trial_ends: '2000-01-01', paid_until: '' });
  r = await anil.get('/staff'); ok(r.status === 200 && saas.state(saas.companyById(acmeId)!) === 'free', 'a company whose trial has ended carries on, on the free plan');
  r = await anil.get('/billing'); ok(r.status === 200 && />free</.test(r.t) && /2 of 5/.test(r.t), 'its subscription page shows the free plan and its limit');
  r = await staff.get('/'); ok(r.status === 200, 'and its staff can still work');
  await root.post(`/platform/companies/${acmeId}/payment`, { plan_id: String(tiny), months: '1', amount: '10', note: 'UPI 123' });
  r = await anil.get('/staff'); ok(r.status === 200 && saas.state(saas.companyById(acmeId)!) === 'active' && saas.planOf(saas.companyById(acmeId)!).id === tiny, 'recording a payment puts it on the paid plan');
  r = await anil.get('/staff/new'); ok(r.status === 302, 'plan staff limit: no add form when full');
  await anil.get('/billing');
  r = await anil.post('/staff', { name: 'Extra', email: 'extra@acme.test', role: 'staff' }); ok(!inCo('acme', () => dbm.get<Cols>("SELECT 1 FROM employees WHERE email='extra@acme.test'")), 'and no third active account is created');
  await root.post(`/platform/companies/${acmeId}/status`, { status: 'suspended' });
  r = await anil.get('/'); ok(r.status === 402 && /suspended/.test(r.t), 'a suspended company is blocked');
  r = await beta.get('/'); ok(r.status === 200, 'other companies are unaffected');
  await root.post(`/platform/companies/${acmeId}/status`, { status: 'active' });
  r = await anil.get('/'); ok(r.status === 200, 'reactivated');

  // ---------- public sign-up switch
  r = await C().get('/login'); ok(/href="\/register"/.test(r.t), 'login page offers registration');
  const allowSignup = process.env.ALLOW_SIGNUP;
  process.env.ALLOW_SIGNUP = '0';
  r = await C().get('/login'); ok(r.status === 200 && !/href="\/register"/.test(r.t), 'and hides it when sign-up is closed');
  r = await C().get('/register'); ok(r.status === 403, 'registration page refused when sign-up is closed');
  if (allowSignup === undefined) delete process.env.ALLOW_SIGNUP; else process.env.ALLOW_SIGNUP = allowSignup;

  // ---------- renaming the company in Settings renames it for the main administrator too
  const general = { tagline: 'T', office_start: '09:00', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: '1', qr_refresh_seconds: '45', approval_mode: 'either', location_check: '1', location_radius_m: '150' };
  await anil.get('/settings');
  await anil.post('/settings/general', { ...general, org_name: 'Acme Global' });
  ok(saas.companyBySlug('acme')!.name === 'Acme Global' && saas.companyBySlug('beta')!.name === 'Beta Ltd', "a rename in Settings updates that company's record only");
  await root.get(`/platform/companies/${acmeId}`);
  await root.post(`/platform/companies/${acmeId}/support`, { to: 'settings' });
  await root.get('/settings');
  await root.post('/settings/general', { ...general, org_name: 'Acme Support Rename' });
  ok(saas.companyBySlug('acme')!.name === 'Acme Support Rename' && inCo('acme', () => dbm.setting('org_name')) === 'Acme Support Rename', 'also from support mode');
  await root.post('/platform/exit');

  // ---------- company administrators: deactivate and reactivate
  const limit = async (n: number) => { await root.get('/platform/plans'); await root.post(`/platform/plans/${tiny}`, { name: 'Tiny', max_staff: String(n), price_month: '10', active: '1' }); await root.get(`/platform/companies/${acmeId}`); };
  const statusOf = (uid: number) => inCo('acme', () => dbm.get<Cols>('SELECT status FROM users WHERE id=?', uid)!.status);
  const adminStatus = (uid: number, status: string) => root.post(`/platform/companies/${acmeId}/admins/${uid}/status`, { status });
  await limit(3);
  await adminStatus(adminUid, 'inactive');
  ok(statusOf(adminUid) === 'active', 'the last active administrator cannot be deactivated');
  r = await root.get(`/platform/companies/${acmeId}`); ok(/at least one active administrator/.test(r.t), 'and the reason is shown');
  mails.length = 0;
  await root.post(`/platform/companies/${acmeId}/admins`, { name: 'Ravi Admin', email: 'ravi@acme.test' });
  const raviUid = inCo('acme', () => dbm.get<Cols>("SELECT u.id FROM users u JOIN employees e ON e.id=u.employee_id WHERE e.email='ravi@acme.test'")!.id);
  await settle();
  const ravi = C(); await ravi.login('acme', 'ravi@acme.test', /Temporary password: (\S+)/.exec(mails.find((m) => m.to === 'ravi@acme.test')!.text)![1]!);
  ok((await ravi.get('/account/password')).status === 200, 'second administrator signs in');
  r = await anil.post(`/platform/companies/${acmeId}/admins/${raviUid}/status`, { status: 'inactive' });
  ok(r.loc === '/platform/login' && statusOf(raviUid) === 'active', 'a company administrator cannot use the route');
  const token = root.csrf; root.csrf = 'x';
  r = await adminStatus(raviUid, 'inactive'); ok(r.status === 403 && statusOf(raviUid) === 'active', 'the route needs the CSRF token');
  root.csrf = token;
  await adminStatus(raviUid, 'deleted'); ok(statusOf(raviUid) === 'active', 'unknown status values are ignored');
  const saraUid = inCo('acme', () => dbm.get<Cols>('SELECT id FROM users WHERE employee_id=?', saraId)!.id);
  await adminStatus(saraUid, 'inactive'); ok(statusOf(saraUid) === 'active', 'only administrators can be changed there');
  await adminStatus(raviUid, 'inactive');
  ok(statusOf(raviUid) === 'inactive' && (await ravi.get('/account/password')).loc === '/login', 'deactivating an administrator signs them out');
  ok((await anil.get('/')).status === 200, 'and leaves the other one signed in');
  ok(!!tenant.platform(() => dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='company_admin_status' AND details LIKE '%ravi@acme.test%'")), 'the change is audited');
  await limit(2);
  await adminStatus(raviUid, 'active'); ok(statusOf(raviUid) === 'inactive', 'reactivation respects the plan limit');
  const hash = () => inCo('acme', () => dbm.get<Cols>('SELECT password_hash FROM users WHERE id=?', raviUid)!.password_hash);
  const oldHash = hash();
  await root.get(`/platform/companies/${acmeId}`);
  await root.post(`/platform/companies/${acmeId}/admins/${raviUid}/reset`);
  ok(statusOf(raviUid) === 'inactive' && hash() === oldHash, 'so does a password reset of an inactive administrator');
  await limit(3);
  await adminStatus(raviUid, 'active'); ok(statusOf(raviUid) === 'active', 'reactivated when there is room');

  // ---------- staff password reset signs the person out
  const anilEmp = inCo('acme', () => dbm.get<Cols>('SELECT employee_id FROM users WHERE id=?', adminUid)!.employee_id);
  ok((await staff.get('/account/password')).status === 200, 'staff member is signed in');
  await anil.get('/staff');
  await anil.post(`/staff/${saraId}/reset`);
  ok((await staff.get('/account/password')).loc === '/login', 'a password reset signs the person out');
  await anil.post(`/staff/${anilEmp}/reset`);
  ok((await anil.get('/account/password')).status === 200, 'resetting your own password keeps you signed in');
  await root.get(`/platform/companies/${acmeId}`);
  await root.post(`/platform/companies/${acmeId}/support`, { to: 'staff' });
  await root.get('/staff');
  await root.post(`/staff/${anilEmp}/reset`);
  ok((await anil.get('/account/password')).loc === '/login', 'a reset from support mode signs the administrator out');
  ok((await root.get('/staff')).status === 200, 'and the support session stays');

  // ---------- the main administrator changing the password signs out their other devices only
  const root2 = C(); await root2.get('/platform/login');
  await root2.post('/platform/login', { email: 'root@platform.test', password: 'Root@54321x' });
  ok((await root2.get('/platform')).status === 200, 'main admin is signed in on a second device');
  await root2.get(`/platform/companies/${acmeId}`);
  await root2.post(`/platform/companies/${acmeId}/support`, { to: 'staff' }); // the second device is inside a company
  ok((await root2.get('/staff')).status === 200, 'second device is in support mode');
  await root.get('/platform/password');
  r = await root.post('/platform/password', { current: 'Root@54321x', next: 'Root@98765x', confirm: 'Root@98765x' }); ok(r.status === 302, 'main admin password changed');
  ok((await root.get('/platform')).status === 200, 'the device that changed it stays signed in');
  r = await root2.get('/platform'); ok(r.status === 302 && r.loc === '/platform/login', "the main admin's other device is signed out");
  r = await root2.get('/staff'); ok(r.status === 302 && r.loc === '/login', 'and can no longer work inside the company');
  ok((await beta.get('/')).status === 200, 'company users stay signed in');

  // ---------- no active plan: sign-up and "add company" explain instead of crashing
  const activePlans = tenant.platform(() => dbm.all<Cols>('SELECT id FROM plans WHERE active=1')).map((p) => p.id);
  tenant.platform(() => dbm.run('UPDATE plans SET active=0'));
  const late = C(); await late.get('/register');
  const lateForm = { company: 'Late Ltd', slug: 'late', name: 'Lata', email: 'lata@late.test', password: 'Late@12345' };
  r = await late.post('/register', lateForm); ok(r.status === 422 && /No subscription plan is active/.test(r.t), `sign-up with no active plan -> ${r.status} with a reason`);
  await root.get('/platform/companies/new');
  r = await root.post('/platform/companies', lateForm); ok(r.status === 422 && /No subscription plan is active/.test(r.t), `console add with no active plan -> ${r.status} with a reason`);
  ok(!saas.companyBySlug('late'), 'and no company is left behind');
  for (const id of activePlans) tenant.platform(() => dbm.run('UPDATE plans SET active=1 WHERE id=?', id));

  // ---------- copy the whole platform to another database (PGlite stands in for the target Postgres)
  await settle();
  const { PGlite } = await import('@electric-sql/pglite');
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-copy-'));
  const open = async (dir?: string) => { const d = new PGlite(dir, { parsers: { 20: (v: string) => Number(v) } }); await d.waitReady; return d; };
  const target = await open(targetDir);
  const adapter = (d: typeof target, failOn?: RegExp): TargetDb => ({
    query: async (sql, params) => {
      if (failOn?.test(sql)) throw Object.assign(new Error(`cannot write for ${secretUrl}`), { code: '53100' });
      return { rows: (await d.query<Record<string, unknown>>(sql, params)).rows };
    },
    exec: async (sql) => { await d.exec(sql); },
    close: async () => {},
  });
  const secretUrl = 'postgresql://copyuser:S3cretPw-zz@secret-host.example.test/hrcopy?sslmode=require';
  const leaks = (text: string) => /copyuser|S3cretPw|secret-host|hrcopy/.test(text);
  const logs: string[] = [];
  const realLog = console.log;
  const capture = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  console.error = capture;

  // awkward data: a reporting officer with a higher id, a deleted last record, more rows than one batch, a binary file, a stored key
  const gamma = inCo('acme', () => {
    const add = (code: string) => Number(dbm.run('INSERT INTO employees(emp_code,name) VALUES(?,?)', code, code).lastInsertRowid);
    const junior = add('CP-1'), boss = add('CP-2'), gone = add('CP-3');
    dbm.run('UPDATE employees SET reporting_officer_id=? WHERE id=?', boss, junior);
    dbm.run('DELETE FROM employees WHERE id=?', gone);
    dbm.tx(() => { for (let i = 0; i < 1100; i++) dbm.run('INSERT INTO audit_logs(action,details) VALUES(?,?)', 'bulk', `row ${i}`); });
    for (let i = 0; i < 7; i++) dbm.run('INSERT INTO stored_files(name,mime,size,data) VALUES(?,?,?,?)', `copy${i}.bin`, 'application/octet-stream', 4, Buffer.from([0, 255, i, 39]));
    return { junior, boss, gone };
  });
  tenant.platform(() => dbm.run("INSERT OR IGNORE INTO settings(key,value) VALUES('secret','kept-key')"));
  const rootPw = 'Root@98765x';

  r = await C().get('/platform/database'); ok(r.status === 302 && r.loc === '/platform/login', 'the database page needs the main administrator');
  const owner = C(); await owner.login('beta', 'bina@beta.test', 'Beta@12345');
  r = await owner.get('/platform/database'); ok(r.loc === '/platform/login', 'a company administrator cannot open it');
  r = await owner.post('/platform/database/copy', { url: secretUrl, password: 'Beta@12345' }); ok(r.loc === '/platform/login' && !dbCopy.status(), 'nor start a copy');
  r = await root.get('/platform/database'); ok(r.status === 200 && /Move to another database/.test(r.t) && /href="\/platform\/database"/.test(r.t), 'the main administrator sees the page and its menu link');

  let connections = 0;
  setConnector(async () => { connections++; return adapter(target); });
  const csrf = root.csrf; root.csrf = 'x';
  r = await root.post('/platform/database/test', { url: secretUrl }); ok(r.status === 403, 'testing needs the CSRF token');
  root.csrf = 'x';
  r = await root.post('/platform/database/copy', { url: secretUrl, password: rootPw }); ok(r.status === 403 && !dbCopy.status() && !connections, 'so does copying');
  root.csrf = csrf;
  r = await root.post('/platform/database/copy', { url: secretUrl, password: 'wrong' }); ok(r.status === 422 && /password is incorrect/.test(r.t) && !leaks(r.t) && !connections, 'copying needs the right password');
  r = await root.post('/platform/database/copy', { url: 'mysql://copyuser:S3cretPw-zz@secret-host/hrcopy', password: rootPw }); ok(r.status === 422 && !leaks(r.t) && !connections, 'only a Postgres connection string is accepted');
  r = await root.post('/platform/database/test', { url: secretUrl }); ok(r.status === 200 && /ready for a copy/.test(r.t) && !leaks(r.t), 'test connection reports an empty target');

  setConnector(async () => { throw Object.assign(new Error(`password authentication failed for ${secretUrl}`), { code: '28P01' }); });
  r = await root.post('/platform/database/test', { url: secretUrl }); ok(r.status === 422 && /user name or password is wrong/.test(r.t) && !leaks(r.t), 'a driver error is shown without its text');

  const finished = async () => { for (let i = 0; i < 600 && dbCopy.running(); i++) await settle(); await settle(); return root.get('/platform/database'); };
  setConnector(async () => adapter(target, /INSERT INTO "t_\d+"\."stored_files"/));
  r = await root.post('/platform/database/copy', { url: secretUrl, password: rootPw }); ok(r.status === 302 && r.loc === '/platform/database', 'a copy starts');
  r = await finished();
  ok(/The copy failed/.test(r.t) && /Nothing was kept/.test(r.t) && /53100/.test(r.t) && !leaks(r.t), 'a failure part way is reported clearly and safely');
  ok((await target.query<{ c: number }>("SELECT COUNT(*) c FROM pg_namespace WHERE nspname='platform' OR nspname LIKE 't\\_%'")).rows[0]!.c === 0, 'and leaves nothing behind in the target');

  setConnector(async () => adapter(target));
  await root.post('/platform/database/copy', { url: secretUrl, password: rootPw });
  r = await finished();
  ok(/every row count matches/.test(r.t) && !/Differs/.test(r.t) && /DATABASE_URL/.test(r.t) && !leaks(r.t), 'a full copy finishes with matching counts');
  const job = dbCopy.status()!;
  ok(job.rows.some((x) => x.table === 'stored_files' && x.target >= 7) && job.rows.some((x) => x.table === 'audit_logs' && x.target > 1100) && !job.rows.some((x) => x.table === 'sessions'), 'files and large tables are included, sessions are not');
  const acmeSchema = `t_${saas.companyBySlug('acme')!.id}`;
  const copied = async <T>(sql: string) => (await target.query<T>(sql)).rows[0]!;
  const file = await copied<{ data: Uint8Array }>(`SELECT data FROM ${acmeSchema}.stored_files WHERE name='copy3.bin'`);
  ok(Buffer.from(file.data).equals(Buffer.from([0, 255, 3, 39])), 'file bytes are unchanged');
  ok((await copied<{ o: number }>(`SELECT reporting_officer_id o FROM ${acmeSchema}.employees WHERE id=${gamma.junior}`)).o === gamma.boss, 'ids and links between staff are preserved');
  ok((await copied<{ value: string }>("SELECT value FROM platform.settings WHERE key='secret'")).value === 'kept-key', 'the signing key kept in the database is carried over');

  const before = (await copied<{ c: number }>('SELECT COUNT(*) c FROM platform.audit_logs')).c;
  await root.post('/platform/database/copy', { url: secretUrl, password: rootPw });
  r = await finished();
  ok(/already holds AMDG HRMS data/.test(r.t) && (await copied<{ c: number }>('SELECT COUNT(*) c FROM platform.audit_logs')).c === before, 'a target that holds data is refused and left alone');
  r = await root.post('/platform/database/test', { url: secretUrl }); ok(/already holds AMDG HRMS data \(2 companies\)/.test(r.t), 'test connection says what is there');
  setConnector(null);
  console.error = realError;

  const stored = tenant.platform(() => JSON.stringify([dbm.all('SELECT * FROM audit_logs'), dbm.all('SELECT * FROM sessions'), dbm.all('SELECT * FROM settings')]));
  ok(/database_copy_start/.test(stored) && /database_copy_failed/.test(stored) && /database_copy_denied/.test(stored), 'copies are audited');
  ok(!leaks(stored) && !leaks(logs.join('\n')), 'the connection string is not stored, audited or logged');

  await target.close();
  const out = await new Promise<string>((done) => execFile(process.execPath, [path.join(__dirname, 'copy-check.js'), 'beta', 'bina@beta.test', 'Beta@12345'],
    { env: { ...process.env, DB_DRIVER: 'pglite', PGLITE_DIR: targetDir } }, (e, stdout, stderr) => done(stdout + (e ? stderr : ''))));
  const result = /RESULT (.*)/.exec(out);
  const app2 = result ? JSON.parse(result[1]!) as { login: number; staff: string; added: { id: number; max: number } } : null;
  if (!app2) realLog(out);
  ok(app2 && app2.login === 302 && /Bina/.test(app2.staff) && !/Sara Staff/.test(app2.staff), 'the app works on the copy, and companies stay apart');
  ok(app2 && app2.added.id > app2.added.max, 'new records get fresh ids');
  fs.rmSync(targetDir, { recursive: true, force: true });

  // ---------- self-service password reset
  const age = () => tenant.platform(() => dbm.run('UPDATE account_tokens SET created_at=created_at-3600000')); // past the rate limits
  const hashOf = (slug: string, email: string) => inCo(slug, () => dbm.get<Cols>('SELECT u.password_hash FROM users u JOIN employees e ON e.id=u.employee_id WHERE e.email=?', email)!.password_hash);
  const anyone = C(); await anyone.get('/forgot');
  const ask = async (company: string, identifier: string, c = anyone) => {
    const before = mails.length;
    const res = await c.post('/forgot', { company, identifier }); await settle();
    return { ...res, sent: mails.length - before };
  };
  const choose = async (path: string, password: string) => { const c = C(); await c.get(path); return c.post(path, { next: password, confirm: password }); };
  const newLink = async (company: string, identifier: string, to: string) => { age(); resetLimits(); await ask(company, identifier); return linkIn(to, '/reset'); };
  const saraOld = () => hashOf('acme', 'sara@acme.test');
  inCo('acme', () => dbm.run('UPDATE users SET must_change=1, password_hash=? WHERE id=?', bcrypt.hashSync('Sara@12345', 4), saraUid));
  const saraSession = C(); await saraSession.login('acme', 'sara@acme.test', 'Sara@12345');
  ok((await saraSession.get('/account/password')).status === 200, 'staff member signed in before the reset');

  resetLimits();
  r = await C().get('/forgot'); ok(r.status === 200 && /action="\/forgot"/.test(r.t), 'the forgot page offers a form');
  r = await C().get('/platform/forgot'); ok(r.status === 200 && /action="\/platform\/forgot"/.test(r.t), 'also for the main administrator');
  const real = await ask('acme', 'sara@acme.test');
  ok(real.status === 200 && real.sent === 1, 'a reset link is emailed');
  const replies = [await ask('nowhere', 'sara@acme.test'), await ask('acme', 'nobody@acme.test'), await ask('acme', 'sara@acme.test'), await ask('acme', 'CP-1')];
  inCo('acme', () => dbm.run("UPDATE users SET status='inactive' WHERE id=?", saraUid));
  age(); replies.push(await ask('acme', 'sara@acme.test'));
  inCo('acme', () => { dbm.run("UPDATE users SET status='active' WHERE id=?", saraUid); dbm.run('UPDATE employees SET email=NULL, mobile=? WHERE id=?', '9999900000', saraId); });
  replies.push(await ask('acme', '9999900000'));
  inCo('acme', () => dbm.run("UPDATE employees SET email='sara@acme.test' WHERE id=?", saraId));
  ok(replies.every((x) => x.status === 200 && x.t === real.t && x.sent === 0), 'unknown company or person, rate limit, no login, inactive and no email all get the same reply and no mail');

  const resetPath = linkIn('sara@acme.test', '/reset');
  r = await C().get(resetPath); ok(r.status === 200 && /name="next"/.test(r.t) && r.headers.get('cache-control') === 'no-store' && r.headers.get('referrer-policy') === 'no-referrer', 'the reset page is not cached and sends no referrer');
  r = await choose(resetPath, 'short'); ok(r.status === 422 && /at least 8/.test(r.t), 'password rules apply');
  r = await choose(resetPath, 'Sara@12345'); ok(r.status === 422 && /different/.test(r.t), 'the new password must differ');
  const thief = C(); await thief.get(resetPath); thief.csrf = 'x';
  r = await thief.post(resetPath, { next: 'Sara@77777', confirm: 'Sara@77777' }); ok(r.status === 403 && bcrypt.compareSync('Sara@12345', saraOld()), 'resetting needs the CSRF token');
  thief.csrf = 'x';
  r = await thief.post('/forgot', { company: 'acme', identifier: 'sara@acme.test' }); ok(r.status === 403, 'and so does asking for a link');
  const platformTry = await C().get(resetPath.replace('/reset', '/platform/reset')); ok(platformTry.status === 400, 'a company link is refused on the main administrator page');
  r = await choose(resetPath, 'Sara@77777'); ok(r.status === 302 && r.loc === '/login?company=acme', 'the password is changed');
  ok(inCo('acme', () => dbm.get<Cols>('SELECT must_change c FROM users WHERE id=?', saraUid)!.c) === 0, 'no forced change afterwards');
  ok((await saraSession.get('/account/password')).loc === '/login', 'older sessions are signed out');
  const back = C(); r = await back.login('acme', 'sara@acme.test', 'Sara@77777'); ok(r.status === 302 && r.loc === '/', 'the new password signs in');
  ok((await choose('/reset?token=nonsense', 'Sara@88888')).status === 400 && (await C().get(resetPath)).status === 400, 'a used or made-up link is refused');
  ok(!!inCo('acme', () => dbm.get("SELECT 1 FROM audit_logs WHERE action='password_reset_self' AND entity_id=?", saraUid)), 'the reset is audited');

  const expired = await newLink('acme', 'sara@acme.test', 'sara@acme.test');
  tenant.platform(() => dbm.run('UPDATE account_tokens SET expires_at=? WHERE used_at=0', Date.now() - 1));
  ok(!!expired && (await C().get(expired)).status === 400, 'an expired link is refused');
  const first = await newLink('acme', 'sara@acme.test', 'sara@acme.test');
  const second = await newLink('acme', 'sara@acme.test', 'sara@acme.test');
  ok((await C().get(first)).status === 400 && (await C().get(second)).status === 200, 'a newer link voids the earlier one');
  inCo('acme', () => dbm.run('UPDATE users SET password_hash=? WHERE id=?', bcrypt.hashSync('Admin@Set123', 4), saraUid));
  ok((await C().get(second)).status === 400, 'a password set by someone else kills the link');
  const moved = await newLink('acme', 'sara@acme.test', 'sara@acme.test');
  inCo('acme', () => dbm.run("UPDATE employees SET email='sara2@acme.test' WHERE id=?", saraId));
  ok((await C().get(moved)).status === 400, 'so does a changed email address');
  inCo('acme', () => dbm.run("UPDATE employees SET email='sara@acme.test' WHERE id=?", saraId));

  // the same email address in another company
  await root.get(`/platform/companies/${saas.companyBySlug('beta')!.id}`);
  const betaId = saas.companyBySlug('beta')!.id;
  r = await root.get(`/platform/companies/${betaId}`);
  r = await root.post(`/platform/companies/${betaId}/verify`); ok(r.status === 302 && !tenant.platform(() => dbm.get('SELECT 1 FROM company_verification WHERE company_id=? AND verified_at IS NULL', betaId)), 'the main administrator can verify a company by hand');
  const bina = C(); await bina.login('beta', 'bina@beta.test', 'Beta@12345');
  await bina.get('/staff/new');
  r = await bina.post('/staff', { name: 'Sara Beta', email: 'sara@acme.test', role: 'staff', password: 'Beta@Sara1' }); ok(r.status === 302, 'the same email can exist in two companies');
  const acmeHash = saraOld();
  const acmeSara = C(); await acmeSara.login('acme', 'sara@acme.test', 'Admin@Set123');
  const betaPath = await newLink('beta', 'sara@acme.test', 'sara@acme.test');
  r = await choose(betaPath, 'Beta@Sara2'); ok(r.loc === '/login?company=beta' && saraOld() === acmeHash, "a reset in one company leaves the other's password alone");
  ok((await acmeSara.get('/account/password')).status === 200, 'and its sessions');
  ok((await C().login('beta', 'sara@acme.test', 'Beta@Sara2')).status === 302, 'the reset applies to the company it was asked for');

  // a suspended company's people may still reset
  tenant.platform(() => dbm.run("UPDATE companies SET status='suspended' WHERE id=?", betaId));
  const susp = await newLink('beta', 'bina@beta.test', 'bina@beta.test');
  ok((await choose(susp, 'Beta@54321')).status === 302, 'a suspended company can still reset passwords');
  tenant.platform(() => dbm.run("UPDATE companies SET status='active' WHERE id=?", betaId));

  // limits
  age(); resetLimits();
  const sentNow = [(await ask('acme', 'sara@acme.test')).sent, (await ask('acme', 'sara@acme.test')).sent];
  ok(sentNow[0] === 1 && sentNow[1] === 0, 'one link a minute per account');
  for (let i = 0; i < 3; i++) { tenant.platform(() => dbm.run('UPDATE account_tokens SET created_at=created_at-61000')); sentNow.push((await ask('acme', 'sara@acme.test')).sent); }
  ok(sentNow.slice(2).join() === '1,1,0', 'and three an hour');
  age(); resetLimits();
  for (let i = 0; i < 10; i++) await ask('acme', 'nobody@acme.test');
  ok((await ask('acme', 'sara@acme.test')).sent === 0, 'ten requests an hour per network address');

  // the mail server fails: the link must still not reach the database
  age(); resetLimits();
  const realError2 = console.error; console.error = () => {};
  mailer.setTransport({ sendMail: async (m) => { throw new Error(`refused: ${String(m.text)}`); } });
  await ask('acme', 'sara@acme.test');
  mailer.setTransport({ sendMail: async (m) => { mails.push(m as Mail); } });
  console.error = realError2;
  const last = tenant.platform(() => dbm.get<{ body: string; status: string; last_error: string }>('SELECT body,status,last_error FROM email_outbox ORDER BY id DESC LIMIT 1'))!;
  ok(last.status === 'failed' && last.body === '' && !/token=[\w-]{20}/.test(last.last_error) && outboxClean(), 'a failed send is recorded without the link');
  await mailer.flush();
  ok(outboxClean(), 'and no queued message holds a link');

  // ---------- verification: change the address, resend
  resetLimits();
  const delta = C(); await delta.get('/register');
  r = await delta.post('/register', { company: 'Delta Co', slug: 'delta', name: 'Dev', email: 'typo@delta.test', password: 'Delta@12345' }); ok(r.status === 302, 'another company signs up');
  await settle();
  const deltaId = saas.companyBySlug('delta')!.id;
  const oldVerify = linkIn('typo@delta.test', '/verify-email');
  r = await delta.get('/verify-email'); ok(r.status === 200 && /typo@delta\.test/.test(r.t), 'the administrator sees the address waiting');
  await delta.post('/verify-email/resend'); r = await delta.get('/verify-email'); ok(/sent recently/.test(r.t), 'resending is rate limited');
  age(); await delta.post('/verify-email/resend'); await settle();
  const resent = linkIn('typo@delta.test', '/verify-email');
  ok(resent !== oldVerify && (await C().get(oldVerify)).status === 400 && (await C().get(resent)).status === 200, 'a resent link voids the old one');
  r = await delta.get(oldVerify); ok(r.status === 400 && /no longer valid/.test(r.t) && !/Sign in to ask/.test(r.t) && /action="\/verify-email\/resend"/.test(r.t), 'a signed-in administrator is told a dead link is dead');
  r = await C().get(oldVerify); ok(/no longer valid\. Sign in to ask/.test(r.t) && /href="\/login"/.test(r.t), 'and a signed-out visitor is asked to sign in');
  const kappa = C(); await kappa.get('/register');
  await kappa.post('/register', { company: 'Kappa', slug: 'kappa', name: 'Kay', email: 'kay@kappa.test', password: 'Kappa@12345' }); await settle();
  r = await kappa.get(resent); ok(r.status === 200 && /Verify my email/.test(r.t) && !/action="\/verify-email\/(resend|change)"/.test(r.t), "another company's link does not show your own resend and change forms");
  r = await delta.get(resent); ok(/Verify my email/.test(r.t) && /action="\/verify-email\/change"/.test(r.t), 'your own link still shows them');
  const deltaEmp = inCo('delta', () => dbm.get<Cols>('SELECT id FROM employees')!.id);
  await delta.get(`/staff/${deltaEmp}/edit`);
  r = await delta.post(`/staff/${deltaEmp}`, { name: 'Dev', email: 'other@delta.test', role: 'admin' }); ok(r.status === 422 && /verification page/.test(r.t), "the contact administrator's email cannot be changed by staff edit while unverified");
  r = await delta.post('/verify-email/change', { email: 'dev@delta.test', password: 'wrong' }); ok(r.status === 422 && /password is incorrect/.test(r.t) && saas.companyBySlug('delta')!.contact_email === 'typo@delta.test', 'changing the address needs the current password');
  age(); await delta.post('/verify-email/change', { email: 'dev@delta.test', password: 'Delta@12345' }); await settle();
  ok(saas.companyBySlug('delta')!.contact_email === 'dev@delta.test' && inCo('delta', () => dbm.get('SELECT 1 FROM employees WHERE email=?', 'dev@delta.test')), 'the contact and administrator email are changed');
  const changed = linkIn('dev@delta.test', '/verify-email');
  ok((await C().get(resent)).status === 400 && !!changed, 'the old link is dead and a new one goes to the new address');
  await root.get(`/platform/companies/${deltaId}`);
  await root.post(`/platform/companies/${deltaId}/support`, { to: 'staff' });
  await root.get('/staff/new');
  r = await root.post('/staff', { name: 'By Support', email: 's@delta.test', role: 'staff' }); ok(r.status === 302, 'support mode may add staff to an unverified company');
  await root.post('/platform/exit');
  age(); const viaReset = await newLink('delta', 'dev@delta.test', 'dev@delta.test');
  await choose(viaReset, 'Delta@54321');
  ok(!tenant.platform(() => dbm.get('SELECT 1 FROM company_verification WHERE company_id=? AND verified_at IS NULL', deltaId)), 'a password reset by email also verifies that address');

  await root.get('/platform/companies/new');
  await root.post('/platform/companies', { company: 'Made Ltd', slug: 'made', name: 'Mo', email: 'mo@made.test', password: 'Made@12345' });
  const noRow = (slug: string) => !!saas.companyBySlug(slug) && !tenant.platform(() => dbm.get('SELECT 1 FROM company_verification WHERE company_id=?', saas.companyBySlug(slug)!.id));
  ok(noRow('made'), 'a company added by the main administrator needs no verification');
  const appUrl = process.env.APP_URL; process.env.APP_URL = '';
  const eps = C(); await eps.get('/register');
  await eps.post('/register', { company: 'Epsilon', slug: 'epsilon', name: 'Ed', email: 'ed@eps.test', password: 'Eps@123456' });
  ok(noRow('epsilon') && (await eps.get('/staff/new')).status === 200, 'without APP_URL sign-up needs no verification');
  r = await C().get('/forgot'); ok(/contact the <b>Administration/.test(r.t), 'and the forgot page points to Administration');
  process.env.APP_URL = appUrl;

  // ---------- main administrator password reset
  resetLimits(); age();
  const po = C(); await po.get('/platform/forgot');
  const unknown = await po.post('/platform/forgot', { email: 'nobody@platform.test' });
  const before2 = mails.length;
  const known = await po.post('/platform/forgot', { email: 'root@platform.test' }); await settle();
  ok(known.status === 200 && known.t === unknown.t && mails.length === before2 + 1, 'the same reply for any address; only the real one gets a link');
  const rootPath = linkIn('root@platform.test', '/platform/reset');
  ok((await C().get(rootPath.replace('/platform', ''))).status === 400, 'a main administrator link is refused on the company page');
  r = await choose(rootPath, 'Root@Reset123'); ok(r.status === 302 && r.loc === '/platform/login', 'main administrator password reset');
  ok((await root.get('/platform')).loc === '/platform/login', 'their sessions are signed out');
  const root3 = C(); await root3.get('/platform/login');
  ok((await root3.post('/platform/login', { email: 'root@platform.test', password: 'Root@Reset123' })).status === 302, 'and the new password works');
  ok((await C().get(rootPath)).status === 400, 'the link works once');
  ok(!!tenant.platform(() => dbm.get("SELECT 1 FROM audit_logs WHERE action='platform_password_reset'")), 'and the reset is audited');

  // ---------- leave and attendance notifications (the job takes the time as an argument)
  const person = (name: string, role: 'admin' | 'director' | 'staff', email: string, doj = '2020-01-01') =>
    dbm.createEmployeeWithUser({ name, email, role, password: 'Pass@12345', doj, mustChange: 0 });
  const newCo = (slug: string, paid: string) => {
    const co = saas.createCompany({ company: slug, slug, name: 'Boss', email: `boss@${slug}.test`, password: 'Pass@12345' });
    tenant.platform(() => dbm.run('UPDATE companies SET paid_until=? WHERE id=?', paid, co.id));
    inCo(slug, () => { dbm.run('UPDATE employees SET track_attendance=0'); dbm.setSetting('office_start', '10:00'); dbm.setSetting('office_end', '18:00'); dbm.setSetting('grace_minutes', '15'); dbm.setSetting('working_days', '1,2,3,4,5'); });
    return co;
  };
  newCo('zeta', '2099-12-31'); newCo('eta', '2099-12-31'); newCo('theta', '2029-01-01'); newCo('omega', '2099-12-31');
  tenant.platform(() => dbm.run("UPDATE companies SET status='suspended' WHERE slug='omega'"));
  const uid = (slug: string, email: string) => inCo(slug, () => dbm.get<Cols>('SELECT u.id FROM users u JOIN employees e ON e.id=u.employee_id WHERE e.email=?', email)!.id);
  const empOf = (email: string) => inCo('zeta', () => dbm.get<Cols>('SELECT id FROM employees WHERE email=?', email)!.id);
  inCo('zeta', () => {
    for (const n of ['amy', 'ben', 'cal', 'dot', 'gone']) person(n, 'staff', `${n}@zeta.test`);
    person('new', 'staff', 'new@zeta.test', '2030-06-01');
    person('dir', 'director', 'dir@zeta.test');
    dbm.run("UPDATE employees SET track_attendance=0 WHERE email='dir@zeta.test'");
    dbm.run("UPDATE users SET status='inactive' WHERE employee_id=?", empOf('gone@zeta.test'));
  });
  inCo('eta', () => person('eve', 'staff', 'eve@eta.test'));
  inCo('theta', () => person('tom', 'staff', 'tom@theta.test'));
  inCo('omega', () => person('oz', 'staff', 'oz@omega.test'));
  // sigma is on the Free plan with 6 active accounts, one more than it allows
  const sigma = newCo('sigma', '2000-01-01');
  tenant.platform(() => dbm.run("UPDATE companies SET trial_ends='2000-01-01' WHERE id=?", sigma.id));
  inCo('sigma', () => {
    for (const n of ['s1', 's2', 's3', 's4', 's5']) person(n, 'staff', `${n}@sigma.test`);
    dbm.run("INSERT INTO attendance(employee_id,date,check_in,late) SELECT id,'2030-03-03','09:55:00',0 FROM employees WHERE email='s1@sigma.test'");
  });
  const notes = (slug: string, email: string, title: string) => inCo(slug, () => dbm.get<Cols>('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND title LIKE ?', uid(slug, email), title)!.c);
  const at = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
  const NOT_MARKED = 'Attendance not marked', NO_OUT = 'Check-out missing', DIGEST = 'Attendance today', HOL = 'Holiday tomorrow%';
  // 2030-03-04 is a Monday. Ben came late, Cal is on leave, Dot came on time but forgot to check out the day before.
  inCo('zeta', () => {
    const add = (email: string, date: string, cin: string, cout: string | null, late: number) => dbm.run('INSERT INTO attendance(employee_id,date,check_in,check_out,late) VALUES(?,?,?,?,?)', empOf(email), date, cin, cout, late);
    add('ben@zeta.test', '2030-03-04', '10:40:00', null, 1);
    add('dot@zeta.test', '2030-03-04', '09:55:00', null, 0);
    add('dot@zeta.test', '2030-03-03', '09:55:00', null, 0);
    add('amy@zeta.test', '2030-03-01', '09:55:00', null, 0); // older: never chased
    dbm.run("INSERT INTO leave_applications(employee_id,leave_type_id,from_date,to_date,days,reason,status) VALUES(?,1,'2030-03-04','2030-03-05',2,'trip','approved')", empOf('cal@zeta.test'));
  });
  await reminders.tick(at('2030-03-04', '09:00'));
  ok(notes('zeta', 'amy@zeta.test', NOT_MARKED) + notes('zeta', 'dot@zeta.test', NO_OUT) === 0, 'nothing is sent before office start');
  await reminders.tick(at('2030-03-04', '10:30'));
  ok(notes('zeta', 'dot@zeta.test', NO_OUT) === 1 && notes('zeta', 'amy@zeta.test', NO_OUT) === 0, "yesterday's missed check-out is chased the next morning, older days are not");
  ok(notes('zeta', 'amy@zeta.test', NOT_MARKED) === 0, 'no attendance reminder until 30 minutes after the grace period');
  mails.length = 0;
  await reminders.tick(at('2030-03-04', '10:45')); await reminders.tick(at('2030-03-04', '10:45')); await reminders.tick(at('2030-03-04', '12:00'));
  await settle(); await settle();
  ok(notes('zeta', 'amy@zeta.test', NOT_MARKED) === 1 && notes('zeta', 'dot@zeta.test', NO_OUT) === 1 && !mails.some((m) => m.to === 'amy@zeta.test'), 'each reminder is sent once however often the job runs, in the portal and not by email');
  ok(['ben', 'cal', 'dot', 'gone', 'new'].every((n) => notes('zeta', `${n}@zeta.test`, NOT_MARKED) === 0), 'not to people who marked, are on leave, inactive or have not joined yet');
  const digest = inCo('zeta', () => dbm.all<Cols>('SELECT body FROM notifications WHERE title=? AND user_id=?', DIGEST, uid('zeta', 'boss@zeta.test')));
  ok(digest.length === 1 && /Not marked: amy/.test(digest[0]!.body) && /Late: ben/.test(digest[0]!.body) && !/cal|dot|gone|new/.test(digest[0]!.body), 'administrators get one daily list of not-marked and late staff');
  ok(notes('eta', 'eve@eta.test', NOT_MARKED) === 1 && !inCo('eta', () => dbm.get("SELECT 1 FROM notifications WHERE body LIKE '%amy%'")) && notes('theta', 'tom@theta.test', NOT_MARKED) === 1 && notes('omega', 'oz@omega.test', NOT_MARKED) === 0, 'each company is handled on its own; one now on the free plan still gets reminders, a suspended one is skipped');
  ok(inCo('sigma', () => dbm.get<Cols>('SELECT COUNT(*) c FROM notifications WHERE title IN (?,?,?)', NOT_MARKED, NO_OUT, DIGEST)!.c) === 0, 'a free company over the limit gets no attendance reminders, its administrator no daily list');
  const total = () => inCo('zeta', () => dbm.get<Cols>('SELECT COUNT(*) c FROM notifications')!.c);
  let was = total();
  await reminders.tick(at('2030-03-09', '12:00'));
  inCo('zeta', () => dbm.run("INSERT INTO calendar_events(title,type,start_date) VALUES('Founders Day','holiday','2030-03-11')"));
  ok(total() === was, 'no reminders on a weekly off');
  const dept = inCo('zeta', () => { const id = Number(dbm.run("INSERT INTO departments(name) VALUES('Field')").lastInsertRowid); dbm.run('UPDATE employees SET department_id=? WHERE id=?', id, empOf('ben@zeta.test')); return id; });
  inCo('zeta', () => dbm.run("INSERT INTO calendar_events(title,type,start_date,department_id) VALUES('Field Day','holiday','2030-03-13',?)", dept));
  await reminders.tick(at('2030-03-10', '12:00')); await reminders.tick(at('2030-03-10', '12:05'));
  ok(notes('zeta', 'amy@zeta.test', HOL) === 1 && notes('zeta', 'gone@zeta.test', HOL) === 0, 'everyone active is reminded of a holiday once, the day before');
  was = total(); await reminders.tick(at('2030-03-11', '12:00'));
  ok(total() === was, 'no reminders on a holiday');
  await reminders.tick(at('2030-03-12', '10:00'));
  ok(notes('zeta', 'ben@zeta.test', HOL) === 2 && notes('zeta', 'amy@zeta.test', HOL) === 1, "a department holiday reminds that department only");
  was = total(); await reminders.tick(at('2030-03-15', '19:00'));
  ok(total() > was && notes('zeta', 'amy@zeta.test', NOT_MARKED) === 1, 'no "not marked" reminder after office hours, and no backlog of missed days');

  // department holidays and half-day leave are decided per person
  newCo('iota', '2099-12-31');
  const iota = (n: string) => `${n}@iota.test`;
  const today = T.today();
  inCo('iota', () => {
    dbm.setSetting('working_days', '0,1,2,3,4,5,6');
    for (const n of ['ops', 'other', 'first', 'firstlate', 'second']) person(n, 'staff', iota(n));
    const emp = (n: string) => dbm.get<Cols>('SELECT id FROM employees WHERE email=?', iota(n))!.id;
    const opsDept = Number(dbm.run("INSERT INTO departments(name) VALUES('Ops')").lastInsertRowid);
    dbm.run('UPDATE employees SET department_id=? WHERE id=?', opsDept, emp('ops'));
    for (const d of ['2031-03-04', today]) dbm.run("INSERT INTO calendar_events(title,type,start_date,department_id) VALUES('Ops Day','holiday',?,?)", d, opsDept);
    const att = (n: string, date: string, late = 0) => dbm.run('INSERT INTO attendance(employee_id,date,check_in,check_out,late) VALUES(?,?,?,?,?)', emp(n), date, late ? '10:40:00' : '09:55:00', null, late);
    for (const n of ['ops', 'other', 'first']) att(n, '2031-03-03');
    att('firstlate', '2031-03-05', 1); att('second', '2031-03-04');
    const half = (n: string, date: string, h: string) => dbm.run("INSERT INTO leave_applications(employee_id,leave_type_id,from_date,to_date,half_day,days,reason,status) VALUES(?,1,?,?,?,0.5,'half','approved')", emp(n), date, date, h);
    for (const d of ['2031-03-05', today]) { half('first', d, 'first'); half('firstlate', d, 'first'); half('second', d, 'second'); }
  });
  const got = (n: string, title: string) => notes('iota', iota(n), title);
  const digestOn = (date: string) => inCo('iota', () => dbm.get<Cols>('SELECT body FROM notifications WHERE title=? AND link=? AND user_id=?', DIGEST, `/attendance?date=${date}`, uid('iota', 'boss@iota.test'))?.body || '');
  await reminders.tick(at('2031-03-04', '10:45'));
  ok(got('other', NOT_MARKED) === 1 && got('ops', NOT_MARKED) === 0, "one department's holiday does not silence the others");
  ok(got('other', NO_OUT) === 1 && got('ops', NO_OUT) === 0, 'nor their missed check-outs, while the department on holiday is left alone');
  ok(/other/.test(digestOn('2031-03-04')) && !/\bops\b/.test(digestOn('2031-03-04')), 'and the daily list leaves out only those on holiday');
  await reminders.tick(at('2031-03-05', '10:45'));
  ok(got('second', NOT_MARKED) === 1 && got('first', NOT_MARKED) === 1, 'second-half leave is still reminded in the morning, first-half leave is not');
  ok(/second/.test(digestOn('2031-03-05')) && !/first/.test(digestOn('2031-03-05')), 'the daily list has no not-marked or late entry for first-half leave');
  ok(got('second', NO_OUT) === 1, "half-day leave today does not stop yesterday's check-out notice");
  const lateOf = (n: string) => { inCo('iota', () => reminders.lateCheckIn(uid('iota', iota(n)), dbm.get<Cols>('SELECT id FROM employees WHERE email=?', iota(n))!.id, '11:00:00')); return got(n, 'Late check-in'); };
  ok(lateOf('other') === 1 && lateOf('ops') === 0, "a late check-in is noticed unless it is that person's holiday");
  ok(lateOf('second') === 1 && lateOf('first') === 0, 'and unless the morning is on leave');

  // applying for leave
  const amy = C(); await amy.login('zeta', 'amy@zeta.test', 'Pass@12345');
  await amy.get('/leave/apply');
  const nextMonday = T.addDays(T.today(), 7 + ((8 - T.dow(T.today())) % 7));
  r = await amy.post('/leave/apply', { leave_type_id: '1', from_date: nextMonday, to_date: nextMonday, reason: 'Family' });
  ok(r.status === 302 && notes('zeta', 'amy@zeta.test', 'Leave applied') === 1 && notes('zeta', 'amy@zeta.test', 'New leave application') === 0, 'the applicant gets a confirmation');
  ok(notes('zeta', 'boss@zeta.test', 'New leave application') === 1 && notes('zeta', 'dir@zeta.test', 'New leave application') === 1, 'approvers and administrators are each told once');

  // late check-in: the first one of the day only
  inCo('zeta', () => { dbm.setSetting('office_start', '00:00'); dbm.setSetting('grace_minutes', '0'); dbm.setSetting('working_days', '0,1,2,3,4,5,6'); dbm.setSetting('location_check', '0'); dbm.setSetting('min_checkout_minutes', '0.0001'); });
  const nowT = T.nowTime; T.nowTime = () => '11:00:00';
  inCo('zeta', () => qr.startSession('both', 1));
  const punch = () => amy.get('/a/zeta.' + inCo('zeta', () => qr.currentToken(qr.activeSession()!).token));
  r = await punch(); ok(/Checked in \(late\)/.test(r.t) && notes('zeta', 'amy@zeta.test', 'Late check-in') === 1, 'a late first check-in is told to that person at once');
  T.nowTime = () => '12:00:00'; await punch(); T.nowTime = () => '13:00:00'; r = await punch(); T.nowTime = nowT;
  ok(/Checked in/.test(r.t) && notes('zeta', 'amy@zeta.test', 'Late check-in') === 1 && notes('zeta', 'boss@zeta.test', 'Late check-in') === 0, 'not for later check-ins, and not to administrators');
  await settle();

  // ---------- reminders and holiday notices follow each person's own schedule
  newCo('lambda', '2099-12-31');
  const lam = (n: string) => `${n}@lambda.test`;
  const lamId = (n: string) => inCo('lambda', () => dbm.get<Cols>('SELECT id FROM employees WHERE email=?', lam(n))!.id);
  inCo('lambda', () => {
    for (const n of ['early', 'usual', 'noon']) person(n, 'staff', lam(n));
    const set = (n: string, start: string, end: string, days: string) => dbm.run('INSERT INTO employee_schedules(employee_id,effective_from,start_time,end_time,working_days) VALUES(?,?,?,?,?)', lamId(n), '2030-01-01', start, end, days);
    set('early', '08:00', '16:00', '1,2,3,4,5,6'); set('noon', '14:00', '22:00', '1,2,3,4,5');
  });
  const lamGot = (n: string, title: string) => notes('lambda', lam(n), title);
  const lamList = () => inCo('lambda', () => dbm.all<Cols>('SELECT body FROM notifications WHERE title=? AND link=? AND user_id=?', DIGEST, '/attendance?date=2030-03-04', uid('lambda', 'boss@lambda.test')));
  await reminders.tick(at('2030-03-04', '08:50'));
  ok(lamGot('early', NOT_MARKED) === 1 && lamGot('usual', NOT_MARKED) === 0 && lamGot('noon', NOT_MARKED) === 0, 'not-marked is timed from each person\'s own start');
  await reminders.tick(at('2030-03-04', '10:50'));
  ok(lamGot('usual', NOT_MARKED) === 1 && lamGot('noon', NOT_MARKED) === 0 && lamList().length === 0, 'and the daily list waits until everyone expected is due');
  await reminders.tick(at('2030-03-04', '14:50')); await reminders.tick(at('2030-03-04', '15:00'));
  ok(lamGot('noon', NOT_MARKED) === 1 && lamList().length === 1 && /early/.test(lamList()[0]!.body) && /noon/.test(lamList()[0]!.body), 'then one list names them all');
  inCo('lambda', () => dbm.run("INSERT INTO attendance(employee_id,date,check_in) VALUES(?, '2030-03-05', '08:00:00')", lamId('early')));
  await reminders.tick(at('2030-03-06', '07:00'));
  ok(lamGot('early', NO_OUT) === 0, 'a missed check-out waits for that person\'s own start');
  await reminders.tick(at('2030-03-06', '08:00'));
  ok(lamGot('early', NO_OUT) === 1, 'and is then chased');
  await reminders.tick(at('2030-03-09', '23:00'));
  ok(lamGot('early', NOT_MARKED) === 1 && lamGot('usual', NOT_MARKED) === 1, 'after their hours nothing is sent');
  await reminders.tick(at('2030-03-16', '09:00'));
  ok(lamGot('early', NOT_MARKED) === 2 && lamGot('usual', NOT_MARKED) === 1 && lamGot('noon', NOT_MARKED) === 1, 'a Saturday is a working day only for the person whose schedule says so');
  inCo('lambda', () => dbm.run("INSERT INTO calendar_events(title,type,start_date) VALUES('Founders','holiday','2030-03-19')"));
  await reminders.tick(at('2030-03-18', '09:00'));
  ok(lamGot('early', HOL) === 1 && lamGot('usual', HOL) === 0 && lamGot('noon', HOL) === 0, 'holiday notices go out at each person\'s start');
  await reminders.tick(at('2030-03-18', '14:30'));
  ok(lamGot('early', HOL) === 1 && lamGot('usual', HOL) === 1 && lamGot('noon', HOL) === 1, 'once each');
  inCo('lambda', () => dbm.run('UPDATE employee_schedules SET working_days=?, effective_from=? WHERE employee_id=?', String((T.dow(T.today()) + 1) % 7), T.today(), lamId('early')));
  inCo('lambda', () => reminders.lateCheckIn(uid('lambda', lam('early')), lamId('early'), '11:00:00'));
  ok(lamGot('early', 'Late check-in') === 0, 'no late notice on that person\'s day off');

  // schedules and Employee IDs stay inside their company
  const lamBoss = C(); await lamBoss.login('lambda', 'boss@lambda.test', 'Pass@12345');
  await lamBoss.get('/staff');
  const count = (slug: string) => inCo(slug, () => dbm.get<Cols>('SELECT COUNT(*) c FROM employee_schedules')!.c);
  const zetaBefore = count('zeta');
  await lamBoss.post(`/staff/${lamId('usual')}/schedule`, { effective_from: T.today(), start_time: '07:00', end_time: '15:00', days_mode: 'default' });
  ok(count('lambda') === 3 && count('zeta') === zetaBefore, "a schedule is written to that company's database only");
  const zetaCode = inCo('zeta', () => dbm.get<{ emp_code: string }>('SELECT emp_code FROM employees WHERE email=?', 'amy@zeta.test')!.emp_code);
  r = await lamBoss.post(`/staff/${lamId('usual')}`, { name: 'usual', email: lam('usual'), role: 'staff', emp_code: zetaCode });
  ok(r.status === 302 && inCo('lambda', () => !!dbm.get('SELECT 1 FROM employees WHERE emp_code=?', zetaCode)), 'two companies may use the same Employee ID');

  // ---------- main administrators: more of them, sign-in code, own email address
  await settle(); resetLimits(); age();
  const boss = root3;
  const lastMail = (to: string) => mails.filter((m) => m.to === to).pop()?.text || '';
  const mailedPassword = (to: string) => /Temporary password: (\S+)/.exec(lastMail(to))?.[1] || '';
  const codeFor = (to: string) => /sign-in code is (\d{6})/.exec(lastMail(to))?.[1] || '';
  const notCode = (code: string) => (code === '000000' ? '111111' : '000000');
  const adminRow = (email: string) => tenant.platform(() => dbm.get<Cols>('SELECT * FROM platform_admins WHERE email=?', email))!;
  const outboxText = () => tenant.platform(() => JSON.stringify(dbm.all('SELECT * FROM email_outbox')));
  const audited = (action: string) => !!tenant.platform(() => dbm.get('SELECT 1 FROM audit_logs WHERE action=?', action));
  const platformLogin = async (email: string, password: string) => { const c = C(); await c.get('/platform/login'); const res = await c.post('/platform/login', { email, password }); return { c, res }; };
  const ageCodes = () => tenant.platform(() => dbm.run('UPDATE platform_login_codes SET created_at=created_at-61000'));
  const clearCodes = () => tenant.platform(() => dbm.run('DELETE FROM platform_login_codes'));

  await boss.get('/platform/admins');
  r = await owner.post('/platform/admins', { name: 'Intruder', email: 'intruder@platform.test' });
  ok(r.status !== 200 && !adminRow('intruder@platform.test'), 'a company administrator cannot add a main administrator');
  ok((await lamBoss.get('/platform/admins')).loc === '/platform/login', 'nor list them');
  const bossCsrf = boss.csrf; boss.csrf = 'x';
  r = await boss.post('/platform/admins', { name: 'Sam', email: 'sam@platform.test' }); ok(r.status === 403 && !adminRow('sam@platform.test'), 'adding one needs the CSRF token');
  boss.csrf = bossCsrf;
  r = await boss.post('/platform/admins', { name: '', email: 'bad' }); ok(r.loc === '/platform/admins' && !adminRow('bad'), 'bad details are refused');
  await boss.post('/platform/admins', { name: 'Sam', email: 'sam@platform.test' });
  const samPw = mailedPassword('sam@platform.test');
  ok(!!adminRow('sam@platform.test') && !!samPw && !outboxText().includes(samPw) && audited('platform_admin_add'), 'a main administrator is added; the temporary password is emailed, not stored');
  r = await boss.get('/platform/admins'); ok(r.status === 200 && r.t.includes(samPw) && /sam@platform\.test/.test(r.t), 'and shown once');
  ok(!(await boss.get('/platform/admins')).t.includes(samPw), 'only once');
  await boss.post('/platform/admins', { name: 'Twin', email: 'SAM@platform.test' });
  ok(tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM platform_admins')!.c) === 2, 'the same address cannot be added twice');

  // the second sign-in step
  process.env.PLATFORM_2FA = '';
  let attempt = await platformLogin('sam@platform.test', samPw);
  const sam = attempt.c;
  let code = codeFor('sam@platform.test');
  ok(attempt.res.status === 302 && attempt.res.loc === '/platform/login/code' && !!code, 'after the password a code is emailed');
  ok(!outboxText().includes(code) && !tenant.platform(() => JSON.stringify([dbm.all('SELECT * FROM platform_login_codes'), dbm.all('SELECT * FROM sessions')])).includes(`"${code}"`), 'the code is not stored');
  ok((await sam.get('/platform')).loc === '/platform/login' && (await sam.get('/platform/admins')).loc === '/platform/login' && (await sam.get('/platform/password')).loc === '/platform/login', 'no access before the code');
  r = await sam.get('/platform/login/code'); ok(r.status === 200 && /s\*\*\*@platform\.test/.test(r.t), 'the code page masks the address');
  const csrfBefore = sam.csrf; sam.csrf = 'x';
  ok((await sam.post('/platform/login/code', { code })).status === 403, 'entering the code needs the CSRF token');
  sam.csrf = csrfBefore;
  ok((await sam.post('/platform/login/code', { code: notCode(code) })).status === 401, 'a wrong code is refused');
  const sidBefore = sam.jar['hr.sid'];
  r = await sam.post('/platform/login/code', { code });
  ok(r.status === 302 && r.loc === '/platform' && sam.jar['hr.sid'] !== sidBefore, 'the right code signs in with a new session');
  ok((await sam.get('/platform')).loc === '/platform/password', 'a new administrator must change the password');
  ok(tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM platform_login_codes WHERE used_at=0')!.c) === 0, 'the code is used up');
  await sam.get('/platform/password');
  await sam.post('/platform/password', { current: samPw, next: 'Sam@123456', confirm: 'Sam@123456' });
  ok((await sam.get('/platform/admins')).status === 200, 'and then manages the console');

  // five tries, then only a new code helps
  attempt = await platformLogin('sam@platform.test', 'Sam@123456');
  const guess = attempt.c; code = codeFor('sam@platform.test');
  await guess.get('/platform/login/code');
  const tries: number[] = [];
  for (let i = 0; i < 5; i++) tries.push((await guess.post('/platform/login/code', { code: notCode(code) })).status);
  r = await guess.post('/platform/login/code', { code });
  ok(tries.every((s) => s === 401) && r.status === 401 && /no longer be used/.test(r.t), 'after five wrong tries the code is dead');
  r = await guess.post('/platform/login/code/resend'); ok(r.status === 429 && /wait a minute/.test(r.t), 'a new code cannot be asked for at once');
  ageCodes();
  const sentBefore = mails.length;
  r = await guess.post('/platform/login/code/resend'); ok(r.status === 200 && mails.length === sentBefore + 1, 'but a minute later');
  const resent2 = codeFor('sam@platform.test');
  r = await guess.post('/platform/login/code', { code: resent2 }); ok(r.status === 302, 'and the new one works');

  // signing in again at once reuses the code; expiry; hourly limit
  clearCodes();
  await platformLogin('sam@platform.test', 'Sam@123456'); code = codeFor('sam@platform.test');
  const count1 = mails.length;
  attempt = await platformLogin('sam@platform.test', 'Sam@123456');
  ok(attempt.res.loc === '/platform/login/code' && mails.length === count1, 'signing in again within a minute sends no second code');
  await attempt.c.get('/platform/login/code');
  tenant.platform(() => dbm.run('UPDATE platform_login_codes SET expires_at=?', Date.now() - 1));
  r = await attempt.c.post('/platform/login/code', { code }); ok(r.status === 401 && /no longer be used/.test(r.t), 'an expired code is refused');
  for (let i = 0; i < 4; i++) { ageCodes(); await platformLogin('sam@platform.test', 'Sam@123456'); }
  ageCodes();
  const count2 = mails.length;
  attempt = await platformLogin('sam@platform.test', 'Sam@123456');
  ok(mails.length === count2, 'no more than five unused codes an hour');
  clearCodes();

  // email trouble: say so, sign nobody in, keep nothing
  mailer.setTransport({ sendMail: async (m) => { throw new Error(`refused: ${String(m.text)}`); } });
  attempt = await platformLogin('sam@platform.test', 'Sam@123456');
  mailer.setTransport({ sendMail: async (m) => { mails.push(m as Mail); } });
  ok(attempt.res.status === 401 && /could not be emailed/.test(attempt.res.t) && /PLATFORM_2FA=0/.test(attempt.res.t), 'a failed send is reported clearly');
  ok((await attempt.c.get('/platform')).loc === '/platform/login' && !/sign-in code is \d/.test(outboxText()), 'nobody is signed in and the code is not in the outbox');
  process.env.PLATFORM_2FA = '0';
  attempt = await platformLogin('sam@platform.test', 'Sam@123456'); ok(attempt.res.loc === '/platform', 'PLATFORM_2FA=0 skips the code');
  process.env.PLATFORM_2FA = '';

  // changing your own email address
  const signIn = async (email: string, password: string) => {
    clearCodes();
    const a = await platformLogin(email, password);
    await a.c.get('/platform/login/code');
    await a.c.post('/platform/login/code', { code: codeFor(email) });
    await a.c.get('/platform/password');
    return a.c;
  };
  const here = await signIn('sam@platform.test', 'Sam@123456');
  const elsewhere = await signIn('sam@platform.test', 'Sam@123456');
  const change = async (email: string, password = 'Sam@123456') => { await here.post('/platform/account/email', { email, password }); await settle(); return (await here.get('/platform/password')).t; };
  age();
  ok(/Current password is incorrect/.test(await change('sam2@platform.test', 'nope')) && !lastMail('sam2@platform.test'), 'changing the address needs the current password');
  ok(/Another main administrator uses/.test(await change('root@platform.test')), 'an address in use is refused');
  ok(/confirmation link was sent/.test(await change('sam2@platform.test')), 'a confirmation link goes to the new address');
  const emailPath = linkIn('sam2@platform.test', '/platform/confirm-email');
  ok(!!emailPath && /sam2@platform\.test/.test(lastMail('sam@platform.test')) && !!adminRow('sam@platform.test') && outboxClean(), 'the old address is told, nothing changes yet, and the link is not stored');
  const opener = C(); r = await opener.get(emailPath);
  ok(r.status === 200 && r.headers.get('cache-control') === 'no-store' && !!adminRow('sam@platform.test'), 'opening the link changes nothing');
  const openerCsrf = opener.csrf; opener.csrf = 'x';
  ok((await opener.post(emailPath)).status === 403 && !!adminRow('sam@platform.test'), 'confirming needs the CSRF token');
  opener.csrf = openerCsrf;
  ok((await C().get(emailPath.replace('/platform/confirm-email', '/platform/reset'))).status === 400, 'it is not a password reset link');
  r = await opener.post(emailPath); await settle();
  ok(r.status === 200 && !!adminRow('sam2@platform.test') && !adminRow('sam@platform.test') && audited('platform_email_change'), 'confirming changes the address');
  ok((await here.get('/platform')).loc === '/platform/login' && (await elsewhere.get('/platform')).loc === '/platform/login', 'sessions elsewhere are signed out');
  ok(/no longer signs in/.test(lastMail('sam@platform.test')) && (await opener.post(emailPath)).status === 400, 'the old address is told and the link works once');
  ok((await platformLogin('sam@platform.test', 'Sam@123456')).res.status === 401, 'the old address no longer signs in');
  const mine = await signIn('sam2@platform.test', 'Sam@123456');
  age(); await mine.post('/platform/account/email', { email: 'sam3@platform.test', password: 'Sam@123456' }); await settle();
  const stale = linkIn('sam3@platform.test', '/platform/confirm-email');
  await mine.post('/platform/password', { current: 'Sam@123456', next: 'Sam@654321', confirm: 'Sam@654321' });
  ok(!!stale && (await C().get(stale)).status === 400, 'a password change voids a waiting email link');
  age(); await mine.get('/platform/password'); await mine.post('/platform/account/email', { email: 'sam3@platform.test', password: 'Sam@654321' }); await settle();
  const own = linkIn('sam3@platform.test', '/platform/confirm-email');
  await mine.get(own); await mine.post(own);
  ok(!!adminRow('sam3@platform.test') && (await mine.get('/platform')).status === 200, 'confirming from a signed-in browser keeps that session');

  // disable, enable, reset
  process.env.PLATFORM_2FA = '0';
  const boss2 = (await platformLogin('root@platform.test', 'Root@Reset123')).c;
  await boss2.get('/platform/admins');
  const samAdmin = adminRow('sam3@platform.test').id, rootAdmin = adminRow('root@platform.test').id;
  const setStatus = async (c: Client, id: number, status: string) => { await c.post(`/platform/admins/${id}/status`, { status }); return (await c.get('/platform/admins')).t; };
  const disabled = (id: number) => !!tenant.platform(() => dbm.get('SELECT 1 FROM platform_admin_disabled WHERE admin_id=?', id));
  ok(/cannot disable your own/.test(await setStatus(boss2, rootAdmin, 'disabled')) && !disabled(rootAdmin), 'you cannot disable yourself, even as the only other one');
  await setStatus(boss2, samAdmin, 'gone'); ok(!disabled(samAdmin), 'unknown status values are ignored');
  await mine.get('/platform/companies/new'); await mine.get(`/platform/companies/${acmeId}`);
  await mine.post(`/platform/companies/${acmeId}/support`, { to: 'staff' });
  ok((await mine.get('/staff')).status === 200, 'second main administrator is in support mode');
  age(); resetLimits(); await C().get('/platform/forgot');
  const asker = C(); await asker.get('/platform/forgot'); await asker.post('/platform/forgot', { email: 'sam3@platform.test' }); await settle();
  const resetBefore = linkIn('sam3@platform.test', '/platform/reset');
  process.env.PLATFORM_2FA = '';
  clearCodes();
  const half = (await platformLogin('sam3@platform.test', 'Sam@654321')).c;
  const halfCode = codeFor('sam3@platform.test');
  await half.get('/platform/login/code');
  await setStatus(boss2, samAdmin, 'disabled');
  ok(disabled(samAdmin) && audited('platform_admin_disable'), 'another main administrator can be disabled');
  ok((await mine.get('/platform')).loc === '/platform/login' && (await mine.get('/staff')).loc === '/login', 'which ends their sessions, support mode included');
  r = await half.post('/platform/login/code', { code: halfCode }); ok(r.loc === '/platform/login' && (await half.get('/platform')).loc === '/platform/login', 'and a half-finished sign-in');
  attempt = await platformLogin('sam3@platform.test', 'Sam@654321'); ok(attempt.res.status === 401 && /disabled/.test(attempt.res.t), 'and blocks signing in');
  age(); resetLimits();
  const count3 = mails.length;
  await asker.get('/platform/forgot'); await asker.post('/platform/forgot', { email: 'sam3@platform.test' }); await settle();
  ok(mails.length === count3 && !!resetBefore && (await C().get(resetBefore)).status === 400, 'and password reset, old links included');
  ok(/disabled/.test(await setStatus(boss2, samAdmin, 'disabled')) && !disabled(rootAdmin), 'the last active administrator stays');
  await boss2.post(`/platform/admins/${samAdmin}/reset`);
  ok(/Enable the account/.test((await boss2.get('/platform/admins')).t), 'a disabled account is not reset');
  await setStatus(boss2, samAdmin, 'active');
  ok(!disabled(samAdmin) && audited('platform_admin_enable'), 'enabled again');
  process.env.PLATFORM_2FA = '0';
  const again = (await platformLogin('sam3@platform.test', 'Sam@654321')).c;
  ok((await again.get('/platform')).status === 200, 'and can sign in');
  await boss2.post(`/platform/admins/${samAdmin}/reset`);
  const newPw = mailedPassword('sam3@platform.test');
  ok(!!newPw && !outboxText().includes(newPw) && (await again.get('/platform')).loc === '/platform/login' && audited('platform_admin_reset'), 'a password reset signs them out and emails a temporary password');
  attempt = await platformLogin('sam3@platform.test', newPw); ok((await attempt.c.get('/platform')).loc === '/platform/password', 'which must be changed at sign-in');
  await boss2.post(`/platform/admins/${rootAdmin}/reset`);
  ok((await boss2.get('/platform')).status === 200, 'your own password is not reset from the list');

  // ---------- the scheduled job for hosts without timers
  newCo('sched', T.addDays(T.today(), 2));
  tenant.platform(() => dbm.run("UPDATE companies SET trial_ends='2000-01-01' WHERE slug='sched'"));
  inCo('sched', () => {
    dbm.setSetting('office_start', '00:00');
    dbm.run("INSERT INTO calendar_events(title,type,start_date) VALUES('Cron Day','holiday',?)", T.addDays(T.today(), 1));
  });
  await settle();
  const call = async (auth?: string, method = 'POST') => {
    const res = await fetch(base + '/cron/tick', { method, redirect: 'manual', headers: auth === undefined ? {} : { Authorization: auth } });
    return { status: res.status, t: await res.text(), cookies: res.headers.getSetCookie() };
  };
  const cronSecret = 'cron-secret-for-tests-0123';
  const told = () => notes('sched', 'boss@sched.test', HOL);
  const renewals = () => mails.filter((m) => m.to === 'boss@sched.test' && /subscription ends/.test(m.subject)).length;
  const sessions = () => tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM sessions')!.c);
  const sessionsBefore = sessions();
  ok((await call(`Bearer ${cronSecret}`)).status === 404 && (await call('Bearer ')).status === 404, 'without CRON_SECRET there is no such page');
  process.env.CRON_SECRET = 'short';
  ok((await call('Bearer short')).status === 404, 'a short secret is not accepted');
  process.env.CRON_SECRET = cronSecret;
  const refused = [await call(), await call('Bearer wrong-secret-0123456789'), await call(cronSecret), await call(`Bearer ${cronSecret}x`)];
  ok(refused.every((x) => x.status === 401) && told() === 0 && renewals() === 0, 'a missing or wrong secret is refused and nothing runs');
  ok((await call(`Bearer ${cronSecret}`, 'GET')).status === 404, 'only POST runs it');
  mails.length = 0;
  const [one, two] = await Promise.all([call(`Bearer ${cronSecret}`), call(`Bearer ${cronSecret}`)]);
  ok(one!.status === 200 && two!.status === 200 && one!.t === '{"ok":true}' && two!.t === '{"ok":true}', 'the right secret runs it and the reply names no company');
  ok(told() === 1 && renewals() === 0, 'two calls at once send each reminder once, and no renewal email');
  ok(!mails.some((m) => m.to === 'boss@sched.test') && tenant.platform(() => dbm.get<Cols>("SELECT COUNT(*) c FROM email_outbox WHERE status IN ('queued','sending')")!.c) === 0, 'holiday notices are not emailed, and nothing is left waiting');
  ok((await call(`Bearer ${cronSecret}`)).status === 200 && told() === 1 && renewals() === 0, 'calling again repeats nothing');
  ok([...refused, one!, two!].every((x) => !x.cookies.length) && sessions() === sessionsBefore, 'no session or cookie is made');
  const partly = await reminders.tick(new Date(), Date.now() - 1);
  ok(partly === false && (await reminders.tick(new Date())) === true, 'a pass that runs out of time says so, and the next one finishes');
  process.env.CRON_SECRET = '';
  mails.length = 0;

  {
  // ---------- email is only for new announcements and approved leave
  await settle(); mails.length = 0;
  newCo('mu', '2099-12-31');
  inCo('mu', () => person('mia', 'staff', 'mia@mu.test'));
  const muId = saas.companyBySlug('mu')!.id;
  const boss3 = (await platformLogin('root@platform.test', 'Root@Reset123')).c;
  await boss3.get('/platform/admins');
  const muBoss = C(); await muBoss.login('mu', 'boss@mu.test', 'Pass@12345');
  const mia = C(); await mia.login('mu', 'mia@mu.test', 'Pass@12345');
  const inbox = (to: string) => mails.filter((m) => m.to === to).length;
  await boss3.post(`/platform/companies/${muId}/status`, { status: 'suspended' });
  await boss3.post(`/platform/companies/${muId}/status`, { status: 'active' });
  const plan = tenant.platform(() => dbm.get<Cols>("SELECT id FROM plans WHERE name='Business'")!.id);
  await boss3.post(`/platform/companies/${muId}/payment`, { plan_id: String(plan), months: '1', amount: '2999' });
  await settle(); await settle();
  ok(inbox('boss@mu.test') === 0, 'suspension, reactivation and payments send no email');
  await mia.get('/leave/apply');
  const leaveDay = T.addDays(T.today(), 7 + ((8 - T.dow(T.today())) % 7));
  r = await mia.post('/leave/apply', { leave_type_id: '1', from_date: leaveDay, to_date: leaveDay, reason: 'Trip' });
  const leaveId = r.loc!.split('/').pop()!;
  await settle(); await settle();
  ok(mails.length === 0, 'applying for leave sends no email');
  await muBoss.get('/leave/approvals');
  await muBoss.post(`/leave/${leaveId}/action`, { action: 'approve' });
  await settle(); await settle();
  ok(inbox('mia@mu.test') === 1 && mails.length === 1 && /Leave approved/.test(mails[0]!.subject), 'approved leave is emailed to the applicant only');

  // ---------- asking for a plan, approved by hand
  const payments = () => tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM payments WHERE company_id=?', muId)!.c);
  const company = () => saas.companyById(muId)!;
  const waiting = () => tenant.platform(() => dbm.get<Cols>("SELECT id FROM plan_requests WHERE company_id=? AND status='pending'", muId));
  await boss3.post('/platform/contact', { sales_name: 'Priya', sales_email: 'sales@platform.test', sales_phone: '+91 90000 00000' });
  r = await C().get('/'); ok(r.status === 200 && /sales@platform\.test/.test(r.t), 'visitors see the contact address set by the main administrator');
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2000-01-01', trial_ends='2000-01-01' WHERE id=?", muId));
  r = await muBoss.get('/billing'); ok(r.status === 200, 'a lapsed company opens its subscription page');
  r = await mia.post('/billing/request', { plan_id: String(plan), months: '1' }); ok(!waiting(), 'staff cannot ask for a plan');
  const muCsrf = muBoss.csrf; muBoss.csrf = 'x';
  ok((await muBoss.post('/billing/request', { plan_id: String(plan), months: '1' })).status === 403 && !waiting(), 'asking needs the CSRF token');
  muBoss.csrf = muCsrf;
  await muBoss.post('/billing/request', { plan_id: '99999', months: '1' });
  await muBoss.post('/billing/request', { plan_id: String(plan), months: '99' });
  ok(!waiting(), 'unknown plans and silly months are refused');
  // Business is sold monthly only until it is given other prices.
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'quarterly' });
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'annual' });
  ok(!waiting(), 'a period the plan does not offer is refused');
  const price = (more: Record<string, string>) => boss3.post(`/platform/plans/${plan}`, { name: 'Business', max_staff: '100', price_month: '2999', active: '1', ...more });
  await boss3.get('/platform/plans');
  await price({ price_quarter: '-1', price_year: '30000' });
  ok(saas.planById(plan)!.price_year === null, 'an impossible price is refused');
  await price({ price_quarter: '8000', price_year: '30000' });
  ok(saas.planById(plan)!.price_quarter === 8000 && saas.planById(plan)!.price_year === 30000, 'a plan holds three prices');
  await price({});
  ok(saas.planById(plan)!.price_year === 30000, 'a form without the price fields keeps them');
  ok(saas.planCards().find((p) => p.id === plan)!.periods.map((p) => `${p.key}:${p.months}:${p.price}`).join() === 'monthly:1:2999,quarterly:3:8000,annual:12:30000', 'the plan card lists what it is sold for');
  ok(!!tenant.platform(() => dbm.get("SELECT 1 FROM audit_logs WHERE action='plan_save' AND details LIKE '%30000%'")), 'the prices are audited');
  await muBoss.get('/billing');
  await muBoss.post('/billing/request', { plan_id: String(plan), months: '2' });
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'weekly' });
  ok(!waiting(), 'only monthly, quarterly and annual can be asked for');
  r = await muBoss.post('/billing/request', { plan_id: String(plan), period: 'quarterly', note: 'paid by UPI' });
  ok(r.status === 302 && !!waiting(), 'a lapsed company can ask for a plan');
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'annual' });
  ok(tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM plan_requests WHERE company_id=?', muId)!.c) === 1, 'only one request waits at a time');
  await muBoss.post('/billing/request/cancel');
  ok(!waiting(), 'and it can be cancelled');
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'quarterly' });
  const reqId = waiting()!.id;
  r = await muBoss.post(`/platform/requests/${reqId}/approve`, { months: '2', amount: '1' }); ok(r.loc === '/platform/login' && !!waiting(), 'a company cannot approve its own request');
  r = await boss3.get('/platform/requests'); ok(r.status === 200 && /mu/.test(r.t) && /value="8000"/.test(r.t), 'the main administrator sees the request, with the price of its period');
  tenant.platform(() => dbm.run("UPDATE companies SET status='suspended' WHERE id=?", muId));
  const paidBefore = payments();
  await boss3.post(`/platform/requests/${reqId}/approve`, { months: '2', amount: '5998' });
  ok(payments() === paidBefore && !!waiting(), 'approval takes only a billing period');
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2098-11-30' WHERE id=?", muId));
  await Promise.all([1, 2].map(() => boss3.post(`/platform/requests/${reqId}/approve`, { period: 'quarterly', amount: '8000' })));
  await boss3.post(`/platform/requests/${reqId}/approve`, { period: 'quarterly', amount: '8000' });
  ok(company().paid_until === '2099-02-28', `a quarter moves the paid-until date three months (${company().paid_until})`);
  ok(payments() === paidBefore + 1 && !waiting(), 'approving again never records a second payment');
  ok(company().paid_until! > T.today() && company().status === 'suspended' && company().plan_id === plan, 'the plan is extended and a suspended company stays suspended');
  tenant.platform(() => dbm.run("UPDATE companies SET status='active' WHERE id=?", muId));
  await settle(); await settle();
  ok(mails.length === 1, 'requests and approvals send no email');
  await muBoss.post('/billing/request', { plan_id: String(plan), period: 'monthly' });
  const changedId = waiting()!.id;
  await boss3.get('/platform/requests');
  await boss3.post(`/platform/requests/${changedId}/approve`, { period: 'annual', amount: '25000' });
  ok(tenant.platform(() => dbm.get<{ months: number }>('SELECT months FROM plan_requests WHERE id=?', changedId)!.months) === 12, 'history shows the months that were granted');
  const lastPaid = () => tenant.platform(() => dbm.get<{ months: number; amount: number }>('SELECT months,amount FROM payments WHERE company_id=? ORDER BY id DESC LIMIT 1', muId)!);
  ok(company().paid_until === '2100-02-28' && lastPaid().months === 12 && lastPaid().amount === 25000, 'a year moves it twelve months, and the amount can be changed');
  await boss3.get(`/platform/companies/${muId}`);
  await boss3.post(`/platform/companies/${muId}/payment`, { plan_id: String(plan), period: 'monthly', amount: '2999' });
  ok(company().paid_until === '2100-03-28' && lastPaid().months === 1, 'a recorded payment takes a period too');
  await price({ price_quarter: '', price_year: '' });
  const count = payments();
  await boss3.post(`/platform/companies/${muId}/payment`, { plan_id: String(plan), period: 'annual', amount: '1' });
  ok(payments() === count && saas.planById(plan)!.price_quarter === null, 'an emptied price withdraws the period');
  for (const [label, amount] of [['an empty', ''], ['a blank', '  '], ['a huge', '1e300'], ['a too large', '1000000001']] as const) {
    const before = payments();
    await boss3.post(`/platform/companies/${muId}/payment`, { plan_id: String(plan), period: 'monthly', amount });
    ok(payments() === before, `a payment with ${label} amount is refused`);
  }
  for (const [label, value] of [['an empty', ''], ['a blank', '  ']] as const) {
    await price({ price_month: value });
    ok(saas.planById(plan)!.price_month === 2999, `${label} monthly price is refused`);
  }
  await price({ price_month: '0' });
  ok(saas.planById(plan)!.price_month === 0, 'a monthly price of 0 typed on purpose is accepted');
  await price({});
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2099-12-31' WHERE id=?", muId));

  // ---------- plan cards and module switches
  const keys = ['attendance', 'leave', 'announcements', 'reports', 'idcards', 'email'];
  const editPlan = async (modules: string[]) => {
    const f = new URLSearchParams({ _csrf: boss3.csrf, name: 'Business', max_staff: '100', price_month: '2999', original_price: '3999', tagline: 'For growing teams', features: 'Priority support', sort_order: '0', active: 'on', has_modules: '1' });
    for (const m of modules) f.append('modules', m);
    return fetch(base + '/platform/plans/' + plan, { method: 'POST', redirect: 'manual', headers: { Cookie: boss3.cookies(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: f.toString() });
  };
  const cheapest = saas.planCards(true).map((p) => p.price_month).sort((a, b) => a - b)[0];
  await editPlan(['leave']);
  const card = saas.planCards().find((p) => p.id === plan)!;
  ok(card.save === 1000 && card.off === 25 && card.modules.join() === 'leave' && card.ticks.includes('Priority support'), 'a plan card carries its discount, modules and features');
  await muBoss.get('/staff');
  for (const p of ['/attendance', '/scan', '/announcements', '/reports', '/idcard', '/Attendance/', '/corrections']) ok((await muBoss.get(p)).status === 403, `module off: ${p} is refused`);
  ok((await muBoss.get('/leave')).status === 200 && (await muBoss.get('/calendar')).status === 200 && (await muBoss.get('/staff')).status === 200, 'what the plan includes, and what is never switched off, stays open');
  ok((await mia.get('/a/mu.sometoken')).status === 403, 'an old QR link is refused');
  mails.length = 0;
  const muLeave = async (days: number) => {
    await mia.get('/leave/apply');
    const d = T.addDays(leaveDay, days);
    const id = (await mia.post('/leave/apply', { leave_type_id: '1', from_date: d, to_date: d, reason: 'Trip' })).loc!.split('/').pop()!;
    await muBoss.get('/leave/approvals');
    await muBoss.post(`/leave/${id}/action`, { action: 'approve' });
    await settle(); await settle();
  };
  await muLeave(7);
  ok(mails.length === 0, 'without the email module nothing is emailed');
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until=NULL, trial_ends='2099-12-31' WHERE id=?", muId));
  ok((await muBoss.get('/attendance')).status === 200, 'a free trial has every module');
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2099-12-31', trial_ends=NULL WHERE id=?", muId));
  await editPlan(keys);
  ok((await muBoss.get('/attendance')).status === 200 && (await muBoss.get('/idcard')).status === 200, 'switching modules back on restores access');
  await editPlan(keys.filter((k) => k !== 'leave'));
  const leaveTypes = () => inCo('mu', () => JSON.stringify(dbm.all('SELECT * FROM leave_types ORDER BY id')));
  const typesBefore = leaveTypes();
  await muBoss.get('/settings');
  const added = await muBoss.post('/settings/leave-types', { name: 'Sneaky', code: 'SN', annual_entitlement: '5' });
  const edited = await muBoss.post('/Settings/Leave-Types/1', { annual_entitlement: '99', active: 'on', apply_now: 'on' });
  ok(added.status === 403 && edited.status === 403 && leaveTypes() === typesBefore, 'with leave off, leave types cannot be added or changed');
  ok((await muBoss.get('/settings')).status === 200, 'and the settings page stays open');
  await editPlan(keys);
  ok(saas.planCards(true).map((p) => p.price_month).sort((a, b) => a - b)[0] === cheapest, 'editing cards leaves prices alone');

  // ---------- exports
  const muEmp = inCo('mu', () => dbm.get<Cols>("SELECT id FROM employees WHERE email='mia@mu.test'")!.id);
  inCo('mu', () => {
    dbm.run('UPDATE employees SET track_attendance=1, name=? WHERE id=?', '=HYPERLINK("x")', muEmp);
    dbm.run("INSERT INTO attendance(employee_id,date,check_in,check_out,total_minutes,remarks) VALUES(?,?,?,?,?,?)", muEmp, '2026-03-02', '10:00:00', '18:00:00', 480, '-5');
  });
  r = await muBoss.get('/attendance/export?from=2026-03-02&to=2026-03-03&format=csv');
  ok(r.status === 200 && r.t.charCodeAt(0) === 0xfeff && r.t.includes('"\'=HYPERLINK(""x"")"') && r.t.includes(',-5'), 'CSV export neutralises formulas and keeps numbers');
  ok((await muBoss.get('/attendance/export?from=2026-03-01&to=2026-05-01&format=csv')).status === 422, 'at most 31 days at a time');
  for (const f of ['xlsx', 'pdf']) { r = await muBoss.get(`/attendance/export?from=2026-03-02&to=2026-03-02&format=${f}`); ok(r.status === 200 && r.buf.length > 500, `attendance ${f} export`); }
  r = await muBoss.get('/attendance/export?from=2026-03-02&to=2026-03-02&format=pdf');
  ok((r.buf.toString('latin1').match(/\/Type \/Page\b/g) || []).length === 1, 'a one-page PDF has no blank second page');
  r = await muBoss.get('/attendance/export?from=2026-03-02&to=2026-03-03&format=xlsx');
  const ranged = new (await import('exceljs')).default.Workbook();
  await ranged.xlsx.load(r.buf as unknown as Parameters<typeof ranged.xlsx.load>[0]);
  ok(ranged.worksheets[0]!.name === 'Attendance', `a range export has a clean sheet tab name (${ranged.worksheets[0]!.name})`);
  r = await mia.get('/attendance/export?from=2026-03-02&to=2026-03-02&format=csv');
  ok(r.status === 200 && !/Boss/.test(r.t) && /HYPERLINK/.test(r.t), 'staff export only their own rows');
  r = await muBoss.get('/reports/daily?date=2026-03-02&format=csv'); ok(r.status === 200 && /text\/csv/.test(r.type), 'reports export CSV too');

  // ---------- attendance import
  const upload = async (c: Client, p: string, csv: string, more: Record<string, string>, name = 'a.csv') => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(more)) fd.append(k, v);
    fd.append('file', new Blob([csv]), name);
    return c.req('POST', `${p}?_csrf=${c.csrf}`, fd);
  };
  const code = inCo('mu', () => dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', muEmp)!.emp_code);
  const HEAD = 'Emp ID,Date (YYYY-MM-DD),Check in (HH:MM),Check out (HH:MM),Status,Remarks\n';
  const rowsIn = () => inCo('mu', () => dbm.get<Cols>('SELECT COUNT(*) c FROM attendance')!.c);
  const day = (d: string) => inCo('mu', () => dbm.get<{ check_in: string; check_out: string; source: string; total_minutes: number }>('SELECT * FROM attendance WHERE employee_id=? AND date=?', muEmp, d));
  await muBoss.get('/attendance/import');
  const good1 = `${HEAD}${code},2026-03-02,09:00,17:00,,\n${code},2026-03-04,9:30,18:00,work from home,"from home, all day"\n`;
  let before = rowsIn();
  r = await upload(muBoss, '/attendance/import', good1, { action: 'check' });
  ok(r.status === 200 && /1 new, 0 replaced, 1 skipped/.test(r.t) && rowsIn() === before, 'checking a file writes nothing');
  r = await upload(muBoss, '/attendance/import', `${HEAD}${code},2026-03-05,09:00,17:00,,\nNOPE-1,2026-03-05,09:00,,,\n${code},2999-01-01,09:00,,,\n${code},2026-03-06,25:00,,Sick,\n${code},2026-03-05,10:00,,,\n`, { action: 'import' });
  ok(r.status === 422 && /Row 3: Unknown/.test(r.t) && /future/.test(r.t) && /Status must be/.test(r.t) && /Same person and date as row 2/.test(r.t) && rowsIn() === before, 'one bad row imports nothing');
  r = await upload(muBoss, '/attendance/import', good1, { action: 'import' });
  ok(r.status === 200 && rowsIn() === before + 1 && day('2026-03-04')!.source === 'import' && day('2026-03-04')!.total_minutes === 510 && day('2026-03-02')!.check_in === '10:00:00', 'import adds new days and leaves existing ones');
  r = await upload(muBoss, '/attendance/import', good1, { action: 'import', overwrite: '1' });
  ok(day('2026-03-02')!.check_in === '09:00:00' && rowsIn() === before + 1 && inCo('mu', () => dbm.get<Cols>('SELECT COUNT(*) c FROM attendance_punches WHERE employee_id=?', muEmp)!.c) === 2, 'overwrite replaces the day, with one interval');
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('a');
  ws.addRow(HEAD.trim().split(',')); ws.addRow([code, new Date(Date.UTC(2026, 2, 9)), new Date(Date.UTC(1899, 11, 30, 9, 15)), 0.75]);
  const fd = new FormData(); fd.append('action', 'import'); fd.append('file', new Blob([Buffer.from(await wb.xlsx.writeBuffer())]), 'a.xlsx');
  await muBoss.req('POST', `/attendance/import?_csrf=${muBoss.csrf}`, fd);
  ok(day('2026-03-09')?.check_in === '09:15:00' && day('2026-03-09')?.check_out === '18:00:00', 'Excel date and time cells are read');
  before = rowsIn();
  ok((await upload(mia, '/attendance/import', good1, { action: 'import' })).status === 403, 'staff cannot import');
  await lamBoss.get('/attendance/import');
  r = await upload(lamBoss, '/attendance/import', `${HEAD}ZZZ-0001,2026-03-11,09:00,,,\n`, { action: 'import' });
  ok(r.status === 422 && rowsIn() === before, "an import only reaches its own company's people");
  ok((await muBoss.get('/attendance/import/template?format=xlsx')).status === 200 && /Emp ID/.test((await muBoss.get('/attendance/import/template?format=csv')).t), 'templates download');
  ok(!!inCo('mu', () => dbm.get("SELECT 1 FROM audit_logs WHERE action='attendance_import'")), 'the import is audited');

  // ---------- dashboard, finance, users
  for (const p of ['/platform/dashboard', '/platform/finance', '/platform/finance/import', '/platform/users', '/platform/requests']) {
    ok((await muBoss.get(p)).loc === '/platform/login' && (await C().get(p)).loc === '/platform/login' && (await boss3.get(p)).status === 200, `${p} is for the main administrator only`);
  }
  ok((await muBoss.get('/platform/finance/export?format=csv')).loc === '/platform/login', 'so is the finance export');
  const sum = () => tenant.platform(() => dbm.get<{ s: number }>('SELECT SUM(amount) s FROM payments')!.s);
  r = await boss3.get('/platform/finance'); ok(r.t.includes(`<b>₹${sum().toLocaleString('en-IN')}</b>`), 'the finance total is the sum of payments');
  for (const s of ['ledger', 'period', 'company', 'plan']) for (const f of ['csv', 'xlsx', 'pdf']) { r = await boss3.get(`/platform/finance/export?statement=${s}&format=${f}&group=quarter`); ok(r.status === 200 && r.buf.length > 40, `finance ${s} ${f}`); }
  r = await boss3.get(`/platform/finance/export?format=csv&company=${muId}&sort=amount;DROP&dir=x`); ok(r.status === 200 && /mu/.test(r.t) && !/Acme/.test(r.t), 'filters apply to the export, and sorting is from a fixed list');
  r = await boss3.get('/platform/users?q=mia%40mu'); ok(/mia@mu\.test/.test(r.t) && !/sara@acme/.test(r.t), 'users can be searched across companies');

  // ---------- finance import and undo
  const MONEY = 'Company code,Plan,Date (YYYY-MM-DD),Months,Amount (INR),Note\n';
  const state = () => JSON.stringify(company());
  const companyBefore = state();
  const payBefore = payments(), totalBefore = sum();
  await boss3.get('/platform/finance/import');
  r = await upload(boss3, '/platform/finance/import', `${MONEY}mu,Business,2025-01-10,1,2999,old\nnobody,Business,2025-01-10,1,1,\nmu,Nothing,2025-01-10,1,1,\n`, { action: 'import' });
  ok(r.status === 422 && /Unknown company/.test(r.t) && /Unknown plan/.test(r.t) && payments() === payBefore, 'one bad payment row imports nothing');
  for (const [months, amount] of [['0x10', '1'], ['1e1', '1'], ['1.0', '1'], ['1', '0x10'], ['1', '1e3'], ['1', '+5']]) {
    r = await upload(boss3, '/platform/finance/import', `${MONEY}mu,Business,2025-01-10,${months},${amount},\n`, { action: 'import' });
    ok(r.status === 422 && payments() === payBefore, `payment import refuses months ${months}, amount ${amount}`);
  }
  const pays = `${MONEY}mu,Business,2025-01-10,1,"2,999",old\nmu,business,2025-01-10,1,2999,again\n`;
  r = await upload(boss3, '/platform/finance/import', pays, { action: 'check' }); ok(/duplicate/.test(r.t) && payments() === payBefore, 'the check flags duplicates and writes nothing');
  await upload(boss3, '/platform/finance/import', pays, { action: 'import' });
  ok(payments() === payBefore + 2 && state() === companyBefore, 'imported history changes no company');
  const batch = tenant.platform(() => dbm.get<Cols>('SELECT MAX(id) id FROM payment_import_batches')!.id);
  await boss3.post(`/platform/finance/import/${batch}/undo`);
  await boss3.post(`/platform/finance/import/${batch}/undo`);
  ok(payments() === payBefore && sum() === totalBefore, 'undo removes exactly that batch');
  ok(!!tenant.platform(() => dbm.get("SELECT 1 FROM audit_logs WHERE action='finance_import_undo'")), 'and is audited');
  // ---------- sign-outs: each company keeps its own, the platform keeps the main administrator's
  const entries = (slug: string) => inCo(slug, () => dbm.get<Cols>("SELECT COUNT(*) c FROM audit_logs WHERE action IN ('login','logout','platform_logout')")!.c);
  const outs = () => tenant.platform(() => dbm.get<Cols>("SELECT COUNT(*) c FROM audit_logs WHERE action='platform_logout' AND details LIKE '%root@platform.test%'")!.c);
  const helper = (await platformLogin('root@platform.test', 'Root@Reset123')).c;
  await helper.get(`/platform/companies/${muId}`);
  await helper.post(`/platform/companies/${muId}/support`, {});
  await helper.get('/staff');
  let [muBefore, outBefore] = [entries('mu'), outs()];
  await helper.post('/logout');
  await helper.post('/logout');
  ok(entries('mu') === muBefore && outs() === outBefore + 1 && (await helper.get('/staff')).loc === '/login', 'signing out in support mode is recorded for the platform only');
  const owner = (await platformLogin('root@platform.test', 'Root@Reset123')).c;
  await owner.get('/platform');
  outBefore = outs();
  await owner.post('/platform/logout');
  await owner.post('/platform/logout');
  ok(outs() === outBefore + 1, "a main administrator's sign-out is recorded once");
  const lamBefore = entries('lambda');
  muBefore = entries('mu');
  await mia.get('/');
  await mia.post('/logout');
  ok(entries('mu') === muBefore + 1 && entries('lambda') === lamBefore, 'a sign-out is recorded in that company only');
  type SignIns = { rows: { name: string }[] };
  let shown: SignIns | undefined;
  const render = app.response.render;
  app.response.render = function (this: typeof app.response, view: string, options?: object) {
    if (view === 'settings/signins') shown = options as SignIns;
    return (render as (v: string, o?: object) => void).call(this, view, options);
  } as typeof render;
  await muBoss.get('/audit/sign-ins');
  app.response.render = render;
  const own = inCo('mu', () => dbm.all<{ name: string }>('SELECT name FROM employees').map((e) => e.name));
  ok(!!shown && shown.rows.length === own.length && shown.rows.every((x) => own.includes(x.name)), "the sign-ins list holds this company's people only");
  process.env.PLATFORM_2FA = '';
  mails.length = 0;
  }

  await freePlanChecks(base);
  freePlanStartup();

  // ---------- every email has a themed HTML form beside its plain text
  type Html = Mail & { html: string; attachments: { cid: string }[] };
  const htmlOf = (to: string) => mails.filter((m) => m.to === to).pop() as Html;
  const url = 'https://hr.example.test';
  const rendered = emailTemplate.render({
    subject: 'Hi <img src=x onerror=1> & "you"', brand: '<b>Evil & Co</b>', appUrl: url,
    text: `Hello <script>alert(1)</script>,\n\nLogin: a@b.test\nTemporary password: p<4>&ss\n\nYour sign-in code is 012345\n\nSign in: ${url}/login?company=acme\n\nhttps://evil.example/login\n${url}.evil.example/reset?token=x\n${url}/x"onmouseover="y\nSee ${url}/login now`,
  });
  ok(!/<script|<img src=x|<b>Evil|onmouseover="/.test(rendered) && rendered.includes('&#60;script&#62;') && rendered.includes('p&#60;4&#62;&#38;ss') && rendered.includes('&#60;b&#62;Evil &#38; Co'), 'subject, company name and text are escaped');
  const hrefs = [...rendered.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);
  ok(hrefs.every((h) => h === `${url}/login?company=acme` || h === 'tel:+916282268453') && hrefs.length === 3, "only a portal address on its own line becomes a link");
  ok(/>Sign in<\/a>/.test(rendered) && /letter-spacing:8px[^>]*>012345</.test(rendered) && /Developed &amp; Managed By/.test(rendered) && /\+91 62822 68453/.test(rendered), 'button, large code and footer are there');
  ok(!/src="(https?:)?\/\//.test(rendered) && !/<link|<script|url\(/i.test(rendered), 'nothing is loaded from elsewhere');
  resetLimits(); age(); mails.length = 0;
  await C().get('/platform/forgot');
  const mailAsker = C(); await mailAsker.get('/platform/forgot'); await mailAsker.post('/platform/forgot', { email: 'root@platform.test' }); await settle();
  const linkMail = htmlOf('root@platform.test');
  const resetUrl = /(https:\/\/hr\.example\.test\/platform\/reset\?token=[\w-]+)/.exec(linkMail.text)![1]!;
  ok(linkMail.html.includes(`href="${resetUrl}"`) && />Choose a new password<\/a>/.test(linkMail.html) && /AMDG HRMS/.test(linkMail.html), 'a message sent at once has the button, and keeps its plain text');
  ok(linkMail.attachments.length === 1 && linkMail.html.includes(`cid:${linkMail.attachments[0]!.cid}`), 'the logo travels inside the message');
  inCo('acme', () => mailer.send({ to: 'queued@acme.test', subject: 'Queued <one>', text: 'Hello <there>,\n\nA notice.\n' }));
  await settle(); await settle();
  const queuedMail = htmlOf('queued@acme.test');
  ok(queuedMail.text === 'Hello <there>,\n\nA notice.\n' && queuedMail.html.includes('Queued &#60;one&#62;') && queuedMail.html.includes(saas.companyBySlug('acme')!.name), 'a queued message is formatted too, under the company name');

  // ---------- one refused message must not hold up the others (real SMTP client, local stand-in server)
  await settle();
  let smtpMode = '';
  const smtp = net.createServer((sock: Socket) => {
    let inData = false, rcpt = '', buf = '';
    const say = (s: string) => sock.write(s + '\r\n');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) { if (line === '.') { inData = false; say(rcpt.includes('content') ? '554 5.6.0 message refused' : '250 ok'); } continue; }
        if (/^EHLO/i.test(line)) say(smtpMode === 'auth' ? '250-hi\r\n250 AUTH PLAIN' : '250 hi');
        else if (/^AUTH/i.test(line)) say('535 5.7.8 bad login');
        else if (/^MAIL/i.test(line)) say(smtpMode === 'sender' ? '553 5.1.8 sender refused' : '250 ok');
        else if (/^RCPT/i.test(line)) { rcpt = line; say(smtpMode === 'quota' ? '550 5.4.5 Daily user sending limit exceeded' : line.includes('bad') ? '550 5.1.1 no such user' : '250 ok'); }
        else if (/^DATA/i.test(line)) { inData = true; say('354 go'); }
        else if (/^QUIT/i.test(line)) { say('221 bye'); sock.end(); }
        else say('250 ok');
      }
    });
    say('220 test');
  });
  await new Promise<void>((done) => smtp.listen(0, '127.0.0.1', done));
  const smtpAt = (port: number, extra?: { auth: { user: string; pass: string } }) => mailer.setTransport(nodemailer.createTransport({ host: '127.0.0.1', port, ignoreTLS: true, ...extra }));
  const outbox = (...to: string[]) => tenant.platform(() => {
    dbm.run('DELETE FROM email_outbox');
    for (const a of to) dbm.run('INSERT INTO email_outbox(to_addr,subject,body) VALUES(?,?,?)', a, 's', 'secret');
  });
  const row = (a: string) => tenant.platform(() => dbm.get<Cols>('SELECT status,attempts,body FROM email_outbox WHERE to_addr=?', a));
  const tried = (a: string, n: number) => row(a)!.status === 'queued' && row(a)!.attempts === n;

  smtpAt((smtp.address() as AddressInfo).port);
  outbox('bad@x.test', 'one@x.test', 'content@x.test', 'two@x.test');
  let flushed = await mailer.flush();
  ok(flushed.sent === 2 && row('one@x.test')!.status === 'sent' && row('two@x.test')!.status === 'sent', `refused address and refused message do not block the rest (${flushed.sent} sent)`);
  ok(tried('bad@x.test', 1) && tried('content@x.test', 1), 'each refused message is tried once per run and stays queued');
  for (let i = 0; i < 4; i++) await mailer.flush();
  ok(row('bad@x.test')!.status === 'failed' && row('bad@x.test')!.attempts === 5 && row('bad@x.test')!.body === '', 'and is given up after 5 runs, with its text erased');
  outbox(...Array.from({ length: 26 }, (_, i) => `bad${i}@x.test`), 'last@x.test');
  await mailer.flush();
  ok(row('last@x.test')!.status === 'sent' && tried('bad0@x.test', 1), 'more than a batch of refused addresses still does not block');

  const stops = async (label: string) => {
    outbox('one@x.test', 'two@x.test');
    const res = await mailer.flush();
    ok(res.sent === 0 && tried('one@x.test', 1) && tried('two@x.test', 0), `${label}: sending stops at the first message`);
  };
  smtpMode = 'auth'; smtpAt((smtp.address() as AddressInfo).port, { auth: { user: 'u', pass: 'p' } }); await stops('bad login');
  smtpMode = 'sender'; smtpAt((smtp.address() as AddressInfo).port); await stops('sender refused');
  smtpMode = 'quota'; await stops('daily sending limit');
  const closed = (smtp.address() as AddressInfo).port;
  await new Promise((done) => smtp.close(done));
  smtpAt(closed); await stops('no connection');

  await scopeChecks();
  await driverChecks();
  await twoCompaniesAtOnce(base);

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { realError('ERR', e); process.exit(1); }); // console.error may still be captured here

// ---------- the Free plan: where it applies, and its limit on every path that adds an active account
async function freePlanChecks(base: string) {
  const C = () => new Client(base);
  const twoFactor = process.env.PLATFORM_2FA;
  process.env.PLATFORM_2FA = '0';
  const chief = C(); await chief.get('/platform/login');
  await chief.post('/platform/login', { email: 'root@platform.test', password: 'Root@Reset123' });
  await chief.get('/platform');
  const freeId = saas.freePlanId();
  const free = () => saas.planById(freeId)!;
  ok(free()?.name === 'Free' && free().max_staff === 5 && free().price_month === 0, 'there is a Free plan for 5 staff');
  const card = saas.planCards(true).find((p) => p.id === freeId)!;
  ok(card.free && card.modules.length === 6 && saas.signupPlan(undefined)!.price_month > 0, 'it has every module, and a trial does not start on it');

  // a trial, then free
  saas.createCompany({ company: 'Fresh Co', slug: 'fresh', name: 'Fia', email: 'fia@fresh.test', password: 'Fresh@12345' });
  const owner = C(); await owner.login('fresh', 'fia@fresh.test', 'Fresh@12345');
  const fresh = () => saas.companyBySlug('fresh')!;
  const id = fresh().id;
  ok(saas.state(fresh()) === 'trial' && saas.planOf(fresh()).id !== freeId, 'sign-up starts a trial of a paid plan');
  tenant.platform(() => dbm.run("UPDATE companies SET trial_ends='2000-01-01' WHERE id=?", id));
  const row = JSON.stringify(fresh());
  await owner.get('/staff');
  ok(saas.state(fresh()) === 'free' && saas.planOf(fresh()).id === freeId && (await owner.get('/attendance')).status === 200 && JSON.stringify(fresh()) === row, 'when the trial ends the company is free, and its record is not rewritten');

  const inFresh = <T>(fn: () => T) => tenant.runAs(fresh(), fn);
  const active = () => inFresh(() => dbm.get<Cols>("SELECT COUNT(*) c FROM users WHERE status='active'")!.c);
  const empId = (email: string) => inFresh(() => dbm.get<Cols>('SELECT id FROM employees WHERE email=?', email)?.id);
  const userId = (email: string) => inFresh(() => dbm.get<Cols>('SELECT u.id FROM users u JOIN employees e ON e.id=u.employee_id WHERE e.email=?', email)!.id);
  const add = (n: string) => owner.post('/staff', { name: n, email: `${n}@fresh.test`, role: 'staff', password: 'Staff@12345' });
  for (const n of ['s1', 's2', 's3', 's4']) await add(n);
  ok(active() === 5, 'a fifth active account is accepted, the administrator included');
  let r = await add('s5'); ok(r.status === 422 && /Free plan allows 5/.test(r.t) && !empId('s5@fresh.test') && active() === 5, 'a sixth is refused');
  ok((await owner.get('/staff/new')).status === 302, 'and no add form is offered');
  const setStatus = (email: string, status: string) => owner.post(`/staff/${empId(email)}/status`, { status });
  await setStatus('s1@fresh.test', 'inactive');
  await add('s5'); ok(active() === 5 && !!empId('s5@fresh.test'), 'deactivating someone frees a place');
  await setStatus('s1@fresh.test', 'active');
  r = await owner.get(`/staff/${empId('s1@fresh.test')}`); ok(/Free plan allows 5/.test(r.t) && active() === 5, 'reactivating is refused while full');
  await setStatus('s5@fresh.test', 'inactive');
  await setStatus('s1@fresh.test', 'active'); ok(active() === 5, 'and accepted when there is room');

  // the main administrator's paths
  const co = `/platform/companies/${id}`;
  const addAdmin = (n: string) => chief.post(`${co}/admins`, { name: n, email: `${n}@fresh.test` });
  const shown = async () => (await chief.get(co)).t;
  await addAdmin('a2'); ok(/Free plan allows 5/.test(await shown()) && !empId('a2@fresh.test') && active() === 5, 'no sixth account by adding an administrator');
  await setStatus('s4@fresh.test', 'inactive');
  await addAdmin('a2'); ok(!!empId('a2@fresh.test') && active() === 5, 'an administrator takes a free place');
  const a2 = userId('a2@fresh.test');
  const hash = () => inFresh(() => dbm.get<Cols>('SELECT password_hash FROM users WHERE id=?', a2)!.password_hash);
  await chief.post(`${co}/admins/${a2}/status`, { status: 'inactive' });
  await setStatus('s4@fresh.test', 'active');
  const before = hash();
  await chief.post(`${co}/admins/${a2}/reset`);
  ok(/Free plan allows 5/.test(await shown()) && hash() === before && active() === 5, 'nor by resetting an inactive administrator');
  await chief.post(`${co}/admins/${a2}/status`, { status: 'active' });
  ok(/Free plan allows 5/.test(await shown()) && active() === 5, 'nor by reactivating one');
  await setStatus('s4@fresh.test', 'inactive');
  await chief.post(`${co}/admins/${a2}/reset`); ok(active() === 5 && hash() !== before, 'a reset reactivates when there is room');
  await chief.post(`${co}/admins/${a2}/status`, { status: 'inactive' });
  await chief.post(`${co}/admins/${a2}/status`, { status: 'active' }); ok(active() === 5, 'and so does reactivating');

  // Free takes no money
  const payments = () => tenant.platform(() => dbm.get<Cols>('SELECT COUNT(*) c FROM payments WHERE company_id=?', id)!.c);
  await chief.post(`${co}/payment`, { plan_id: String(freeId), period: 'monthly', amount: '0' });
  ok(payments() === 0 && /takes no payments/.test(await shown()), 'a payment for the Free plan is refused');
  await owner.get('/billing');
  await owner.post('/billing/request', { plan_id: String(freeId), period: 'monthly' });
  ok(!tenant.platform(() => dbm.get('SELECT 1 FROM plan_requests WHERE company_id=?', id)) && /needs no request/.test((await owner.get('/billing')).t), 'and so is a request for it');
  await chief.get('/platform/plans');
  const editFree = (more: Record<string, string>) => chief.post(`/platform/plans/${freeId}`, { name: 'Free', max_staff: '5', price_month: '0', active: '1', ...more });
  await editFree({ price_month: '10' });
  await editFree({ price_quarter: '5' });
  await editFree({ price_year: '5' });
  ok(free().price_month === 0 && free().price_quarter === null && free().price_year === null, 'the Free plan cannot be given a price');
  await editFree({}); ok(/Plan saved/.test((await chief.get('/platform/plans')).t), 'its other details can be edited');

  // deleting a plan
  const planRow = (pid: number) => tenant.platform(() => dbm.get<Cols>('SELECT * FROM plans WHERE id=?', pid));
  await chief.post('/platform/plans', { name: 'Spare', max_staff: '3', price_month: '10', price_year: '100' });
  const spare = tenant.platform(() => dbm.get<Cols>("SELECT id FROM plans WHERE name='Spare'")!.id);
  ok((await chief.get('/platform/plans')).t.includes(`action="/platform/plans/${spare}/delete"`), 'an unused plan can be deleted');
  await chief.post(`/platform/plans/${spare}/delete`, {});
  ok(!planRow(spare) && !tenant.platform(() => dbm.get('SELECT 1 FROM plan_prices WHERE plan_id=?', spare)) && /Spare plan deleted/.test((await chief.get('/platform/plans')).t), 'and goes with its prices');
  await chief.post(`/platform/plans/${freeId}/delete`, {});
  ok(!!planRow(freeId) && /cannot be deleted/.test((await chief.get('/platform/plans')).t), 'the Free plan cannot be deleted');
  const inUse = saas.companyById(id)!.plan_id;
  await chief.post(`/platform/plans/${inUse}/delete`, {});
  ok(!!planRow(inUse) && /cannot be deleted/.test((await chief.get('/platform/plans')).t), 'nor can a plan a company is on');

  // more than 5 active when a subscription ends
  const plan = tenant.platform(() => dbm.get<Cols>("SELECT id FROM plans WHERE name='Business'")!.id);
  const pay = () => chief.post(`${co}/payment`, { plan_id: String(plan), period: 'monthly', amount: '2999' });
  await shown(); await pay();
  await add('s6'); await add('s7');
  await setStatus('s4@fresh.test', 'active');
  ok(active() === 8 && saas.overLimit(fresh()) === null, 'a paid plan allows more');
  // the Free plan still applies after a lapse when it is no longer offered
  tenant.platform(() => dbm.run('UPDATE plans SET active=0 WHERE id=?', freeId));
  r = await owner.get('/billing');
  ok(/The Free plan allows 5, administrators included/.test(r.t) && !/<h3>Free/.test(r.t), 'an unoffered Free plan is still warned about, without its card');
  tenant.platform(() => dbm.run('UPDATE plans SET active=1 WHERE id=?', freeId));
  const staff = C(); await staff.login('fresh', 's2@fresh.test', 'Staff@12345');
  inFresh(() => dbm.run('UPDATE users SET must_change=0'));
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2000-01-01' WHERE id=?", id));
  ok(saas.state(fresh()) === 'free' && saas.overLimit(fresh())?.used === 8 && active() === 8, 'when it ends, nobody is deactivated or removed');
  r = await staff.get('/'); ok(r.status === 402 && /allows 5 active staff/.test(r.t), 'staff are blocked while there are too many');
  ok((await staff.get('/staff')).status === 402 && (await staff.get('/attendance')).status === 402, 'on every page');
  for (const p of ['/', '/settings', '/attendance', '/staff/new', `/staff/${empId('s2@fresh.test')}/edit`]) ok((await owner.get(p)).status === 402, `over the limit the administrator cannot open ${p.replace(/\d+/, ':id')}`);
  ok((await owner.get('/staff')).status === 200 && (await owner.get(`/staff/${empId('s2@fresh.test')}`)).status === 200 && (await owner.get('/billing')).status === 200, 'but sees the staff and the subscription');
  const s2 = empId('s2@fresh.test');
  r = await owner.get(`/staff/${s2}`);
  const blockedLinks = ['href="/profile"', `href="/staff/${s2}/edit"`, `action="/staff/${s2}/schedule"`, `action="/staff/${s2}/delete"`, `action="/staff/${s2}/reset"`, `action="/staff/${s2}/docs"`, `href="/idcard/${s2}"`, 'href="/"', 'href="/settings"', 'href="/notifications"'];
  const shownLinks = blockedLinks.filter((x) => r.t.includes(x));
  ok(!shownLinks.length, `over the limit nothing that is refused is offered ${shownLinks.join(' ')}`);
  ok([`action="/staff/${s2}/status"`, '>Deactivate<', 'href="/staff"', 'href="/billing"', 'href="/account/password"', 'action="/logout"'].every((x) => r.t.includes(x)), 'while Deactivate, the staff list, Subscription, password and sign out stay');
  ok((await add('s8')).status === 402 && !empId('s8@fresh.test'), 'and cannot add anyone');
  await setStatus('s7@fresh.test', 'inactive'); await setStatus('s6@fresh.test', 'inactive');
  ok(active() === 6 && (await owner.get('/')).status === 402, 'still restricted at 6');
  await setStatus('s4@fresh.test', 'inactive');
  ok(active() === 5 && (await owner.get('/')).status === 200 && (await staff.get('/')).status === 200, 'full access returns at 5');
  await shown(); await pay(); await add('s8');
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until='2000-01-01' WHERE id=?", id));
  ok(saas.overLimit(fresh()) !== null && (await staff.get('/')).status === 402, 'over the limit again');
  await shown(); await pay();
  ok((await staff.get('/')).status === 200, 'and paying restores access');

  // suspended stays blocked
  tenant.platform(() => dbm.run("UPDATE companies SET paid_until=NULL, status='suspended' WHERE id=?", id));
  const was = active();
  r = await owner.get('/staff'); ok(r.status === 402 && /suspended/.test(r.t) && saas.state(fresh()) === 'suspended', 'a suspended company is blocked, free plan or not');
  await setStatus('s2@fresh.test', 'inactive');
  ok(active() === was && (await staff.get('/')).status === 402, 'and nothing can be done in it');

  // added by the main administrator on the Free plan
  await chief.get('/platform/companies/new');
  r = await chief.post('/platform/companies', { company: 'Gratis', slug: 'gratis', name: 'Gia', email: 'gia@gratis.test', plan_id: String(freeId) });
  const gratis = saas.companyBySlug('gratis')!;
  ok(r.status === 302 && gratis.plan_id === freeId && gratis.trial_ends === null && saas.state(gratis) === 'free', 'a company added on the Free plan gets no trial date');
  ok((await chief.get('/platform')).status === 200 && (await chief.get('/platform/dashboard')).status === 200 && (await chief.get('/platform/finance')).status === 200, 'the console pages show free companies');
  process.env.PLATFORM_2FA = twoFactor;
}

// ---------- the Free plan is made once, on a new install and on one that already has plans
function freePlanStartup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-plan-'));
  const driver = process.env.DB_DRIVER === 'sqlite' ? 'sqlite' : 'pglite';
  type Found = { free: number; plans: { id: number; name: string; max_staff: number; price_month: number; active: number }[] };
  const boot = (...sql: string[]): Found => JSON.parse(/RESULT (.*)/.exec(execFileSync(process.execPath, [path.join(__dirname, 'plan-check.js'), ...sql],
    { env: { ...process.env, DB_DRIVER: driver, DATABASE_URL: '', DATA_DIR: dir, PGLITE_DIR: dir }, encoding: 'utf8' }))![1]!) as Found;
  const named = (f: Found) => f.plans.map((p) => p.name).join();
  const forget = ["DELETE FROM settings WHERE key='free_plan_id'", "DELETE FROM plans WHERE name='Free'"];

  const first = boot();
  ok(named(first) === 'Starter,Business,Enterprise,Free' && first.free === first.plans[3]!.id && first.plans[3]!.max_staff === 5, 'a new install gets one Free plan');
  ok(JSON.stringify(boot(...forget, "INSERT INTO plans(name,max_staff,price_month) VALUES('free',9,50)")) === JSON.stringify(first), 'and a restart adds nothing');
  const paid = boot();
  ok(named(paid) === 'Starter,Business,Enterprise,free,Free (5 staff)' && paid.free === paid.plans[4]!.id && paid.plans[3]!.price_month === 50 && paid.plans[3]!.max_staff === 9, 'an existing paid plan called Free is left alone');
  boot("DELETE FROM settings WHERE key='free_plan_id'", "DELETE FROM plans WHERE name='Free (5 staff)'", "UPDATE plans SET price_month=0, active=0 WHERE name='free'");
  const adopted = boot();
  ok(adopted.plans.length === 4 && adopted.free === adopted.plans[3]!.id && adopted.plans[3]!.max_staff === 9 && adopted.plans[3]!.active === 0, 'one that costs nothing is adopted as it is');
  fs.rmSync(dir, { recursive: true, force: true });
}

// The name of the error a call throws, or '' when it does not throw.
const thrown = (fn: () => unknown) => { try { fn(); return ''; } catch (e) { return (e as Error).name; } };

// ---------- which database a query goes to is never assumed
async function scopeChecks() {
  const [a, b] = [saas.companyBySlug('acme')!, saas.companyBySlug('beta')!];
  const asked = [() => dbm.get('SELECT 1'), () => dbm.all('SELECT 1'), () => dbm.run('DELETE FROM notifications WHERE id=0'), () => dbm.tx(() => 1)];
  ok(asked.every((q) => thrown(q) === 'NoCompanyError'), 'with no company selected, every kind of database call throws');
  ok(thrown(() => tenant.runAs(null, () => dbm.get('SELECT 1'))) === 'NoCompanyError' && thrown(() => tenant.runAs({ ...a, id: 0 }, () => dbm.get('SELECT 1'))) === 'NoCompanyError' && tenant.current() === null, 'no company is not the platform database');
  ok(thrown(() => tenant.runAs(a, () => dbm.get('SELECT 1'))) === '' && thrown(() => dbm.get('SELECT 1')) === 'NoCompanyError', 'and the choice is gone after the query');
  const dep = () => tenant.runAs(a, () => dbm.get<Cols>("SELECT COUNT(*) c FROM departments WHERE name='Mixed'")!.c);
  const mixed = (other: () => unknown) => thrown(() => tenant.runAs(a, () => dbm.tx(() => { dbm.run("INSERT INTO departments(name) VALUES('Mixed')"); other(); })));
  ok(mixed(() => tenant.runAs(b, () => dbm.get('SELECT 1'))) === 'MixedScopeError' && dep() === 0, "a transaction cannot touch another company, and is undone");
  ok(mixed(() => tenant.platform(() => dbm.get('SELECT 1'))) === 'MixedScopeError' && dep() === 0, 'nor the platform database');
  ok(mixed(() => tenant.runAs(b, () => dbm.tx(() => 1))) === 'MixedScopeError' && thrown(() => tenant.platform(() => dbm.tx(() => tenant.runAs(a, () => dbm.get('SELECT 1'))))) === 'MixedScopeError', 'not by a nested transaction either, in either direction');
  ok(dep() === 0 && thrown(() => tenant.runAs(b, () => dbm.tx(() => dbm.get('SELECT 1')))) === '', 'and the next transaction works');
}

// ---------- the Postgres driver itself, on its own connection (PGlite, or the real database)
async function driverChecks() {
  const dir = testDb ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'hr-driver-'));
  const limit = { timeoutMs: 60000 };
  const db = pgsync.create(testDb ? { url: testDb } : { dir }, () => 'CREATE TABLE IF NOT EXISTS note (id SERIAL PRIMARY KEY, who TEXT);', limit);
  const co = (id: number) => ({ ...saas.companyBySlug('acme')!, id });
  const [a, b] = [co(900001), co(900002)];
  const add = (who: string) => db.run('INSERT INTO note(who) VALUES(?)', who);
  const who = (c: typeof a) => tenant.runAs(c, () => db.all<{ who: string }>('SELECT who FROM note ORDER BY id').map((r) => r.who).join());
  const cleared = () => ['', '""'].includes(db.idlePath());
  tenant.runAs(a, () => add('A'));
  tenant.runAs(b, () => add('B'));
  ok(who(a) === 'A' && who(b) === 'B' && cleared(), 'the connection points at no company after a query');
  ok(thrown(() => db.get('SELECT 1')) === 'NoCompanyError', 'the driver throws with no company');
  ok(thrown(() => tenant.runAs(a, () => db.all('SELECT * FROM missing'))) !== '' && cleared(), 'nor after a failed query');
  ok(thrown(() => tenant.runAs(a, () => db.tx(() => { add('undone'); db.all('SELECT * FROM missing'); }))) !== '' && cleared(), 'nor after a failed transaction');
  ok(who(a) === 'A' && who(b) === 'B', 'which leaves the connection usable and nothing half done');
  tenant.runAs(a, () => db.tx(() => add('A2')));
  ok(who(a) === 'A,A2' && cleared(), 'nor after a committed one');

  // A reply that comes too late must never be taken by the next call.
  const slow = () => db.all('SELECT pg_sleep(4), who FROM note');
  limit.timeoutMs = 1000;
  let message = '';
  try { tenant.runAs(a, slow); } catch (e) { message = (e as Error).message; }
  limit.timeoutMs = 60000;
  ok(/did not answer in time/.test(message), 'a query that takes too long fails');
  ok(who(b) === 'B' && who(a) === 'A,A2', 'and the next company gets its own rows, not the late reply');
  let after = '';
  message = '';
  try {
    tenant.runAs(a, () => db.tx(() => {
      add('half');
      limit.timeoutMs = 1000;
      try { slow(); } catch { /* carried on regardless */ }
      limit.timeoutMs = 60000;
      try { add('outside'); } catch (e) { after = (e as Error).message; }
    }));
  } catch (e) { message = (e as Error).message; }
  ok(/transaction was lost/.test(after) && /transaction was lost/.test(message) && who(a) === 'A,A2', 'a time-out inside a transaction keeps nothing of it');

  if (testDb) { // Neon closes idle connections: the next query opens a new one
    const { Client } = require('pg') as typeof import('pg');
    const other = new Client({ connectionString: testDb, ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(testDb) ? false : { rejectUnauthorized: false } });
    await other.connect();
    await other.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()');
    await other.end();
    await settle();
    ok(who(b) === 'B' && cleared(), 'after the connection is closed by the server, the next query reconnects');
  }
  if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still held by the worker (Windows) */ }
}

// ---------- two companies at the same time: the same ids in both, and neither ever sees the other's data
async function twoCompaniesAtOnce(base: string) {
  const marks = ['Qalpha', 'Qbravo'] as const;
  type Mark = (typeof marks)[number];
  const other = (m: Mark) => (m === 'Qalpha' ? 'Qbravo' : 'Qalpha');
  const realError = console.error;

  // On a real database a second app process serves half of the requests, so queries truly run at the same time.
  const second = testDb ? spawn(process.execPath, [path.join(__dirname, 'serve-check.js')], { env: process.env, stdio: ['pipe', 'pipe', 'inherit'] }) : null;
  const bases = [base];
  if (second) bases.push(await new Promise<string>((done, stop) => {
    second.stdout!.on('data', (d) => { const m = /PORT (\d+)/.exec(String(d)); if (m) done(`http://localhost:${m[1]}`); });
    second.on('exit', () => stop(new Error('the second app process did not start')));
  }));

  const yesterday = T.addDays(T.today(), -1);
  const setUp = async (m: Mark) => {
    const slug = m.toLowerCase(), pdf = Buffer.from(`%PDF-1.4 ${m} contract`);
    const company = saas.createCompany({ company: `${m} Works`, slug, name: `${m} Boss`, email: `boss@${slug}.test`, password: 'Boss@12345' });
    const people = tenant.runAs(company, () => {
      dbm.setSetting('location_check', '0');
      dbm.run('INSERT INTO departments(name) VALUES(?)', `${m} Dept`);
      const ids = [1, 2, 3].map((n) => dbm.createEmployeeWithUser({ name: `${m} Person ${n}`, email: `p${n}@${slug}.test`, role: 'staff', password: 'Staff@12345', department: `${m} Dept`, mustChange: 0 }));
      dbm.run("INSERT INTO stored_files(name,mime,size,data) VALUES('shared.pdf','application/pdf',?,?)", pdf.length, pdf);
      dbm.run("INSERT INTO employee_documents(employee_id,title,file,original_name,created_at) VALUES(?,?,'shared.pdf','c.pdf',?)", ids[0], `${m} contract`, T.stamp());
      return ids;
    });
    const boss = new Client(base), staff = new Client(base);
    await boss.login(slug, `boss@${slug}.test`, 'Boss@12345');
    await staff.login(slug, 'p1@' + slug + '.test', 'Staff@12345');
    return { m, company, people, boss, staff };
  };
  const firms = [await setUp(marks[0]), await setUp(marks[1])];
  ok(firms[0]!.people.join() === firms[1]!.people.join(), `both companies use the same ids (${firms[0]!.people.join(', ')})`);

  const cellsOf = async (buf: Buffer) => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buf as unknown as Parameters<typeof book.xlsx.load>[0]);
    const out: string[] = [];
    book.eachSheet((s) => s.eachRow((row) => row.eachCell((c) => { out.push(c.text); })));
    return out.join('\n');
  };

  type Firm = (typeof firms)[number];
  const bad: string[] = [];
  let made = 0;
  // Sends a request, to one app process or the other, and checks whose data came back. "own" false: the reply has no body.
  const check = async (f: Firm, c: Client, method: 'GET' | 'POST', p: string, body?: Body, own = true) => {
    c.base = bases[made++ % bases.length]!;
    const r = await c.req(method, p, body);
    const text = /spreadsheet/.test(r.type) ? await cellsOf(r.buf) : r.buf.toString('utf8');
    const good = own ? r.status === 200 && text.includes(f.m) : r.status === 302;
    if (!good || text.includes(other(f.m))) bad.push(`${f.m} ${method} ${p} -> ${r.status}`);
  };
  const requests = (f: Firm, round: number) => {
    const [first, second] = [f.people[0]!, f.people[1]!];
    const doc = new FormData();
    doc.append('title', `${f.m} upload ${round}`);
    doc.append('file', new Blob([`%PDF-1.4 ${f.m} upload ${round}`], { type: 'application/pdf' }), 'u.pdf');
    const range = `from=${yesterday}&to=${T.today()}`;
    return [
      ...['/', '/staff', '/directory', `/staff/${first}`, '/announcements', '/settings', '/audit', `/reports/daily?date=${yesterday}`].map((p) => () => check(f, f.boss, 'GET', p)),
      ...['csv', 'xlsx'].map((format) => () => check(f, f.boss, 'GET', `/attendance/export?${range}&format=${format}`)),
      ...['csv', 'xlsx'].map((format) => () => check(f, f.boss, 'GET', `/reports/daily?date=${yesterday}&format=${format}`)),
      () => check(f, f.boss, 'GET', '/files/shared.pdf'),
      () => check(f, f.staff, 'GET', '/files/shared.pdf'),
      () => check(f, f.staff, 'GET', `/staff/${first}`),
      () => check(f, f.boss, 'POST', `/staff/${second}/docs?_csrf=${f.boss.csrf}`, doc, false),
      () => check(f, f.boss, 'POST', '/attendance/manual', { employee_id: String(f.people[round % 3]), date: yesterday, check_in: '09:0' + round, check_out: '17:00', status: 'Present', reason: `${f.m} entry ${round}` }, false),
      () => check(f, f.boss, 'POST', '/announcements', { title: `${f.m} notice ${round}`, body: `${f.m} text`, department_id: '' }, false),
      () => check(f, f.boss, 'POST', '/settings/designations', { name: `${f.m} title ${round}` }, false),
    ];
  };
  console.error = () => {}; // failures are collected in "bad"
  for (let round = 0; round < 3; round++) {
    const [x, y] = [requests(firms[0]!, round), requests(firms[1]!, round)];
    await Promise.all(x.flatMap((q, i) => [q(), y[i]!()]));
  }
  console.error = realError;
  ok(!bad.length, `${made} interleaved requests for two companies, each answered with its own data only${bad.length ? ': ' + bad.slice(0, 5).join('; ') : ''}`);

  for (const f of firms) {
    const rows = tenant.runAs(f.company, () => ['employee_documents', 'announcements', 'attendance', 'audit_logs', 'notifications', 'employees', 'designations'].map((t) => JSON.stringify(dbm.all(`SELECT * FROM ${t}`))));
    const files = tenant.runAs(f.company, () => dbm.all<{ data: Uint8Array }>('SELECT data FROM stored_files').map((x) => Buffer.from(x.data).toString()));
    const titles = tenant.runAs(f.company, () => dbm.get<Cols>('SELECT COUNT(*) c FROM designations WHERE name LIKE ?', `${f.m} title %`)!.c);
    ok(titles === 3 && files.length === 4 && files.every((x) => x.includes(f.m)) && !rows.join().includes(other(f.m)) && !files.join().includes(other(f.m)), `${f.m}: every upload and record was written to its own database`);
  }

  // Work that reads the platform database after a company transaction.
  const [one, two] = [firms[0]!, firms[1]!];
  await one.staff.get('/corrections');
  await one.staff.post('/corrections', { date: yesterday, check_in: '08:00', check_out: '16:00', reason: 'Forgot' });
  const request = tenant.runAs(one.company, () => dbm.get<Cols>("SELECT id FROM attendance_corrections WHERE status='pending'")!.id);
  await one.boss.get('/corrections');
  let r = await one.boss.post(`/corrections/${request}/review`, { decision: 'approve', remarks: '' });
  const saved = tenant.runAs(one.company, () => dbm.get<{ status: string; check_in: string; check_out: string }>('SELECT c.status, a.check_in, a.check_out FROM attendance_corrections c JOIN attendance a ON a.employee_id=c.employee_id AND a.date=c.date WHERE c.id=?', request));
  ok(r.status === 302 && saved?.status === 'approved' && saved.check_in === '08:00:00' && saved.check_out === '16:00:00', 'approving a correction saves the approval and the attendance');

  // The last free place, asked for many times at once (from both processes on a real database).
  const last = await setUp('Qfinal' as Mark);
  tenant.platform(() => dbm.run('UPDATE companies SET plan_id=? WHERE id=?', saas.freePlanId(), last.company.id));
  await last.boss.get('/staff');
  const tries = await Promise.all(Array.from({ length: 8 }, (_, i) => {
    const c = new Client(bases[i % bases.length]!);
    c.jar = last.boss.jar; c.csrf = last.boss.csrf;
    return c.post('/staff', { name: `Last ${i}`, email: `last${i}@qfinal.test`, role: 'staff', password: 'Staff@12345' });
  }));
  const full = tenant.runAs(last.company, () => dbm.get<Cols>("SELECT COUNT(*) c FROM users WHERE status='active'")!.c);
  ok(full === 5 && tries.filter((x) => x.status === 302).length === 1 && tries.filter((x) => x.status === 422).length === 7, 'requests at the same time cannot take more than the last place');

  for (const f of firms) f.staff.base = f.boss.base = base;
  ok((await one.staff.get('/healthz')).status === 200 && (await new Client(base).get('/healthz')).status === 200, 'the health check works signed in and signed out');
  const lost = new Client(base);
  r = await lost.login('no-such-company', 'someone@x.test', 'Wrong@12345');
  await lost.get('/login');
  r = await lost.post('/login', { company: 'no-such-company', identifier: 'someone@x.test', password: 'Wrong@12345' });
  ok(r.status === 401 && /Incorrect login details/.test(r.t), 'an unknown company code gets the usual refusal');

  await one.boss.get('/settings');
  r = await one.boss.post('/settings/clear-data', { scope: 'staff', confirm: 'CLEAR TEST DATA', password: 'Boss@12345' });
  ok(r.status === 302 && tenant.runAs(one.company, () => dbm.get<Cols>("SELECT COUNT(*) c FROM users WHERE role<>'admin'")!.c) === 0, 'clearing staff removes them');
  ok((await one.staff.get('/profile')).loc === '/login' && (await two.staff.get('/profile')).status === 302 && (await two.staff.get('/directory')).status === 200, 'signs them out, and leaves the other company signed in');
  await two.boss.get('/staff');
  r = await two.boss.post(`/staff/${two.people[0]}/delete`, { confirm: tenant.runAs(two.company, () => dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', two.people[0])!.emp_code), reason: 'Test' });
  ok(r.status === 302 && (await two.staff.get('/directory')).loc === '/login', 'deleting a staff record signs that person out');

  second?.kill();
}
