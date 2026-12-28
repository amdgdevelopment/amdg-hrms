// Multi-company tests: sign-up, isolation between companies, main administrator, subscriptions, photos, email.
import './env/tenancy';
import net from 'net';
import nodemailer from 'nodemailer';
import type { AddressInfo, Socket } from 'net';
import * as qr from '../src/qr';

import * as dbm from '../src/db';
import * as tenant from '../src/tenant';
import * as saas from '../src/saas';
import * as mailer from '../src/mailer';
import app from '../src/app';
import sharp from 'sharp';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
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
    return { status: r.status, loc: r.headers.get('location'), t, type, buf };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: Body) { return this.req('POST', p, b || {}); }
  async login(company: string, identifier: string, password: string) { await this.get('/login'); const r = await this.post('/login', { company, identifier, password }); await this.get('/'); return r; }
}

(async () => {
  const server = app.listen(0);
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
  const beta = C(); await beta.get('/register');
  r = await beta.post('/register', { ...signup, company: 'Beta Ltd' }); ok(r.status === 422 && /already taken/.test(r.t), 'company codes are unique');
  r = await beta.post('/register', { ...signup, slug: 'No Spaces!' }); ok(r.status === 422, 'bad company code rejected');
  r = await beta.post('/register', { company: 'Beta Ltd', slug: 'beta', name: 'Bina', email: 'bina@beta.test', password: 'Beta@12345' }); ok(r.status === 302, 'second company registered');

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
  r = await anil.get('/staff'); ok(r.status === 402 && /has ended/.test(r.t), 'an expired company is blocked');
  r = await anil.get('/billing'); ok(r.status === 200 && /expired/.test(r.t), 'its admin can still open the subscription page');
  r = await staff.get('/'); ok(r.status === 402, 'its staff are blocked too');
  await root.post(`/platform/companies/${acmeId}/payment`, { plan_id: String(tiny), months: '1', amount: '10', note: 'UPI 123' });
  r = await anil.get('/staff'); ok(r.status === 200, 'recording a payment restores access');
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
  const realLog = console.log, realError = console.error;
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
  ok(/already holds AMDG HR data/.test(r.t) && (await copied<{ c: number }>('SELECT COUNT(*) c FROM platform.audit_logs')).c === before, 'a target that holds data is refused and left alone');
  r = await root.post('/platform/database/test', { url: secretUrl }); ok(/already holds AMDG HR data \(2 companies\)/.test(r.t), 'test connection says what is there');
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

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
