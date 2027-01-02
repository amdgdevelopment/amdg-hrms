// End-to-end smoke test. Boots the whole app in-process on an in-memory Postgres (PGlite) with demo data,
// then drives it over HTTP. Run:  npm test (or, once built, node dist/scripts/smoke.js)
import './env/smoke';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import crypto from 'crypto';
import os from 'os';
import zlib from 'zlib';
import { execFile, execFileSync } from 'child_process';
import type { AddressInfo } from 'net';
import sharp from 'sharp';
import { ROOT } from '../src/paths';

import T from '../src/time';
import * as dbm from '../src/db';
import * as qr from '../src/qr';
import * as punches from '../src/punches';
import { pickPhone } from '../src/phone';
import * as schedule from '../src/schedule';
import * as status from '../src/attendanceStatus';
import app from '../src/app';
import { resetCardLimits } from '../src/routes/cardScan';
import * as demo from './seed-demo';
import * as tenant from '../src/tenant';
// The columns these checks read back.
interface Cols {
  id: number; c: number; r: number | null; status: string; action: string; total_minutes: number; late: number;
  used: number; pending: number; photo: string; attachment: string; emp_code: string; in_dist: number; in_lat: number; in_lng: number;
}
const company = demo.demoCompany('Admin@12345', 1);
tenant.platform(() => dbm.run('UPDATE companies SET name=? WHERE id=?', 'AMDG HRMS', company.id));
tenant.enter(company); // direct database checks below look at this company
dbm.setSetting('org_name', 'AMDG HRMS');
demo.seed();
dbm.setSetting('location_check', '0'); // the earlier scan tests do not send a position; location tests come later

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + m); };

type Body = Record<string, string | string[]> | FormData;
interface Located { ok?: boolean; office?: string; inside?: boolean; dist: number; required?: boolean; note: string }

class Client {
  base: string; jar: Record<string, string>; csrf: string;
  constructor(base: string) { this.base = base; this.jar = {}; this.csrf = ''; }
  async req(method: string, p: string, body?: Body) {
    const headers: Record<string, string> = { Cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    let b: Body | string | undefined = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const u = new URLSearchParams({ _csrf: this.csrf });
      for (const [k, v] of Object.entries(body)) Array.isArray(v) ? v.forEach((x) => u.append(k, x)) : u.append(k, v);
      b = u.toString();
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
  async json(p: string, obj: object) {
    const r = await fetch(this.base + p, { method: 'POST', headers: { Cookie: Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '), 'Content-Type': 'application/json', 'X-CSRF-Token': this.csrf }, body: JSON.stringify(obj) });
    return { status: r.status, j: await r.json().catch(() => ({})) as Located };
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, b?: Body) { return this.req('POST', p, b || {}); }
  async login(id: string, pw: string) { await this.get('/login'); const r = await this.post('/login', { company: 'demo', identifier: id, password: pw }); await this.get('/'); return r; }
}

(async () => {
  const server = app.listen(0);
  server.keepAliveTimeout = 120000; // synchronous database calls block the loop; a reused socket must not have expired meanwhile
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  let r: Awaited<ReturnType<Client['req']>>;
  let jr: Awaited<ReturnType<Client['json']>>; // replies to the JSON posts
  const C = () => new Client(base);

  // ---------- health check
  r = await C().get('/healthz'); ok(r.status === 200 && JSON.parse(r.t).database === (process.env.DB_DRIVER === 'sqlite' ? 'sqlite' : 'postgres'), 'health check reports the database, no login needed');

  // ---------- logo + favicon (public, no login)
  r = await C().get('/login');
  ok(/rel="icon"[^>]*href="\/favicon\.ico"/.test(r.t) && /apple-touch-icon/.test(r.t) && /manifest\.webmanifest/.test(r.t) && /\/static\/img\/logo\.png/.test(r.t), 'login page uses the logo and links the favicon set');
  r = await C().get('/favicon.ico'); ok(r.status === 200 && /icon/.test(r.type) && r.buf.length > 1000 && r.buf.readUInt16LE(2) === 1, '/favicon.ico serves a real .ico file');
  for (const f of ['logo.png', 'logo-emblem.png', 'favicon-32.png', 'favicon-16.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) { const a = await C().get('/static/img/' + f); ok(a.status === 200 && /png/.test(a.type) && a.buf.slice(1, 4).toString() === 'PNG', `image served: ${f}`); }
  r = await C().get('/static/manifest.webmanifest'); ok(r.status === 200 && JSON.parse(r.t).icons.length === 2 && JSON.parse(r.t).short_name === 'AMDG HRMS', 'web app manifest is served and valid');

  // ---------- motion layer: own files only, loaded from this server
  for (const f of ['css/motion.css', 'js/motion.js', 'vendor/gsap/gsap.min.js', 'vendor/gsap/ScrollTrigger.min.js', 'vendor/lenis/lenis.min.js']) { const a = await C().get('/static/' + f); ok(a.status === 200 && a.buf.length > 500, `motion asset served: ${f}`); }
  r = await C().get('/');
  ok(['css/motion.css', 'vendor/gsap/gsap.min.js', 'vendor/gsap/ScrollTrigger.min.js', 'vendor/lenis/lenis.min.js', 'js/motion.js'].every((f) => r.t.includes('"/static/' + f + '"')) && !/<script(?![^>]*\bsrc=)/.test(r.t), 'homepage loads the motion files and has no inline script');
  ok((r.t.match(/<li>Staff records<\/li>/g) || []).length === 2 && /class="home-marquee" aria-hidden="true"/.test(r.t), 'feature name strip is decorative and hidden from screen readers');
  r = await C().get('/login'); ok(/motion\.css/.test(r.t) && /motion\.js/.test(r.t) && !/gsap|lenis/.test(r.t), 'sign-in page gets the light motion only');

  // ---------- light / dark theme: theme.js runs in <head>, before the page is painted
  const themeTag = '<script src="/static/js/theme.js"></script>';
  r = await C().get('/static/js/theme.js'); ok(r.status === 200 && /data-theme/.test(r.t) && /prefers-color-scheme/.test(r.t), 'theme script is served');
  for (const p of ['/', '/login']) {
    r = await C().get(p);
    ok(r.t.includes(themeTag) && r.t.indexOf(themeTag) < r.t.indexOf('</head>') && (r.t.match(/data-theme-toggle/g) || []).length === 1 && !/<script(?![^>]*\bsrc=)/.test(r.t), `${p} loads the theme script in its head, has one theme switch and no inline script`);
  }

  // ---------- floating labels, the refused sign-in shake and the page loader
  // every field of a floating-label form keeps its label and has the placeholder the CSS relies on
  const floats = (html: string) => {
    const inputs = (html.match(/<form class="float[\s\S]*?<\/form>/g) || []).join('').match(/<input (?:<%|[^>])*>/g) || [];
    const shown = inputs.filter((i) => !i.includes('type="hidden"'));
    return shown.length > 0 && shown.every((i) => i.includes('placeholder=" "') && html.includes(`<label for="${/ id="([^"]+)"/.exec(i)?.[1]}"`));
  };
  for (const p of ['/login', '/register', '/platform/login']) { r = await C().get(p); ok(floats(r.t) && !r.t.includes('auth shake'), `${p} has floating labels and does not shake when first opened`); }
  const wrong = C(); await wrong.get('/login');
  r = await wrong.post('/login', { company: 'demo', identifier: 'nobody@amdghr.local', password: 'Wrong@123' });
  ok(r.t.includes('class="auth shake"') && floats(r.t), 'a refused sign-in shakes the card');
  r = await C().get('/static/js/motion.js'); ok(['load-bar', 'load-mark', 'data-sent'].every((w) => r.t.includes(w)), 'motion script has the page loader and the send-once guard');

  r = await C().get('/'); ok(/<h3>Free<\/h3>/.test(r.t) && /Up to 5 active staff/.test(r.t), 'homepage lists the Free plan');

  // ---------- without email there are no links: reset goes through Administration, sign-up needs no verification
  r = await C().get('/forgot'); ok(r.status === 200 && /contact the <b>Administration/.test(r.t), 'without email, forgot password points to Administration');
  const nomail = C(); await nomail.get('/register');
  r = await nomail.post('/register', { company: 'No Mail', slug: 'nomail', name: 'Nia', email: 'nia@nomail.test', password: 'Nomail@123' });
  ok(r.status === 302 && !tenant.platform(() => dbm.get('SELECT 1 FROM company_verification')) && (await nomail.get('/staff/new')).status === 200, 'without email, a new company needs no verification');

  // ---------- admin
  const admin = C();
  r = await admin.login('admin@amdghr.local', 'Admin@12345');
  ok(r.status === 302 && r.loc === '/account/password', 'admin first login forces password change');
  await admin.get('/account/password');
  r = await admin.post('/account/password', { current: 'Admin@12345', next: 'Admin@54321x', confirm: 'Admin@54321x' });
  ok(r.status === 302 && r.loc === '/', 'admin changed password');
  r = await admin.get('/'); ok(/class="logo-img" src="\/static\/img\/logo-emblem\.png"/.test(r.t), 'sidebar shows the logo');
  ok(r.t.includes('<script src="/static/js/theme.js"></script>') && (r.t.match(/data-theme-toggle/g) || []).length === 1 && !/<script(?![^>]*\bsrc=)/.test(r.t), 'dashboard loads the theme script, has one theme switch and no inline script');
  for (const p of ['/', '/staff', '/staff?q=ravi', '/staff/new', '/staff/1', '/staff/4', '/attendance', '/attendance/session', '/attendance/manual', '/corrections', '/leave/approvals', '/leave/approvals?tab=all', '/leave', '/leave/apply', '/calendar', '/calendar?view=week', '/calendar?view=day', '/announcements', '/reports', '/settings', '/audit', '/audit?q=login', '/audit/sign-ins', '/directory', '/directory?q=a', '/notifications', '/idcard', '/scan']) {
    r = await admin.get(p); ok(r.status === 200, `admin GET ${p} -> ${r.status}`);
    if (r.status !== 200) console.log('     ', (/<p>([^<]*)<\/p>/.exec(r.t) || [])[1]);
  }

  // ---------- QR + multiple punches
  const kiran = C(); await kiran.login('kiran@amdghr.local', 'Demo@12345');
  const sid = qr.startSession('both', 1);
  const tok = () => `demo.${qr.currentToken(qr.activeSession()!).token}`;
  r = await kiran.get('/a/demo.bogus'); ok(r.status === 400, 'bogus QR token rejected');
  r = await kiran.get('/a/' + tok()); ok(/Checked in/.test(r.t), 'scan 1 = check-in');
  r = await kiran.get('/a/' + tok()); ok(/Too soon/.test(r.t), 'immediate re-scan blocked');
  const emp = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'kiran@amdghr.local')!.id;
  const attId = () => dbm.get<Cols>('SELECT * FROM attendance WHERE employee_id=? AND date=?', emp, T.today());
  const last = () => dbm.get<Cols>('SELECT id FROM attendance_punches WHERE employee_id=? ORDER BY id DESC LIMIT 1', emp)!.id;
  const set = (col: string, val: string) => { dbm.run(`UPDATE attendance_punches SET ${col}=? WHERE id=?`, val, last()); punches.recompute(attId()!.id); };
  const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
  const base0 = Math.max(0, T.mins(T.nowTime()) - 300);
  set('in_time', hm(base0));
  r = await kiran.get('/a/' + tok()); ok(/Checked out/.test(r.t), 'scan 2 = check-out'); set('out_time', hm(base0 + 60));
  r = await kiran.get('/a/' + tok()); ok(/Welcome back/.test(r.t), 'scan 3 = check-in again'); set('in_time', hm(base0 + 90));
  r = await kiran.get('/a/' + tok()); ok(/Checked out/.test(r.t), 'scan 4 = check-out again'); set('out_time', hm(base0 + 180));
  const a = attId()!; ok(a.total_minutes === 150, `total = 60 + 90 = 150 min (got ${a.total_minutes})`);
  ok(typeof a.total_minutes === 'number' && typeof a.late === 'number', 'integer columns come back as numbers');
  const ad = C(); await ad.login('ad@amdghr.local', 'Demo@12345');
  r = await ad.get('/attendance'); ok(r.status === 200 && /2h 30m/.test(r.t), 'attendance dashboard shows 2h 30m');
  r = await kiran.get('/scan'); ok(r.status === 200 && /Total worked/.test(r.t), 'scan page shows status');

  // ---------- leave workflow
  const ravi = C(); await ravi.login('ravi@amdghr.local', 'Demo@12345');
  const dir = C(); await dir.login('director@amdghr.local', 'Demo@12345');
  const d = new Date(); d.setUTCDate(d.getUTCDate() + 15);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1); // a Monday, so the three days are all working days
  const d2 = new Date(d); d2.setUTCDate(d2.getUTCDate() + 2);
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  r = await ravi.post('/leave/apply', { leave_type_id: '1', from_date: iso(d), to_date: iso(d2), reason: 'Family function' });
  ok(r.status === 302 && /\/leave\/\d+/.test(r.loc!), 'leave applied');
  const lid = r.loc!.split('/').pop()!;
  const st = () => dbm.get<Cols>('SELECT status FROM leave_applications WHERE id=?', lid)!.status;
  const yr = Number(iso(d).slice(0, 4));
  const bal = () => dbm.get<Cols>('SELECT used,pending FROM leave_balances WHERE employee_id=? AND leave_type_id=1 AND year=?', dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'ravi@amdghr.local')!.id, yr)!;
  ok(bal().pending === 3, 'balance shows 3 pending');
  await ad.get('/leave/' + lid);
  await ad.post(`/leave/${lid}/action`, { action: 'approve', remarks: 'ok' }); ok(st() === 'ad_approved', 'Assistant Director recommends');
  await dir.get('/leave/' + lid);
  await dir.post(`/leave/${lid}/action`, { action: 'approve', remarks: 'final' }); ok(st() === 'approved', 'Director gives final approval');
  ok(bal().used === 3 && bal().pending === 0, 'balance deducted only after final approval');
  const meena = C(); await meena.login('meena@amdghr.local', 'Demo@12345');
  r = await meena.get('/calendar?date=' + iso(d)); ok(/Ravi Accountant \u2013 on leave/.test(r.t) && !/Family function/.test(r.t), 'calendar shows leave without the reason');
  r = await meena.get('/leave/' + lid); ok(r.status === 403, 'colleague cannot open leave detail');
  await ravi.get('/leave');
  await ravi.post(`/leave/${lid}/cancel`, {}); ok(st() === 'cancelled' && bal().used === 0, 'cancel restores balance');

  // ---------- multipart upload (photo) + private file access + ID card
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData();
  fd.append('mobile', '9876543210'); fd.append('emergency_contact', 'Mother'); fd.append('address', 'Ahmedabad');
  fd.append('photo', new Blob([png], { type: 'image/png' }), 'me.png');
  await ravi.get('/staff/4');
  const raviId = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'ravi@amdghr.local')!.id;
  r = await ravi.req('POST', `/staff/${raviId}?_csrf=${ravi.csrf}`, fd); ok(r.status === 302, 'profile with photo saved (multipart)');
  const photo = dbm.get<Cols>('SELECT photo FROM employees WHERE id=?', raviId)!.photo;
  ok(!!photo && !!dbm.get<Cols>('SELECT 1 FROM stored_files WHERE name=?', photo), 'photo stored in the database');
  r = await ravi.get('/files/' + photo); const meta = await sharp(r.buf).metadata(); ok(r.status === 200 && /image\/jpeg/.test(r.type) && meta.width === 600 && meta.height === 800, 'photo served back as a 3:4 portrait');
  r = await ravi.get('/idcard-pdf'); ok(r.status === 200 && /pdf/.test(r.type) && r.buf.slice(0, 4).toString() === '%PDF', 'ID card PDF with photo');
  const fd2 = new FormData();
  fd2.append('leave_type_id', '1'); fd2.append('from_date', iso(d)); fd2.append('to_date', iso(d)); fd2.append('reason', 'attach test');
  fd2.append('attachment', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), 'note.pdf');
  r = await ravi.req('POST', `/leave/apply?_csrf=${ravi.csrf}`, fd2); ok(r.status === 302, 'leave with attachment (multipart)');
  const att = dbm.get<Cols>('SELECT attachment FROM leave_applications ORDER BY id DESC LIMIT 1')!.attachment;
  r = await meena.get('/files/' + att); ok(r.status === 403, 'colleague cannot open someone else\'s attachment');
  r = await ravi.get('/files/' + att); ok(r.status === 200 && /pdf/.test(r.type), 'owner can open own attachment');
  r = await ravi.req('POST', '/leave/apply', fd2); ok(r.status === 403, 'multipart without CSRF token rejected');


  // ---------- same-location check
  dbm.setSetting('location_check', '1'); dbm.setSetting('location_radius_m', '150');
  const OFFICE = { lat: 23.0225, lng: 72.5714 };
  await admin.get('/attendance/session');
  r = await meena.get('/a/' + tok()); ok(r.status === 400 && /office location is not set/i.test(r.t), 'location on, office not set -> clear message');
  jr = await ravi.json('/attendance/session/location', { lat: 1, lng: 1, acc: 5 }); ok(jr.status === 403, 'only Administration can set the office location');
  jr = await admin.json('/attendance/session/location', { lat: 999, lng: 1, acc: 5 }); ok(jr.status === 400, 'invalid office coordinates rejected');
  jr = await admin.json('/attendance/session/location', { lat: OFFICE.lat, lng: OFFICE.lng, acc: 10 }); ok(jr.status === 200 && jr.j.ok, 'admin screen reports the office location');
  const locate = async (client: Client) => { const x = await client.get('/a/' + tok()); return { x, claim: (/name="claim" value="([^"]+)"/.exec(x.t) || [])[1] }; };
  const confirm = (client: Client, claim: string | undefined, pos: { lat: number | string; lng: number | string; acc: number | string }) => client.post('/a/confirm', { claim: claim!, ...pos } as unknown as Body);
  let L = await locate(meena);
  ok(L.x.status === 200 && /Confirming your location/.test(L.x.t) && !!L.claim, 'scan opens the location step with a signed claim');
  r = await confirm(meena, L.claim, { lat: OFFICE.lat + 0.00045, lng: OFFICE.lng, acc: 15 });
  ok(r.status === 200 && /Checked in/.test(r.t) && /Location checked/.test(r.t), 'about 50 m away -> check-in recorded');
  const meenaId = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'meena@amdghr.local')!.id;
  const dist = dbm.get<Cols>('SELECT in_dist FROM attendance_punches WHERE employee_id=? ORDER BY id DESC LIMIT 1', meenaId)!.in_dist;
  ok(dist >= 30 && dist <= 70, `distance stored (${dist} m), not the coordinates`);
  const mp = dbm.get<Cols>('SELECT in_lat,in_lng FROM attendance_punches WHERE employee_id=? ORDER BY id DESC LIMIT 1', meenaId);
  ok(Math.abs(mp!.in_lat - (OFFICE.lat + 0.00045)) < 1e-6 && Math.abs(mp!.in_lng - OFFICE.lng) < 1e-6, 'scan position stored for the Administrator\'s view');
  L = await locate(ravi);
  r = await confirm(ravi, L.claim, { lat: OFFICE.lat + 0.02, lng: OFFICE.lng, acc: 10 }); ok(r.status === 400 && /m from the office screen/.test(r.t), 'about 2 km away -> rejected');
  r = await confirm(ravi, L.claim, { lat: OFFICE.lat, lng: OFFICE.lng, acc: 500 }); ok(r.status === 400 && /too imprecise/.test(r.t), 'very poor GPS accuracy -> rejected');
  r = await confirm(ravi, L.claim, { lat: '', lng: '', acc: '' }); ok(r.status === 400 && /location is needed/.test(r.t), 'no position sent -> rejected');
  r = await confirm(ravi, L.claim + 'x', { lat: OFFICE.lat, lng: OFFICE.lng, acc: 10 }); ok(r.status === 400 && /scan again/i.test(r.t), 'tampered claim rejected');
  const stolen = (await locate(meena)).claim;
  r = await confirm(ravi, stolen, { lat: OFFICE.lat, lng: OFFICE.lng, acc: 10 }); ok(r.status === 400 && /scan again/i.test(r.t), "someone else's claim rejected");
  r = await confirm(ravi, L.claim, { lat: OFFICE.lat + 0.0012, lng: OFFICE.lng, acc: 20 }); ok(r.status === 200 && /Checked in/.test(r.t), 'about 130 m away (inside 150 m) -> accepted');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='attendance_rejected' AND details LIKE '%location%'"), 'rejections are written to the audit log');
  r = await admin.get('/');
  ok(r.status === 200 && /Locations/.test(r.t) && /Office screen/.test(r.t) && /maps\?q=23\.0225/.test(r.t), 'admin dashboard shows the office screen location with a map link');
  ok(/Meena Coordinator/.test(r.t) && /Ravi Accountant/.test(r.t) && /<svg class="locplot"/.test(r.t), 'dashboard lists where staff scanned from, with a plot');
  r = await ad.get('/'); ok(!/Locations/.test(r.t), 'locations card is for Administration only');
  // ---------- "My current location" card
  r = await ravi.get('/'); ok(r.status === 200 && /id="myLoc"/.test(r.t) && /mylocation\.js/.test(r.t), 'staff dashboard has the My current location card');
  r = await admin.get('/'); ok(/id="myLoc"/.test(r.t) && /mlSetOffice/.test(r.t), 'admin dashboard has the card with a "use as office location" button');
  r = await dir.get('/'); ok(!/id="myLoc"/.test(r.t), 'card is not shown to Director');
  r = await ravi.get('/'); 
  jr = await ravi.json('/location/check', { lat: OFFICE.lat + 0.0003, lng: OFFICE.lng, acc: 10 });
  ok(jr.status === 200 && jr.j.office === 'screen' && jr.j.inside === true && jr.j.dist >= 20 && jr.j.dist <= 45 && jr.j.required === true, `staff near the office screen: ${jr.j.dist} m, inside`);
  jr = await ravi.json('/location/check', { lat: OFFICE.lat + 0.02, lng: OFFICE.lng, acc: 10 });
  ok(jr.j.inside === false && jr.j.dist > 2000 && /m from the office screen/.test(jr.j.note), `staff far away: ${jr.j.dist} m, outside`);
  jr = await ravi.json('/location/check', { lat: 'x', lng: 1, acc: 1 }); ok(jr.status === 400, 'invalid coordinates rejected');
  dbm.setSetting('office_lat', String(OFFICE.lat + 0.01)); dbm.setSetting('office_lng', String(OFFICE.lng));
  jr = await ravi.json('/location/check', { lat: OFFICE.lat + 0.01, lng: OFFICE.lng, acc: 5 });
  ok(jr.j.office === 'fixed' && jr.j.dist <= 2 && jr.j.inside === true, 'a fixed office location from Settings takes priority');
  r = await admin.get('/'); ok(/fixed in Settings/.test(r.t), 'admin map card names the fixed office location');
  dbm.setSetting('office_lat', ''); dbm.setSetting('office_lng', '');
  dbm.setSetting('location_check', '0');
  const dirLoc = await meena.get('/a/' + tok()); ok(/Too soon|Checked/.test(dirLoc.t), 'location check off -> scan records directly (no location step)');
  dbm.setSetting('location_check', '1');

  // ---------- deleting: saved locations, attendance records, staff
  const located = (id: number) => dbm.get<Cols>('SELECT COUNT(*) c FROM attendance_punches WHERE employee_id=? AND (in_lat IS NOT NULL OR out_lat IS NOT NULL OR in_dist IS NOT NULL)', id)!.c;
  ok(located(raviId) > 0 && located(meenaId) > 0, 'both people have saved scan locations before deleting');
  r = await ravi.post('/locations/delete', { scope: 'all' }); ok(r.status === 403 && located(raviId) > 0, 'staff cannot delete saved locations');
  await admin.get('/');
  r = await admin.post('/locations/delete', { scope: 'person', employee_id: String(raviId) });
  ok(located(raviId) === 0 && located(meenaId) > 0, "one person's saved locations deleted, others kept");
  ok(!!dbm.get<Cols>('SELECT 1 FROM attendance WHERE employee_id=?', raviId), 'attendance record kept after deleting locations');
  r = await admin.post('/locations/delete', { scope: 'older', days: '30' }); ok(located(meenaId) > 0, "'older than 30 days' does not remove today's");
  r = await admin.post('/locations/delete', { scope: 'today' }); ok(located(meenaId) === 0, "today's saved locations deleted");
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='locations_delete'"), 'location deletions are audited');

  r = await admin.get(`/attendance/manual?emp=${meenaId}&date=${T.today()}`); ok(/Delete this day's record/.test(r.t), 'manual page offers deleting an existing record');
  r = await admin.post('/attendance/delete', { employee_id: String(meenaId), date: T.today(), reason: '' }); ok(!!dbm.get<Cols>('SELECT 1 FROM attendance WHERE employee_id=? AND date=?', meenaId, T.today()), 'attendance delete needs a reason');
  r = await ravi.post('/attendance/delete', { employee_id: String(meenaId), date: T.today(), reason: 'x' }); ok(r.status === 403, 'staff cannot delete attendance');
  await admin.get('/attendance');
  r = await admin.post('/attendance/delete', { employee_id: String(meenaId), date: T.today(), reason: 'Test entry' });
  ok(!dbm.get<Cols>('SELECT 1 FROM attendance WHERE employee_id=? AND date=?', meenaId, T.today()) && dbm.get<Cols>('SELECT COUNT(*) c FROM attendance_punches WHERE employee_id=?', meenaId)!.c === 0, 'attendance record and its in/out pairs deleted');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='attendance_delete' AND details LIKE '%Test entry%'"), 'attendance deletion audited with the reason');

  // staff: create a throw-away person with linked data
  const tid = dbm.createEmployeeWithUser({ name: 'Temp Person', email: 'temp@amdghr.local', role: 'staff', password: 'Temp@12345', designation: 'Clerk', department: 'Operations', mustChange: 0 });
  const tcode = dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', tid)!.emp_code;
  const tuser = dbm.get<Cols>('SELECT id FROM users WHERE employee_id=?', tid)!.id;
  const tAtt = dbm.run("INSERT INTO attendance(employee_id,date,check_in,status,source) VALUES(?,?,?,?,?)", tid, T.today(), '09:00:00', 'Present', 'qr').lastInsertRowid;
  dbm.run('INSERT INTO attendance_punches(attendance_id,employee_id,date,in_time) VALUES(?,?,?,?)', tAtt, tid, T.today(), '09:00:00');
  const tLeave = dbm.run("INSERT INTO leave_applications(employee_id,leave_type_id,from_date,to_date,days,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?)", tid, 1, iso(d), iso(d), 1, 'temp', 'pending', T.stamp()).lastInsertRowid;
  dbm.run('INSERT INTO leave_approvals(application_id,user_id,level,action,created_at) VALUES(?,?,?,?,?)', tLeave, tuser, 0, 'submitted', T.stamp());
  dbm.run("INSERT INTO stored_files(name,mime,size,data,created_at) VALUES(?,?,?,?,?)", 'tempphoto.png', 'image/png', 3, Buffer.from('abc'), T.stamp());
  dbm.run('UPDATE employees SET photo=? WHERE id=?', 'tempphoto.png', tid);
  dbm.run('INSERT INTO notifications(user_id,title,created_at) VALUES(?,?,?)', tuser, 'hi', T.stamp());
  dbm.run('UPDATE employees SET reporting_officer_id=? WHERE id=?', tid, raviId);
  const tempExists = () => dbm.get<Cols>('SELECT COUNT(*) c FROM employees WHERE id=?', tid)!.c;
  await admin.get('/staff/' + tid);
  r = await admin.get('/staff/' + tid); ok(/Delete this staff record/.test(r.t), 'staff profile shows the delete section to Administration');
  r = await ravi.post(`/staff/${tid}/delete`, { confirm: tcode, reason: 'x' }); ok(r.status === 403 && tempExists() === 1, 'staff cannot delete a staff record');
  r = await admin.post(`/staff/${tid}/delete`, { confirm: 'WRONG', reason: 'x' }); ok(tempExists() === 1, 'wrong Employee ID confirmation blocks the delete');
  r = await admin.post(`/staff/${tid}/delete`, { confirm: tcode, reason: '' }); ok(tempExists() === 1, 'delete needs a reason');
  const adminEmpId = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'admin@amdghr.local')!.id;
  r = await admin.post(`/staff/${adminEmpId}/delete`, { confirm: dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', adminEmpId)!.emp_code, reason: 'x' }); ok(dbm.get<Cols>('SELECT COUNT(*) c FROM employees WHERE id=?', adminEmpId)!.c === 1, 'you cannot delete your own account');
  r = await admin.post(`/staff/${tid}/delete`, { confirm: tcode.toLowerCase(), reason: 'Left the organisation' });
  const gone = (sql: string) => dbm.get<Cols>(sql, tid)!.c === 0;
  ok(tempExists() === 0 && gone('SELECT COUNT(*) c FROM users WHERE employee_id=?') && gone('SELECT COUNT(*) c FROM attendance WHERE employee_id=?') && gone('SELECT COUNT(*) c FROM attendance_punches WHERE employee_id=?') && gone('SELECT COUNT(*) c FROM leave_applications WHERE employee_id=?') && gone('SELECT COUNT(*) c FROM leave_balances WHERE employee_id=?'), 'staff record and all linked data permanently deleted');
  ok(dbm.get<Cols>("SELECT COUNT(*) c FROM leave_approvals WHERE application_id=?", tLeave)!.c === 0 && dbm.get<Cols>("SELECT COUNT(*) c FROM stored_files WHERE name='tempphoto.png'")!.c === 0 && dbm.get<Cols>('SELECT COUNT(*) c FROM notifications WHERE user_id=?', tuser)!.c === 0, 'their leave history, photo file and notifications deleted too');
  ok(dbm.get<Cols>('SELECT reporting_officer_id r FROM employees WHERE id=?', raviId)!.r === null, 'people who reported to them are left without a reporting officer');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='staff_delete' AND details LIKE '%Left the organisation%'"), 'staff deletion audited with the reason');
  const gl = C(); r = await gl.login('temp@amdghr.local', 'Temp@12345'); ok(r.status === 401, 'deleted person can no longer sign in');

  // ---------- reports & access control
  for (const [p, t] of [['/reports/register', 'text/html'], ['/reports/register?format=xlsx', 'sheet'], ['/reports/register?format=pdf', 'pdf'], ['/reports/daily?format=pdf', 'pdf'], ['/reports/yearly?format=xlsx', 'sheet'], ['/reports/leavebalance?format=pdf', 'pdf'], ['/reports/leaveregister?format=xlsx', 'sheet'], ['/reports/exceptions?type=missing&format=xlsx', 'sheet']]) {
    r = await admin.get(p); ok(r.status === 200 && r.type.includes(t), `report ${p}`);
  }
  r = await ad.get('/reports/register?format=xlsx'); ok(r.status === 403, 'AD export blocked by default permission');
  for (const p of ['/staff', '/settings', '/audit', '/attendance/session', '/leave/approvals']) { r = await ravi.get(p); ok(r.status === 403, `staff blocked from ${p}`); }
  await admin.post('/staff/6/status', { status: 'inactive' });
  const g = C(); r = await g.login('kiran@amdghr.local', 'Demo@12345'); ok(r.status === 401, 'inactive user cannot log in');
  await admin.post('/settings/general', { org_name: 'AMDG HRMS', tagline: 'T', office_start: '09:30', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: ['1', '2', '3', '4', '5', '6'], qr_refresh_seconds: '45', approval_mode: 'either', allowed_ip_prefixes: '', location_check: '1', location_radius_m: '150' });
  ok(dbm.setting('approval_mode') === 'either' && dbm.setting('office_start') === '09:30', 'settings saved');
  // ---------- office map picker (Settings)
  r = await admin.get('/settings');
  ok(/id="officeMap"/.test(r.t) && /office-map\.js/.test(r.t) && /leaflet\.js/.test(r.t) && /leaflet\.css/.test(r.t), 'settings page has the office map picker');
  for (const f of ['leaflet.js', 'leaflet.css', 'images/marker-icon.png']) { const a = await admin.get('/static/vendor/leaflet/' + f); ok(a.status === 200, `map asset served: ${f}`); }
  const hdr = (await fetch(base + '/login')).headers.get('content-security-policy') || '';
  ok(/img-src[^;]*tile\.openstreetmap\.org/.test(hdr) && /connect-src[^;]*nominatim\.openstreetmap\.org/.test(hdr) && /script-src 'self'(;|$)/.test(hdr), 'CSP allows map tiles and address search but still no outside scripts');
  const good = { org_name: 'AMDG HRMS', tagline: 'T', office_start: '09:30', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: ['1', '2', '3', '4', '5', '6'], qr_refresh_seconds: '45', approval_mode: 'either', allowed_ip_prefixes: '', location_check: '1', location_radius_m: '150' };
  await admin.get('/settings');
  r = await admin.post('/settings/general', { ...good, office_lat: '23.022500', office_lng: '72.571400' });
  ok(dbm.setting('office_lat') === '23.022500' && dbm.setting('office_lng') === '72.571400', 'office location picked on the map is saved');
  r = await admin.get('/settings'); ok(/value="23\.022500"/.test(r.t), 'the saved office location is shown again (and centres the map)');
  r = await admin.post('/settings/general', { ...good, office_lat: '95', office_lng: '72.5' });
  ok(dbm.setting('office_lat') === '23.022500', 'an impossible latitude is rejected and the old value kept');
  r = await admin.post('/settings/general', { ...good, office_lat: '', office_lng: '' });
  ok(dbm.setting('office_lat') === '' && dbm.setting('office_lng') === '', 'clearing the pin goes back to the QR screen location');

  r = await admin.post('/announcements', { title: 'Hello', body: 'Test', department_id: '' }); ok(r.status === 302, 'announcement posted');
  r = await admin.post('/calendar', { title: 'Holiday X', type: 'holiday', start_date: iso(d), end_date: '', notify: '1' }); ok(r.status === 302, 'calendar entry added');
  r = await admin.get('/audit'); ok(/attendance_checkin/.test(r.t), 'audit log has check-in');

  // ---------- delete leave history (Administration)
  const d40 = new Date(); d40.setUTCDate(d40.getUTCDate() + 40);
  while ([0, 6].includes(d40.getUTCDay())) d40.setUTCDate(d40.getUTCDate() + 1); // a weekday
  const ld = iso(d40), ly = Number(ld.slice(0, 4));
  const rid = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'ravi@amdghr.local')!.id;
  const lbal = () => dbm.get<Cols>('SELECT used,pending FROM leave_balances WHERE employee_id=? AND leave_type_id=1 AND year=?', rid, ly) || { used: 0, pending: 0 };
  const b0 = lbal();
  await ravi.get('/leave/apply');
  r = await ravi.post('/leave/apply', { leave_type_id: '1', from_date: ld, to_date: ld, reason: 'delete test A' });
  const lidA = Number(r.loc!.split('/').pop());
  await ad.get('/leave/' + lidA); await ad.post(`/leave/${lidA}/action`, { action: 'approve', remarks: 'ok' });
  await dir.get('/leave/' + lidA); await dir.post(`/leave/${lidA}/action`, { action: 'approve', remarks: 'ok' });
  ok(dbm.get<Cols>('SELECT status FROM leave_applications WHERE id=?', lidA)!.status === 'approved' && lbal().used === b0.used + 1, 'test leave approved and deducted (settings mode: either)');
  await admin.get('/leave/' + lidA);
  r = await admin.get('/leave/' + lidA); ok(/Delete this application/.test(r.t), 'admin sees the delete option on a leave application');
  r = await dir.get('/leave/' + lidA); ok(!/Delete this application/.test(r.t), 'Director does not see the delete option');
  r = await ravi.post(`/leave/${lidA}/delete`, { reason: 'x' }); ok(r.status === 403 && !!dbm.get<Cols>('SELECT 1 FROM leave_applications WHERE id=?', lidA), 'staff cannot delete leave');
  r = await dir.post(`/leave/${lidA}/delete`, { reason: 'x' }); ok(r.status === 403, 'Director cannot delete leave');
  await admin.post(`/leave/${lidA}/delete`, { reason: '' }); ok(!!dbm.get<Cols>('SELECT 1 FROM leave_applications WHERE id=?', lidA), 'leave delete needs a reason');
  await admin.post(`/leave/${lidA}/delete`, { reason: 'Test data' });
  ok(!dbm.get<Cols>('SELECT 1 FROM leave_applications WHERE id=?', lidA) && dbm.get<Cols>('SELECT COUNT(*) c FROM leave_approvals WHERE application_id=?', lidA)!.c === 0, 'leave application and its approval trail deleted');
  ok(lbal().used === b0.used && lbal().pending === b0.pending, 'deleting approved leave gives the balance back');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='leave_delete' AND details LIKE '%Test data%'"), 'leave deletion audited with the reason');
  // bulk: one pending + one rejected
  const d41 = new Date(d40); d41.setUTCDate(d41.getUTCDate() + 7); const d42 = new Date(d40); d42.setUTCDate(d42.getUTCDate() + 14);
  await ravi.get('/leave/apply');
  r = await ravi.post('/leave/apply', { leave_type_id: '1', from_date: iso(d41), to_date: iso(d41), reason: 'delete test B' }); const lidB = Number(r.loc!.split('/').pop());
  r = await ravi.post('/leave/apply', { leave_type_id: '1', from_date: iso(d42), to_date: iso(d42), reason: 'delete test C' }); const lidC = Number(r.loc!.split('/').pop());
  await ad.get('/leave/' + lidC); await ad.post(`/leave/${lidC}/action`, { action: 'reject', remarks: 'no' });
  ok(lbal().pending === b0.pending + 1, 'one pending day is reserved before deleting');
  r = await admin.get('/leave/approvals?tab=all'); ok(/name="ids" value="\d+" form="bulkForm"/.test(r.t) && /Delete selected/.test(r.t) && /data-select-all="ids"/.test(r.t), 'approvals list has checkboxes and a Delete selected bar for admin');
  r = await dir.get('/leave/approvals?tab=all'); ok(!/Delete selected/.test(r.t), 'Director does not get the bulk delete bar');
  await admin.post('/leave/delete-selected', { ids: [String(lidB), String(lidC)], reason: '' }); ok(!!dbm.get<Cols>('SELECT 1 FROM leave_applications WHERE id=?', lidB), 'bulk delete needs a reason');
  await admin.post('/leave/delete-selected', { ids: [String(lidB), String(lidC)], reason: 'Cleanup' });
  ok(!dbm.get<Cols>('SELECT 1 FROM leave_applications WHERE id IN (?,?)', lidB, lidC) && lbal().pending === b0.pending, 'selected applications deleted and the pending day released');

  // ---------- notification history
  const mid = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'meena@amdghr.local')!.id;
  const uid = (eid: number) => dbm.get<Cols>('SELECT id FROM users WHERE employee_id=?', eid)!.id;
  const addN = (u: number, read: number, at: string) => dbm.run('INSERT INTO notifications(user_id,title,is_read,created_at) VALUES(?,?,?,?)', u, 'n', read, at).lastInsertRowid;
  const n1 = addN(uid(rid), 0, T.stamp()), n2 = addN(uid(rid), 1, T.stamp()), n3 = addN(uid(rid), 1, '2020-01-01 10:00:00'), m1 = addN(uid(mid), 1, '2020-01-01 10:00:00'), m2 = addN(uid(mid), 0, T.stamp());
  const has = (id: number | bigint | undefined) => !!dbm.get<Cols>('SELECT 1 FROM notifications WHERE id=?', id);
  r = await ravi.get('/notifications'); ok(/Delete this notification/.test(r.t) && /Delete read/.test(r.t) && !/for everyone/.test(r.t), 'notification page offers delete; the everyone-option is admin only');
  await ravi.post(`/notifications/${n1}/delete`, {}); ok(!has(n1), 'a person can delete their own notification');
  await ravi.post(`/notifications/${m2}/delete`, {}); ok(has(m2), "a person cannot delete someone else's notification");
  await ravi.post('/notifications/clear', { scope: 'read' }); ok(!has(n2) && !has(n3) && has(m1), "'Delete read' removes only my read notifications");
  const n4 = addN(uid(rid), 0, T.stamp());
  await ravi.post('/notifications/clear', { scope: 'all' }); ok(!has(n4) && has(m1) && has(m2), "'Delete all' removes only my notifications");
  r = await ravi.post('/notifications/admin-clear', { scope: 'all' }); ok(r.status === 403 && has(m2), 'staff cannot clear everyone\'s notifications');
  r = await admin.get('/notifications'); ok(/for everyone/.test(r.t), 'admin sees the notification history controls');
  await admin.post('/notifications/admin-clear', { scope: 'older', days: '30' }); ok(!has(m1) && has(m2), 'admin: older than 30 days removed, recent kept');
  await admin.post('/notifications/admin-clear', { scope: 'all' }); ok(dbm.get<Cols>('SELECT COUNT(*) c FROM notifications')!.c === 0, 'admin: delete everyone\'s notifications');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='notifications_clear'"), 'notification clearing is audited');

  // ---------- show/hide password
  const appJs = (await C().get('/static/js/app.js')).t, css = (await C().get('/static/css/app.css')).t;
  ok(/input\[type="password"\]/.test(appJs) && /pw-eye/.test(appJs) && /\.pw-eye/.test(css), 'show/hide password button code and styles are shipped');
  r = await C().get('/login'); ok(/type="password"/.test(r.t) && /\/static\/js\/app\.js/.test(r.t), 'login page has a password box and loads the script that adds the eye button');
  r = await admin.get('/account/password'); ok((r.t.match(/type="password"/g) || []).length === 3, 'change-password page has three password boxes (all get the eye)');

  // ---------- repeated or odd query values must not crash a page
  type Page = { t: string };
  const names = (page: Page) => ['Ravi Accountant', 'Kiran'].filter((n) => new RegExp('<b>' + n).test(page.t));
  r = await admin.get('/staff?status=inactive&status=active'); ok(r.status === 200 && names(r).join() === 'Kiran', 'staff list: a repeated status uses the first value');
  for (const p of ['/staff?dept=abc', '/staff?dept=1e999', '/staff?desig=1.5', '/staff?dept=1&dept=2', '/directory?dept=abc', '/attendance?dept=1e999', '/calendar?dept=1.5', '/reports/register?dept=1e999', '/reports/daily?dept=1.5', '/reports/yearly?dept=1e999', '/reports/leavebalance?dept=1.5', '/reports/leaveregister?dept=1e999', '/reports/exceptions?dept=1.5', '/attendance/manual?emp=1&emp=2', '/attendance/manual?emp=abc', '/calendar?date=9999-99-99', '/staff/1?month=9999-99']) {
    r = await admin.get(p); ok(r.status === 200, `odd query value: GET ${p} -> ${r.status}`);
  }
  r = await admin.get('/audit?action=staff_delete&action=nothing'); ok(r.status === 200 && /class="badge">staff_delete</.test(r.t), 'audit log: a repeated action uses the first value');
  for (const page of ['1e999', '1.01', '1e30']) { r = await admin.get('/audit?page=' + page); ok(r.status === 200 && /Page 1 of/.test(r.t), `audit log: page=${page} shows page 1`); }

  // ---------- a company name sent twice
  await admin.get('/settings');
  r = await admin.post('/settings/general', { ...good, org_name: ['First', 'Second'] });
  ok(r.status === 302 && dbm.setting('org_name') === 'AMDG HRMS', 'company name sent twice is refused, not a crash');
  r = await admin.get('/settings'); ok(/Organisation name is required/.test(r.t), 'and the reason is shown');

  // ---------- ID card button only for those who may open the card
  await dir.get('/'); await ad.get('/');
  const cardLink = (page: Page, id: number) => page.t.includes('href="/idcard/' + id + '"');
  for (const [who, client] of [['Director', dir], ['Assistant Director', ad]] as const) {
    r = await client.get('/staff/' + adminEmpId); ok(r.status === 200 && !cardLink(r, adminEmpId), who + ' gets no ID card button on someone else\'s profile');
  }
  const dirEmpId = dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'director@amdghr.local')!.id;
  r = await dir.get('/staff/' + dirEmpId); ok(cardLink(r, dirEmpId), 'Director still gets the button on their own profile');
  r = await admin.get('/staff/' + dirEmpId); ok(cardLink(r, dirEmpId), 'Administration still gets the button on any profile');

  // ---------- changing the password signs out the other devices only
  const here = C(); await here.login('meena@amdghr.local', 'Demo@12345');
  const there = C(); await there.login('meena@amdghr.local', 'Demo@12345');
  ok((await there.get('/notifications')).status === 200, 'second device is signed in');
  await here.get('/account/password');
  r = await here.post('/account/password', { current: 'Demo@12345', next: 'Meena@54321', confirm: 'Meena@54321' }); ok(r.status === 302 && r.loc === '/', 'password changed');
  r = await here.get('/notifications'); ok(r.status === 200, 'the session that changed the password stays signed in');
  r = await there.get('/notifications'); ok(r.status === 302 && r.loc === '/login', 'other sessions are signed out');
  r = await ravi.get('/notifications'); ok(r.status === 200, 'other people stay signed in');

  // ---------- date limits are checked before any list of dates is built
  const realRange = T.range;
  let longest = 0; // most days any request listed
  T.range = (a: string, b: string) => { const days = realRange(a, b); longest = Math.max(longest, days.length); return days; };
  r = await ravi.get('/leave/preview?from=2026-01-01&to=2999-12-31');
  ok(r.status === 200 && JSON.parse(r.t).days === 0 && longest <= 366, `leave preview refuses a huge range without listing it (${longest} days listed)`);
  r = await ravi.get('/leave/preview?from=2026-01-01&to=2027-01-02'); ok(JSON.parse(r.t).days === 0, 'preview: 367 days is over the limit');
  r = await ravi.get('/leave/preview?from=2026-01-01&to=2027-01-01'); ok(JSON.parse(r.t).days > 0, 'preview: 366 days is still counted');
  longest = 0;
  await ravi.get('/leave/apply');
  r = await ravi.post('/leave/apply', { leave_type_id: '1', from_date: T.today(), to_date: '2999-12-31', reason: 'too long' });
  ok(r.status === 422 && /more than 180 days/.test(r.t) && longest <= 366, `leave application refuses a huge range without listing it (${longest} days listed)`);
  T.range = realRange;
  // run apart with a time limit: a loop that never ends must fail the test, not hang it
  const ends = (a: string, b: string) => new Promise<boolean>((done) => execFile(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../src/time'))}).default.range('${a}','${b}')`], { timeout: 5000 }, (err) => done(!err)));
  ok(await ends('9999-12-31', '9999-12-31'), 'a date range ending on 9999-12-31 finishes');
  ok(await ends('-000001-12', '0000-01-02'), 'a date range starting before year 0 finishes');

  // ---------- the scan page reads the QR links the server makes (runs the real public/js/scan.js)
  const scanJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'scan.js'), 'utf8');
  const openedFor = (data: string) => { // feed one decoded QR through the photo option; returns where the browser is sent
    interface Stub { hidden: boolean; files: object[]; on: Record<string, () => void>; addEventListener(t: string, f: () => void): void; getAttribute(): string; getContext(): object }
    const els: Record<string, Stub> = {};
    const el = (): Stub => ({ hidden: true, files: [{}], on: {}, addEventListener(t, f) { this.on[t] = f; }, getAttribute: () => '', getContext: () => ({ drawImage() {}, getImageData: () => ({}) }) });
    const window = { addEventListener() {}, jsQR: () => ({ data }), location: { href: '' } };
    vm.runInNewContext(scanJs, {
      window, navigator: {}, document: { getElementById: (id: string) => els[id] || (els[id] = el()) },
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
      Image: class { width = 0; height = 0; onload = () => {}; set src(_v: string) { this.width = this.height = 100; this.onload(); } },
    });
    els.qrPhoto!.on.change!();
    return window.location.href;
  };
  const scanReq = { protocol: 'https', hostname: 'hr.example.test', headers: { host: 'hr.example.test' }, get: () => 'hr.example.test', app: { locals: {} } } as unknown as Parameters<typeof qr.scanUrl>[0];
  for (const slug of ['abc', 'demo', 'a-very-long-company-code-30chr']) {
    const token = crypto.randomBytes(24).toString('base64url');
    const url = tenant.runAs({ ...company, slug }, () => qr.scanUrl(scanReq, token));
    ok(openedFor(url) === `/a/${slug}.${token}`, `scan page opens the QR link for a ${slug.length}-character company code`);
  }
  ok(openedFor('https://example.test/somewhere-else') === '', 'scan page ignores a QR code that is not an attendance link');

  // ---------- per-person working hours and work days (independent of today's date and time)
  {
    const today = T.today();
    const add = T.addDays;
    const noHoliday = (a: string, b = a) => !dbm.get("SELECT 1 FROM calendar_events WHERE type='holiday' AND start_date<=? AND COALESCE(end_date,start_date)>=?", b, a);
    const person = (name: string, email: string) => dbm.createEmployeeWithUser({ name, email, role: 'staff', password: 'Sched@12345', designation: 'Clerk', department: 'Operations', mustChange: 0 });
    const five = person('Five Day', 'five@amdghr.local'), six = person('Six Day', 'six@amdghr.local');
    const fiveC = C(), sixC = C();
    await fiveC.login('five@amdghr.local', 'Sched@12345'); await sixC.login('six@amdghr.local', 'Sched@12345');
    const insert = (id: number, from: string, start: string | null, end: string | null, days: string | null) =>
      dbm.run('INSERT INTO employee_schedules(employee_id,effective_from,start_time,end_time,working_days,created_at) VALUES(?,?,?,?,?,?)', id, from, start, end, days, T.stamp());
    const rowsOf = (id: number) => dbm.get<Cols>('SELECT COUNT(*) c FROM employee_schedules WHERE employee_id=?', id)!.c;
    const total = () => dbm.get<Cols>('SELECT COUNT(*) c FROM employee_schedules')!.c;

    // a past Friday-to-Monday with no holidays, plus the week before it
    let sat = add(today, -3);
    while (T.dow(sat) !== 6) sat = add(sat, -1);
    while (!noHoliday(add(sat, -8), add(sat, 2))) sat = add(sat, -7);
    const fri = add(sat, -1), sun = add(sat, 1), mon = add(sat, 2);
    insert(five, fri, '08:00', '16:00', '1,2,3,4,5'); // past rows can only be created directly, not through the form

    let s = schedule.scheduleFor(six, today);
    ok(s.start === '09:30' && s.end === '18:00' && s.days.join() === '1,2,3,4,5,6' && !s.custom, 'no schedule -> organisation defaults');
    s = schedule.scheduleFor(five, add(fri, -1)); ok(s.start === '09:30' && !s.custom, 'before effective_from the defaults apply');
    s = schedule.scheduleFor(five, fri); ok(s.start === '08:00' && s.end === '16:00' && s.days.join() === '1,2,3,4,5' && s.custom, 'from effective_from the personal schedule applies');

    ok(status.flagsFor(five, fri, '09:00:00', null).late === 1 && status.flagsFor(six, fri, '09:00:00', null).late === 0, 'the same check-in is late for one person and not another');
    ok(status.flagsFor(five, fri, null, '17:00:00').early === 0 && status.flagsFor(six, fri, null, '17:00:00').early === 1, 'early departure follows the personal end time');
    await admin.get('/attendance');
    for (const id of [five, six]) await admin.post('/attendance/manual', { employee_id: String(id), date: fri, status: 'Present', check_in: '09:00', check_out: '17:00', reason: 'schedule test' });
    const flags = (id: number, d: string) => { const a = dbm.get<{ late: number; early: number }>('SELECT late,early FROM attendance WHERE employee_id=? AND date=?', id, d)!; return `${a.late}${a.early}`; };
    ok(flags(five, fri) === '10' && flags(six, fri) === '01', 'manual entry uses each person\'s timings');
    dbm.run('DELETE FROM attendance_punches WHERE employee_id IN (?,?)', five, six);
    dbm.run('DELETE FROM attendance WHERE employee_id IN (?,?)', five, six);

    const codes = (id: number, dates: string[]) => dates.map((d) => status.matrix([id], [d]).get(id)!.get(d)!.code).join();
    const mx = status.matrix([five, six], [add(sat, -7), sat]);
    ok(mx.get(five)!.get(sat)!.code === 'W' && mx.get(six)!.get(sat)!.code === 'A', 'work days differ per person (W for one, A for the other)');
    ok(mx.get(five)!.get(add(sat, -7))!.code === 'A', 'dates before effective_from keep the default work days');

    for (const id of [five, six]) dbm.run("INSERT INTO leave_applications(employee_id,leave_type_id,from_date,to_date,days,reason,status,created_at) VALUES(?,1,?,?,1,'span','approved',?)", id, fri, mon, T.stamp());
    ok(codes(five, [fri, sat, sun, mon]) === 'L,W,W,L', 'leave spanning weekly offs shows W (5-day person)');
    ok(codes(six, [fri, sat, sun, mon]) === 'L,L,W,L', 'leave spanning weekly offs shows W (6-day person)');
    const hid = dbm.run("INSERT INTO calendar_events(title,type,start_date,created_at) VALUES('Sched holiday','holiday',?,?)", mon, T.stamp()).lastInsertRowid!;
    ok(codes(five, [mon]) === 'H', 'leave on a holiday shows H');
    ok(status.totals(status.matrix([five], [fri, sat, sun, mon]).get(five)!).L === 1, 'holidays and weekly offs are not counted as leave days');
    dbm.run('DELETE FROM calendar_events WHERE id=?', hid);
    dbm.run("INSERT INTO attendance(employee_id,date,check_in,check_out,status,source,total_minutes) VALUES(?,?,'09:00:00','17:00:00','Present','manual',480)", five, sat);
    ok(codes(five, [sat]) === 'P', 'attendance on a day off during leave is still shown as present');
    dbm.run('DELETE FROM attendance WHERE employee_id=?', five);
    dbm.run('DELETE FROM leave_applications WHERE employee_id IN (?,?)', five, six);

    // a department's holiday is a holiday for that department only
    const other = dbm.createEmployeeWithUser({ name: 'Other Dept', email: 'otherdept@amdghr.local', role: 'staff', password: 'Sched@12345', department: 'Accounts', mustChange: 0 });
    const otherC = C(); await otherC.login('otherdept@amdghr.local', 'Sched@12345');
    const ops = dbm.get<Cols>("SELECT id FROM departments WHERE name='Operations'")!.id;
    const deptHoliday = (date: string) => dbm.run("INSERT INTO calendar_events(title,type,start_date,department_id,created_at) VALUES('Ops only','holiday',?,?,?)", date, ops, T.stamp()).lastInsertRowid!;
    let dh = deptHoliday(mon);
    ok(codes(six, [mon]) === 'H', "a department holiday is a holiday in that department's register");
    ok(codes(other, [mon]) === 'A', 'and not in the register of another department');
    const both = status.matrix([six, other], [mon]);
    ok(both.get(six)!.get(mon)!.code === 'H' && both.get(other)!.get(mon)!.code === 'A', 'also when both are resolved together');
    dbm.run('DELETE FROM calendar_events WHERE id=?', dh);
    dh = deptHoliday(today);
    r = await sixC.get('/'); ok(/>Holiday</.test(r.t) && !/Not checked in today/.test(r.t), "a department holiday shows on that department's dashboard");
    r = await otherC.get('/'); ok(!/>Holiday</.test(r.t), "and not on another department's");
    r = await admin.get('/'); ok(!/attendance is not expected/.test(r.t) || T.dow(today) === 0, "one department's holiday does not switch off the administrator's day");
    dbm.run('DELETE FROM calendar_events WHERE id=?', dh);

    // leave day counts in a future week without holidays
    let wk = add(today, 14);
    while (T.dow(wk) !== 1) wk = add(wk, 1);
    while (!noHoliday(wk, add(wk, 6))) wk = add(wk, 7);
    const preview = async (c: Client, a: string, b: string) => (JSON.parse((await c.get(`/leave/preview?from=${a}&to=${b}`)).t) as { days: number }).days;
    ok(await preview(fiveC, wk, add(wk, 6)) === 5 && await preview(sixC, wk, add(wk, 6)) === 6, 'a full week counts 5 leave days for a 5-day person, 6 for a 6-day person');
    await fiveC.get('/leave/apply'); await sixC.get('/leave/apply');
    r = await fiveC.post('/leave/apply', { leave_type_id: '1', from_date: add(wk, 5), to_date: add(wk, 6), reason: 'weekend' });
    ok(r.status === 422 && /non-working days/.test(r.t), 'a range made only of days off is rejected');
    r = await sixC.post('/leave/apply', { leave_type_id: '1', from_date: add(wk, 5), to_date: add(wk, 6), reason: 'weekend' });
    ok(r.status === 302 && dbm.get<{ days: number }>('SELECT days FROM leave_applications WHERE employee_id=?', six)!.days === 1, 'the same range is one leave day for a 6-day person');

    // leave day counts skip a department holiday for that department only; saved applications keep their count
    {
      let w = add(wk, 7);
      while (!noHoliday(w, add(w, 6))) w = add(w, 7);
      const tue = add(w, 1), wed = add(w, 2), thu = add(w, 3);
      const otherId = other;
      const balance = (id: number) => { const b = dbm.get<Cols>('SELECT used,pending FROM leave_balances WHERE employee_id=? AND leave_type_id=1 AND year=?', id, Number(w.slice(0, 4))); return b ? `${b.used}/${b.pending}` : '0/0'; };
      const apply = async (c: Client, a: string, b: string) => { await c.get('/leave/apply'); return c.post('/leave/apply', { leave_type_id: '1', from_date: a, to_date: b, reason: 'dept holiday' }); };
      const appOf = (id: number) => dbm.get<Cols & { days: number }>('SELECT id,days,status FROM leave_applications WHERE employee_id=? ORDER BY id DESC LIMIT 1', id)!;
      const opsDay = deptHoliday(wed);
      ok(await preview(sixC, w, add(w, 4)) === 4, 'the live preview skips a holiday of your own department');
      ok(await preview(otherC, w, add(w, 4)) === 5, "but counts another department's holiday as a leave day");
      r = await apply(sixC, wed, wed); ok(r.status === 422 && /non-working days/.test(r.t), 'no leave is needed on your own department holiday');
      r = await apply(otherC, wed, wed); ok(r.status === 302 && appOf(otherId).days === 1, "leave on another department's holiday is counted and saved");
      const companyDay = dbm.run("INSERT INTO calendar_events(title,type,start_date,created_at) VALUES('All','holiday',?,?)", thu, T.stamp()).lastInsertRowid!;
      ok(await preview(sixC, w, add(w, 4)) === 3 && await preview(otherC, w, add(w, 4)) === 4, 'a company-wide holiday is skipped for everyone');
      dbm.run('DELETE FROM calendar_events WHERE id=?', companyDay);

      // holidays added or removed afterwards change no saved count, and cancel / reject / approve move exactly that count
      const start = balance(otherId);
      r = await apply(otherC, tue, thu);
      ok(r.status === 422, 'overlapping application refused');
      const later = add(w, 4);
      await apply(otherC, later, add(later, 1));
      const two = appOf(otherId);
      const added = dbm.run("INSERT INTO calendar_events(title,type,start_date,created_at) VALUES('Added later','holiday',?,?)", later, T.stamp()).lastInsertRowid!;
      ok(two.days === 2 && appOf(otherId).days === 2, 'a saved application keeps its day count');
      await dir.get('/leave/' + two.id); await dir.post(`/leave/${two.id}/action`, { action: 'approve', remarks: 'ok' });
      const approved = appOf(otherId).status === 'approved';
      await admin.get('/leave/' + two.id); await admin.post(`/leave/${two.id}/cancel`, {});
      ok(approved && appOf(otherId).status === 'cancelled' && balance(otherId) === start, 'approving then cancelling it leaves the balance where it was');
      await apply(otherC, add(w, 5), add(w, 5));
      const one = appOf(otherId);
      await dir.get('/leave/' + one.id); await dir.post(`/leave/${one.id}/action`, { action: 'reject', remarks: 'no' });
      ok(appOf(otherId).status === 'rejected' && balance(otherId) === start, 'and so does rejecting one');
      dbm.run('DELETE FROM calendar_events WHERE id IN (?,?)', added, opsDay);
    }

    // only Administration can change timings
    const form = { effective_from: today, start_time: '11:00', end_time: '19:00', days_mode: 'custom', working_days: ['1', '2'] };
    let before = total();
    for (const [label, email] of [['Director', 'director@amdghr.local'], ['Assistant Director', 'ad@amdghr.local']] as const) {
      const c = C(); await c.login(email, 'Demo@12345');
      r = await c.post(`/staff/${six}/schedule`, form);
      ok(r.status === 403 && total() === before, `${label} cannot change working hours`);
    }
    await sixC.get(`/staff/${six}`);
    r = await sixC.post(`/staff/${six}/schedule`, form); ok(r.status === 403 && total() === before, 'staff cannot change their own working hours');
    r = await sixC.post(`/staff/${five}/schedule`, form); ok(r.status === 403 && total() === before, 'staff cannot change anyone else\'s working hours');
    r = await sixC.post(`/staff/${six}`, { mobile: '9000000001', ...form });
    ok(r.status === 302 && total() === before && dbm.setting('office_start') === '09:30' && !schedule.scheduleFor(six, today).custom, 'schedule fields posted with the own-profile form are ignored');
    r = await sixC.get(`/staff/${six}`); ok(r.status === 200 && /Work schedule/.test(r.t) && !/Save schedule/.test(r.t), 'staff see their schedule read-only');

    r = await admin.get(`/staff/${six}`); ok(/Save schedule/.test(r.t), 'the administrator gets the schedule form');
    const bad: [Record<string, string | string[]>, string][] = [
      [{ effective_from: add(today, -1) }, 'a past date'], [{ effective_from: '2030-02-30' }, 'a date that does not exist'], [{ effective_from: '' }, 'a missing date'],
      [{ start_time: '25:00' }, 'an impossible time'], [{ end_time: '' }, 'only one of the two times'], [{ end_time: '11:00' }, 'an end time that is not after the start'],
      [{ working_days: [] }, 'custom days with none selected'], [{ working_days: ['1', '9'] }, 'an unknown weekday'], [{ days_mode: '' }, 'no days mode'],
    ];
    for (const [change, label] of bad) {
      r = await admin.post(`/staff/${six}/schedule`, { ...form, ...change });
      ok(r.status === 302 && total() === before, `rejected: ${label}`);
    }
    r = await admin.post('/staff/999999/schedule', form); ok(r.status === 404 && total() === before, 'rejected: unknown employee');

    // bodies the form never sends: CSRF token in the header, then no body, multipart or JSON with non-string values
    const send = (body?: string | FormData, type?: string) => fetch(`${base}/staff/${six}/schedule`, { method: 'POST', redirect: 'manual', body,
      headers: { Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; '), 'X-CSRF-Token': admin.csrf, ...(type ? { 'Content-Type': type } : {}) } });
    const multipart = new FormData(); multipart.append('effective_from', today); multipart.append('days_mode', 'default');
    const obj = { toString: 1 };
    const json = (change: object): [string, string] => [JSON.stringify({ ...form, ...change }), 'application/json'];
    const odd: [[(string | FormData)?, string?], string][] = [
      [[], 'no body'], [[multipart], 'a multipart body'],
      [json({ effective_from: obj }), 'an object as the date'], [json({ effective_from: [today] }), 'a list as the date'],
      [json({ start_time: obj }), 'an object as the check-in time'], [json({ end_time: obj }), 'an object as the check-out time'],
      [json({ start_time: 0, end_time: 0 }), 'numbers as both times'], [json({ days_mode: obj }), 'an object as the days mode'],
      [json({ working_days: obj }), 'an object as the working days'], [json({ working_days: [['1']] }), 'a nested list of working days'],
      [json({ reset: obj }), 'an object as reset'],
    ];
    for (const [args, label] of odd) {
      const res = await send(...args);
      ok(res.status === 302 && res.headers.get('location') === `/staff/${six}` && total() === before, `rejected: ${label}`);
    }

    // future change, then reset
    const f1 = add(today, 5), f2 = add(today, 10);
    r = await admin.post(`/staff/${six}/schedule`, { effective_from: f1, start_time: '11:00', end_time: '19:00', days_mode: 'default' });
    s = schedule.scheduleFor(six, f1);
    ok(r.status === 302 && s.start === '11:00' && s.days.join() === '1,2,3,4,5,6' && !schedule.scheduleFor(six, add(f1, -1)).custom, 'future change starts on its date; unset days fall back to the default');
    await admin.post(`/staff/${six}/schedule`, { effective_from: f1, start_time: '', end_time: '', days_mode: 'custom', working_days: ['2', '1', '1'] });
    s = schedule.scheduleFor(six, f1);
    ok(rowsOf(six) === 1 && s.start === '09:30' && s.days.join() === '1,2', 'saving the same date again replaces it; unset times fall back to the default');
    await admin.post(`/staff/${six}/schedule`, { effective_from: f2, reset: '1' });
    ok(!schedule.scheduleFor(six, f2).custom && schedule.scheduleFor(six, add(f2, -1)).custom, 'reset returns to the organisation default from that date');

    // a change starting today updates today's flags
    dbm.run("INSERT INTO attendance(employee_id,date,check_in,check_out,status,source) VALUES(?,?,'09:00:00','17:00:00','Present','qr')", six, today);
    await admin.post(`/staff/${six}/schedule`, { effective_from: today, start_time: '08:00', end_time: '16:00', days_mode: 'default' });
    ok(flags(six, today) === '10', 'today: late / early recalculated');
    await admin.post(`/staff/${six}/schedule`, { effective_from: today, start_time: '10:00', end_time: '18:00', days_mode: 'default' });
    ok(flags(six, today) === '01', 'today: flags recalculated again after another change');
    const log = JSON.parse(dbm.get<{ details: string }>("SELECT details FROM audit_logs WHERE action='staff_schedule_update' AND entity_id=? ORDER BY id DESC LIMIT 1", six)!.details) as { effective_from: string; old: { start_time: string }; new: { start_time: string } };
    ok(log.effective_from === today && log.old.start_time === '08:00' && log.new.start_time === '10:00', 'schedule change is audited with old and new values');
    dbm.run('DELETE FROM attendance WHERE employee_id=?', six);

    // "attendance not expected" notice follows the schedules
    const tracked = dbm.all<Cols>("SELECT e.id FROM employees e JOIN users u ON u.employee_id=e.id WHERE e.track_attendance=1 AND u.status='active'").map((x) => x.id);
    dbm.run('DELETE FROM employee_schedules');
    for (const id of tracked) insert(id, today, null, null, String((T.dow(today) + 1) % 7));
    r = await admin.get('/'); ok(/attendance is not expected/.test(r.t), 'notice shown when nobody is scheduled today');
    dbm.run('UPDATE employee_schedules SET working_days=? WHERE employee_id=?', String(T.dow(today)), six);
    r = await admin.get('/'); ok(/attendance is not expected/.test(r.t) === !noHoliday(today), 'notice hidden when someone is scheduled today (unless it is a holiday)');
    r = await sixC.get('/'); ok(r.status === 200, 'staff dashboard works with a personal schedule');
    dbm.run('DELETE FROM employee_schedules');

    // ---------- Employee ID edited by the administrator
    const codeOf = (id: number) => dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', id)!.emp_code;
    const edit = (id: number, name: string, email: string, more: Record<string, string> = {}) => admin.post(`/staff/${id}`, { name, email, role: 'staff', ...more });
    const sixCode = codeOf(six), fiveCode = codeOf(five);
    r = await admin.get(`/staff/${six}/edit`); ok(new RegExp(`name="emp_code" value="${sixCode}"`).test(r.t), 'the edit form offers the Employee ID');
    await edit(six, 'Six Day', 'six@amdghr.local');
    ok(codeOf(six) === sixCode, 'a form without the field leaves the ID alone');
    for (const [value, why] of [['', /must be 1-20/], ['has space', /must be 1-20/], ['a@b.co', /must be 1-20/], ['-AB', /must be 1-20/], ['A'.repeat(21), /must be 1-20/], [fiveCode.toLowerCase(), /already used/]] as const) {
      r = await edit(six, 'Six Day', 'six@amdghr.local', { emp_code: value });
      ok(r.status === 422 && why.test(r.t) && codeOf(six) === sixCode, `Employee ID refused: ${value || '(empty)'}`);
    }
    dbm.run("UPDATE employees SET mobile='9123456780' WHERE id=?", five);
    r = await edit(six, 'Six Day', 'six@amdghr.local', { emp_code: '9123456780' });
    ok(r.status === 422 && /mobile number of another/.test(r.t) && codeOf(six) === sixCode, "another person's mobile number cannot become an ID");
    r = await edit(six, 'Six Day', 'six@amdghr.local', { emp_code: 'FIELD_007', mobile: '' });
    ok(r.status === 302 && codeOf(six) === 'FIELD_007', 'the administrator can change an Employee ID');
    r = await admin.get(`/staff/${six}`); ok(/print their ID card again/.test(r.t), 'and is told to reprint the ID card');
    ok(!!dbm.get("SELECT 1 FROM audit_logs WHERE action='employee_id_change' AND entity_id=? AND details LIKE ?", six, `%${sixCode}%FIELD_007%`), 'the change is audited with both IDs');
    const byCode = C(); r = await byCode.login('field_007', 'Sched@12345'); ok(r.status === 302 && r.loc === '/', 'the new ID signs in');
    const oldCode = C(); ok((await oldCode.login(sixCode, 'Sched@12345')).status === 401, 'the old one no longer does');
    r = await edit(five, 'Five Day', 'five@amdghr.local', { emp_code: fiveCode, mobile: 'field_007' });
    ok(r.status === 422, 'a mobile number cannot be someone else\'s ID');
    r = await sixC.post(`/staff/${six}`, { emp_code: 'MINE-1' }); ok(codeOf(six) === 'FIELD_007', 'staff cannot change their own ID');
    // automatic numbering carries on after hand-typed IDs
    const num = (code: string) => Number(/-(\d+)$/.exec(code)![1]);
    const prefix = dbm.setting('emp_prefix');
    const highest = () => Math.max(...dbm.all<Cols>('SELECT emp_code FROM employees').map((e) => (e.emp_code.startsWith(`${prefix}-`) ? num(e.emp_code) : 0)));
    let top = highest();
    ok(num(dbm.nextEmpCode()) === top + 1, 'numbering continues after an ID in another style');
    await edit(six, 'Six Day', 'six@amdghr.local', { emp_code: `${prefix.toLowerCase()}-${String(top + 1).padStart(4, '0')}` });
    ok(num(dbm.nextEmpCode()) === top + 2, 'and skips a number typed by hand, whatever its letter case');
    await edit(six, 'Six Day', 'six@amdghr.local', { emp_code: 'X-99999999999999999999'.slice(0, 20) });
    top = highest();
    ok(num(dbm.nextEmpCode()) === top + 1, 'a long hand-typed number does not disturb numbering');

    // deleting a person removes their schedule
    insert(five, today, '08:00', '16:00', null); insert(six, today, '08:00', '16:00', null);
    before = total();
    await admin.get(`/staff/${five}`);
    r = await admin.post(`/staff/${five}/delete`, { confirm: codeOf(five), reason: 'schedule test' });
    ok(r.status === 302 && !dbm.get('SELECT 1 FROM employees WHERE id=?', five) && rowsOf(five) === 0 && total() === before - 1, 'staff with a schedule can be deleted');
  }

  // ---------- sign-ins and sign-outs per day
  {
    // The route's data is read from what it hands to the page.
    type SignIn = { emp_code: string; name: string; role: string; logins: number; logouts: number };
    let page: { date: string; rows: SignIn[] } | undefined;
    const render = app.response.render;
    app.response.render = function (this: typeof app.response, view: string, options?: object) {
      if (view === 'settings/signins') page = options as typeof page;
      return (render as (v: string, o?: object) => void).call(this, view, options);
    } as typeof render;
    const boss = C(); await boss.login('admin@amdghr.local', 'Admin@54321x');
    const counted = dbm.createEmployeeWithUser({ name: 'Counted Person', email: 'counted@amdghr.local', role: 'staff', password: 'Count@12345', mustChange: 0 });
    const quiet = dbm.createEmployeeWithUser({ name: 'Quiet Person', email: 'quiet@amdghr.local', role: 'staff', password: 'Count@12345', mustChange: 0 });
    const code = (id: number) => dbm.get<Cols>('SELECT emp_code FROM employees WHERE id=?', id)!.emp_code;
    const read = async (query = '') => { page = undefined; await boss.get('/audit/sign-ins' + query); return page!; };
    const of = async (id: number, query = '') => { const row = (await read(query)).rows.find((x) => x.emp_code === code(id)); return row ? `${row.logins}/${row.logouts}` : 'absent'; };
    ok(await of(counted) === '0/0', 'sign-ins list shows active people with no entries as zero');
    const c = C();
    for (let i = 0; i < 2; i++) { await c.login('counted@amdghr.local', 'Count@12345'); await c.post('/logout'); }
    await c.post('/logout'); // signed out already
    await c.login('counted@amdghr.local', 'Count@12345');
    ok(await of(counted) === '3/2', `sign-ins and sign-outs are counted, a repeated sign-out adds nothing (${await of(counted)})`);
    ok(await of(quiet) === '0/0', 'and belong to that person only');
    const codes = (await read()).rows.map((x) => x.emp_code);
    ok(codes.join() === [...codes].sort().join() && page!.date === T.today(), 'the list is for today, in Employee ID order');
    const uid = dbm.get<Cols>('SELECT id FROM users WHERE employee_id=?', counted)!.id;
    dbm.run("INSERT INTO audit_logs(user_id,action,entity,entity_id,created_at) VALUES(?,'login','user',?,'2020-01-01 09:00:00')", uid, uid);
    ok(await of(counted, '?date=2020-01-01') === '1/0' && page!.date === '2020-01-01' && await of(counted) === '3/2', 'the date filter counts that day only');
    ok((await read('?date=nonsense')).date === T.today() && (await read("?date=2020-01-01'&date=x")).date === T.today(), 'a bad date means today');
    dbm.run("UPDATE users SET status='inactive' WHERE employee_id IN (?,?)", counted, quiet);
    ok(await of(counted) === '3/2' && await of(quiet) === 'absent', 'inactive people appear only for a day they have an entry');
    const s = C(); await s.login('meena@amdghr.local', 'Meena@54321');
    ok((await s.get('/audit/sign-ins')).status === 403, 'staff cannot open the sign-ins list');
    app.response.render = render;
  }

  // ---------- ID card: company logo, back of the card, and the page its QR opens
  {
    const boss = C(); await boss.login('admin@amdghr.local', 'Admin@54321x');
    const id = dbm.createEmployeeWithUser({ name: 'Card Holder', email: 'card@amdghr.local', mobile: '9000011111', role: 'staff', password: 'Card@12345', mustChange: 0 });
    const owner = C(); await owner.login('card@amdghr.local', 'Card@12345');
    const peer = C(); await peer.login('meena@amdghr.local', 'Meena@54321');
    const form = { name: 'Card Holder', email: 'card@amdghr.local', mobile: '9000011111', role: 'staff', dob: '1990-03-05', address: '12 Lake Road, Kochi', emergency_contact: 'Anu 9000022222' };
    await boss.get(`/staff/${id}/edit`);
    r = await boss.post(`/staff/${id}`, { ...form, blood_group: 'Z+' }); ok(r.status === 422 && /valid blood group/.test(r.t), 'an unknown blood group is refused');
    r = await boss.post(`/staff/${id}`, { ...form, blood_group: 'AB-' }); ok(r.status === 302 && dbm.get<{ b: string }>('SELECT blood_group b FROM employees WHERE id=?', id)!.b === 'AB-', 'blood group saved');
    await boss.post(`/staff/${id}`, form); ok(dbm.get<{ b: string }>('SELECT blood_group b FROM employees WHERE id=?', id)!.b === 'AB-', 'a form without the field keeps it');
    r = await boss.get(`/staff/${id}`); ok(/<dt>Blood group<\/dt><dd>AB-<\/dd>/.test(r.t), 'profile shows the blood group');
    r = await boss.get('/staff/new'); ok(/name="blood_group"/.test(r.t) && /<option >O-<\/option>/.test(r.t), 'add staff offers the blood groups');

    // return contact
    await boss.get('/settings');
    const general = { org_name: 'AMDG HRMS', tagline: 'T', office_start: '10:00', office_end: '18:00', grace_minutes: '15', half_day_hours: '4', working_days: '1', qr_refresh_seconds: '45', approval_mode: 'two_level', location_radius_m: '150' };
    await boss.post('/settings/general', { ...general, return_address: 'Head Office, MG Road', return_phone: 'call me' }); ok(dbm.setting('return_address') === '', 'a bad return phone saves nothing');
    await boss.post('/settings/general', { ...general, return_address: 'Head Office, MG Road', return_phone: '+91 484 2000000' });
    await boss.post('/settings/general', general);
    ok(dbm.setting('return_address') === 'Head Office, MG Road' && dbm.setting('return_phone') === '+91 484 2000000', 'return contact is saved, and kept when the form leaves it out');

    // logo upload
    const put = (c: Client, data: Buffer | string, name: string) => { const f = new FormData(); f.append('logo', new Blob([data as string]), name); return c.req('POST', `/settings/logo?_csrf=${c.csrf}`, f); };
    const logos = () => dbm.get<Cols>("SELECT COUNT(*) c FROM stored_files WHERE mime='image/png'")!.c;
    const art = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.4 } } }).png().toBuffer();
    const had = logos();
    await boss.get('/settings');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    await put(boss, svg, 'logo.svg'); await put(boss, svg, 'logo.png');
    await put(boss, 'not a picture', 'logo.png'); await put(boss, Buffer.alloc(2 * 1024 * 1024 + 1), 'big.png');
    ok(dbm.setting('logo') === '' && logos() === had, 'SVG (also renamed), junk and files over 2 MB are refused');
    await boss.get('/settings');
    r = await put(owner, await art(10, 10), 'x.png'); ok(r.status === 403 && dbm.setting('logo') === '', 'staff cannot upload a logo');
    const token = boss.csrf; boss.csrf = 'x'; r = await put(boss, await art(10, 10), 'x.png'); boss.csrf = token;
    ok(r.status === 403 && dbm.setting('logo') === '', 'the upload needs the CSRF token');
    r = await put(boss, await art(1000, 500), 'wide.png');
    const first = dbm.setting('logo');
    r = await owner.get('/files/' + first);
    let m = await sharp(r.buf).metadata();
    ok(r.status === 200 && m.format === 'png' && m.width === 400 && m.height === 200 && m.hasAlpha, 'logo is fitted into 400x400 as PNG with its transparency, and staff can read it');
    await boss.get('/settings');
    await put(boss, await sharp(await art(50, 60)).webp().toBuffer(), 'small.webp');
    const logo = dbm.setting('logo');
    m = await sharp((await boss.get('/files/' + logo)).buf).metadata();
    ok(logo !== first && m.format === 'png' && m.width === 50 && m.height === 60 && logos() === had + 1 && !dbm.get('SELECT 1 FROM stored_files WHERE name=?', first), 'a new logo replaces the old file and is not enlarged');

    // the card and its back
    const pdfText = (b: Buffer) => {
      let out = '';
      for (const s of b.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
        let t = ''; try { t = zlib.inflateSync(Buffer.from(s[1]!, 'latin1')).toString('latin1'); } catch { continue; }
        for (const tj of t.matchAll(/\[(.*?)\] TJ/g)) out += [...tj[1]!.matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1]!.length % 2 ? h[1]! + '0' : h[1]!, 'hex').toString('latin1')).join('') + '\n';
      }
      return out;
    };
    await owner.get('/');
    r = await owner.get('/idcard');
    ok(r.t.includes(`/files/${logo}`) && /AB-/.test(r.t) && /Head Office, MG Road/.test(r.t) && /12 Lake Road/.test(r.t), 'the card shows the logo and the back details');
    const jsQR = require(path.join(ROOT, 'public', 'js', 'vendor', 'jsQR.js')) as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
    const src = /class="qrimg" src="data:image\/png;base64,([^"]+)"/.exec(r.t.replace(/&#43;/g, '+'))![1]!;
    const decode = async (size: number) => {
      const img = await sharp(Buffer.from(src, 'base64')).resize(size, size).ensureAlpha().raw().toBuffer();
      return jsQR(new Uint8ClampedArray(img), size, size)?.data || '';
    };
    const link = await decode(440);
    const at = new URL(link).pathname;
    ok(new RegExp(`^/id/demo\\.${id}\\.[A-Za-z0-9_-]{22}$`).test(at) && await decode(160) === link, `the QR holds the card link and reads at a small size (${link.length} characters)`);
    r = await owner.get('/idcard-pdf');
    const words = pdfText(r.buf);
    ok((r.buf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) || []).length === 2, 'the PDF has a front and a back');
    ok(['AB-', '9000011111', '12 Lake Road, Kochi', 'Anu 9000022222', 'IF FOUND, PLEASE RETURN TO', 'Head Office, MG Road', '+91 484 2000000', 'Authorised signature'].every((w) => words.includes(w)), 'the back carries the details, return contact and signature line');

    // a very long address must not start another page
    dbm.run('UPDATE employees SET address=? WHERE id=?', 'Very long address line, '.repeat(60), id);
    r = await owner.get('/idcard-pdf'); ok((r.buf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) || []).length === 2, 'a long address is cut short, not moved to a third page');
    dbm.run('UPDATE employees SET address=? WHERE id=?', form.address, id);

    // line breaks from the address box (CR LF) are saved as LF, and an address already stored with CR prints cleanly
    await boss.get(`/staff/${id}/edit`);
    await boss.post(`/staff/${id}`, { ...form, address: '12 Lake Road\r\nKochi\r682001' });
    ok(dbm.get<{ a: string }>('SELECT address a FROM employees WHERE id=?', id)!.a === '12 Lake Road\nKochi\n682001', 'an address is saved without carriage returns');
    dbm.run('UPDATE employees SET address=?, emergency_contact=? WHERE id=?', '12 Lake Road\r\nKochi\r682001', 'Anu\r\n9000022222', id);
    dbm.setSetting('return_address', 'Head Office\r\nMG Road');
    r = await owner.get('/idcard-pdf');
    const lines = pdfText(r.buf);
    ok(!/[\r\xd0]/.test(lines) && ['12 Lake Road', 'Kochi', '682001', 'Anu', '9000022222', 'Head Office', 'MG Road'].every((w) => lines.split('\n').includes(w)), 'the PDF prints no carriage returns');
    dbm.setSetting('return_address', 'Head Office, MG Road');

    // "Call emergency contact" dials one number, never digit groups joined together
    for (const [text, want] of [['Dad 98777 22222 - 98888 33333', '9877722222'], ['Room 12, 2024-2025 98777 22222', '9877722222'], ['Flat 12, 2024-2025', '']] as const) {
      dbm.run('UPDATE employees SET emergency_contact=? WHERE id=?', text, id);
      const page = (await C().get(at)).t, tel = /idscan-call" href="tel:([^"]*)"/.exec(page)?.[1]?.replace('&#43;', '+') || '';
      ok(tel === want, `emergency call for "${text}" dials "${want}" (got "${tel}")`);
    }
    dbm.run('UPDATE employees SET address=?, emergency_contact=? WHERE id=?', form.address, form.emergency_contact, id);

    const phones: [string, string][] = [
      ['Anu 9000022222', '9000022222'], ['Dad 98777 22222 - 98888 33333', '9877722222'], ['Room 12, 2024-2025 98777 22222', '9877722222'],
      ['Mum +91 98777 22222', '+919877722222'], ['+91-9877722222', '+919877722222'], ['098777 22222', '09877722222'], ['Office +91 484 2000000', '+914842000000'],
      ['Flat 12 98777 22222', '9877722222'], ['98777 22222 98888 33333', '9877722222'], ['Sis +971 50 123 4567', '+971501234567'],
      ['98777-22222', '9877722222'], ['+91 98777-22222', '+919877722222'], ['0484-2000000', '04842000000'], ['+1 555-123-4567', '+15551234567'],
      ['Dad 98777-22222 - 98888-33333', '9877722222'], ['9877722222-9888833333', '9877722222'], ['98777 22222-98888 33333', '9877722222'], ['2024-2025 98777-22222', '9877722222'],
      ['+65 9123 4567-91234567', ''], ['12-03-1990', ''],
      ['Mother', ''], ['Flat 12, 2024-2025', ''], ['Room 98765 98777 22222', ''], ['987772222298888', ''], ['+12345', ''], ['+1234567890123456', ''],
    ];
    const wrong = phones.filter(([text, want]) => pickPhone(text) !== want).map(([text]) => `${text} => ${pickPhone(text)}`);
    ok(!wrong.length, `a phone number is picked only when it is clear ${wrong.join('; ')}`);

    // the page behind the QR
    const secretBits = /12 Lake Road|9000011111|05 Mar 1990|05-03-1990|1990-03-05/;
    const anon = C(); r = await anon.get(at);
    ok(r.status === 200 && /Card Holder/.test(r.t) && /AB-/.test(r.t) && /Anu 9000022222/.test(r.t) && />ACTIVE</.test(r.t) && /AMDG HRMS/.test(r.t), 'anyone scanning sees name, company, status, blood group and emergency contact');
    ok(!secretBits.test(r.t) && !/card@amdghr/.test(r.t) && !Object.keys(anon.jar).length, 'and no address, mobile, date of birth or email; no session is made');
    const head = await fetch(base + at);
    ok(head.headers.get('cache-control') === 'no-store' && /noindex/.test(head.headers.get('x-robots-tag') || '') && head.headers.get('referrer-policy') === 'no-referrer' && /name="robots" content="noindex/.test(await head.text()), 'the page is not stored or indexed');
    const full = (t: string) => /12 Lake Road/.test(t) && /9000011111/.test(t) && /<dt>Date of birth<\/dt><dd>[^<]*1990/.test(t);
    ok(full((await owner.get(at)).t), 'the owner, signed in, sees address, mobile and date of birth');
    ok(full((await boss.get(at)).t), 'so does the administrator');
    r = await peer.get(at); ok(r.status === 200 && /Card Holder/.test(r.t) && !secretBits.test(r.t) && !/class="side"/.test(r.t), 'a colleague sees no more than a stranger');
    r = await anon.get(at + '/logo'); ok(r.status === 200 && /png/.test(r.type), 'the logo is served through the card link');
    r = await anon.get(at + '/photo'); ok(r.status === 404, 'no photo, no file');
    r = await anon.get('/files/' + logo); ok(r.status === 302 && r.loc === '/login', 'files stay closed to the public');
    const pic = new FormData(); pic.append('mobile', form.mobile); pic.append('address', form.address); pic.append('emergency_contact', form.emergency_contact);
    pic.append('photo', new Blob([await art(30, 40)], { type: 'image/png' }), 'p.png');
    await owner.get(`/staff/${id}`); await owner.req('POST', `/staff/${id}?_csrf=${owner.csrf}`, pic);
    r = await anon.get(at + '/photo'); ok(r.status === 200 && /jpeg/.test(r.type), 'the photo is served through the card link');
    r = await anon.get(at); ok(r.t.includes(`src="${at}/photo"`) && !r.t.includes('/files/'), 'and the page points only at card links');
    const other = (ch: string) => (ch === 'A' ? 'B' : 'A');
    const bad = [at.slice(0, -1) + other(at.slice(-1)), at.replace(`.${id}.`, '.1.'), at.replace('demo.', 'nomail.'), at.replace('demo.', 'nobody-here.'), at.slice(0, -1), at + 'A'];
    for (const b of bad) for (const tail of ['', '/photo', '/logo']) { const x = await anon.get(b + tail); if (x.status !== 404 || /Card Holder/.test(x.t)) ok(false, `tampered link answered: ${b + tail} ${x.status}`); }
    ok(true, 'changed, shortened or re-pointed links are refused');
    r = await anon.get(at + '/signin'); ok(r.status === 302 && r.loc === '/login?company=demo', 'signing in from the card goes to the company\'s sign-in');
    await anon.get('/login'); r = await anon.post('/login', { company: 'demo', identifier: 'card@amdghr.local', password: 'Card@12345' });
    ok(r.loc === at && full((await anon.get(at)).t), 'and comes back to the card');
    const marks = () => dbm.get<Cols>('SELECT COUNT(*) c FROM attendance')!.c;
    const before = marks(); await owner.get(at); ok(marks() === before, 'opening the card marks no attendance');
    dbm.run("UPDATE users SET status='inactive' WHERE employee_id=?", id);
    r = await C().get(at); ok(r.status === 200 && />INACTIVE</.test(r.t), 'an inactive person is shown as inactive');
    process.env.APP_URL = 'https://cards.example.test/';
    await boss.get('/'); r = await boss.get(`/idcard/${id}`);
    const src2 = /class="qrimg" src="data:image\/png;base64,([^"]+)"/.exec(r.t)![1]!;
    const img = await sharp(Buffer.from(src2, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    ok(jsQR(new Uint8ClampedArray(img.data), img.info.width, img.info.height)!.data === 'https://cards.example.test' + at, 'the configured address goes into the QR, whatever the Host header');
    process.env.APP_URL = '';

    // removing the logo
    await boss.get('/settings');
    r = await boss.post('/settings/logo/delete'); ok(r.status === 302 && dbm.setting('logo') === '' && !dbm.get('SELECT 1 FROM stored_files WHERE name=?', logo), 'removing the logo deletes its file');
    r = await boss.get(`/idcard/${id}`); ok(r.t.includes('/static/img/logo-emblem.png') && (await boss.get(`/idcard-pdf/${id}`)).status === 200, 'and the card falls back to the emblem');
    ok(['logo_update', 'logo_delete'].every((a) => dbm.get('SELECT 1 FROM audit_logs WHERE action=?', a)), 'logo changes are audited');

    let limited = 0;
    for (let i = 0; i < 210 && !limited; i++) if ((await anon.get(at)).status === 429) limited = i;
    ok(limited > 0, 'the card page is rate limited');
    resetCardLimits();
  }

  // ---------- an existing install gets the new column
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-migrate-'));
    const driver = process.env.DB_DRIVER === 'sqlite' ? 'sqlite' : 'pglite';
    const boot = (mode: string) => execFileSync(process.execPath, [path.join(__dirname, 'migrate-check.js'), mode],
      { env: { ...process.env, DB_DRIVER: driver, DATA_DIR: dir, PGLITE_DIR: dir }, encoding: 'utf8' });
    boot('old');
    ok(/RESULT \[.*"blood_group":"O\+"/.test(boot('new')), 'an existing company database gets the blood group column at start');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------- clear test data (runs last: it wipes data)
  const cnt = (sql: string) => dbm.get<Cols>(sql)!.c;
  const CL = { attendance: 'SELECT COUNT(*) c FROM attendance', leave: 'SELECT COUNT(*) c FROM leave_applications', notif: 'SELECT COUNT(*) c FROM notifications', ann: 'SELECT COUNT(*) c FROM announcements', cal: "SELECT COUNT(*) c FROM calendar_events WHERE type<>'holiday'", hol: "SELECT COUNT(*) c FROM calendar_events WHERE type='holiday'", staff: "SELECT COUNT(*) c FROM users WHERE role<>'admin'" };
  dbm.run("INSERT INTO attendance(employee_id,date,check_in,status,source) VALUES(?,?,?,?,?)", dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'ravi@amdghr.local')!.id, '2026-01-05', '09:00:00', 'Present', 'qr');
  dbm.run("INSERT INTO calendar_events(title,type,start_date,created_at) VALUES(?,?,?,?)", 'Team meeting', 'meeting', '2026-12-30', '2026-12-21 10:00:00');
  dbm.run("INSERT INTO leave_applications(employee_id,leave_type_id,from_date,to_date,days,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?)", dbm.get<Cols>('SELECT id FROM employees WHERE email=?', 'ravi@amdghr.local')!.id, 1, '2026-02-02', '2026-02-02', 1, 'sample', 'cancelled', '2026-01-20 10:00:00');
  dbm.run("INSERT INTO notifications(user_id,title,created_at) VALUES(?,?,?)", 1, 'sample', '2026-12-21 10:00:00');
  r = await admin.get('/settings'); ok(/id="cleardata"/.test(r.t) && /CLEAR TEST DATA/.test(r.t), 'Settings has the Clear test data section');
  ok(cnt(CL.attendance) > 0 && cnt(CL.leave) > 0 && cnt(CL.notif) > 0 && cnt(CL.ann) > 0 && cnt(CL.cal) > 0 && cnt(CL.hol) > 0 && cnt(CL.staff) > 0, 'there is test data of every kind to clear');
  const before = { a: cnt(CL.attendance), l: cnt(CL.leave), s: cnt(CL.staff) };
  const okPw = { confirm: 'CLEAR TEST DATA', password: 'Admin@54321x' };
  r = await ravi.post('/settings/clear-data', { ...okPw, scope: ['attendance'] }); ok(r.status === 403 && cnt(CL.attendance) === before.a, 'staff cannot clear data');
  await admin.get('/settings');
  r = await admin.post('/settings/clear-data', { ...okPw }); ok(cnt(CL.attendance) === before.a, 'nothing ticked -> nothing cleared');
  r = await admin.post('/settings/clear-data', { ...okPw, confirm: 'clear', scope: ['attendance'] }); ok(cnt(CL.attendance) === before.a, 'wrong confirmation text -> nothing cleared');
  r = await admin.post('/settings/clear-data', { ...okPw, password: 'wrong-password', scope: ['attendance'] }); ok(cnt(CL.attendance) === before.a && !!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='data_clear_denied'"), 'wrong password -> nothing cleared, attempt audited');
  r = await admin.post('/settings/clear-data', { ...okPw, scope: ['attendance', 'leave', 'notifications', 'announcements', 'calendar'] });
  ok(cnt(CL.attendance) === 0 && dbm.get<Cols>('SELECT COUNT(*) c FROM attendance_punches')!.c === 0 && cnt(CL.leave) === 0 && dbm.get<Cols>('SELECT COUNT(*) c FROM leave_approvals')!.c === 0 && cnt(CL.notif) === 0 && cnt(CL.ann) === 0 && cnt(CL.cal) === 0, 'ticked categories are cleared');
  ok(cnt(CL.hol) > 0 && cnt(CL.staff) === before.s && cnt(CL.staff) > 0, 'unticked categories (holidays, staff) are kept');
  ok(dbm.get<Cols>("SELECT COUNT(*) c FROM users WHERE role='admin'")!.c >= 1 && dbm.setting('org_name') === 'AMDG HRMS' && dbm.get<Cols>('SELECT COUNT(*) c FROM leave_types')!.c >= 4 && dbm.get<Cols>('SELECT COUNT(*) c FROM departments')!.c >= 3, 'administrator, settings, leave types and departments are always kept');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='data_cleared'"), 'the clearing is recorded in the audit log');
  r = await admin.get('/leave'); ok(r.status === 200 && /days left/.test(r.t), 'leave balances are recreated automatically after clearing');
  r = await admin.post('/settings/clear-data', { ...okPw, scope: ['holidays', 'audit', 'staff'] });
  ok(cnt(CL.hol) === 0 && cnt(CL.staff) === 0 && dbm.get<Cols>("SELECT COUNT(*) c FROM employees")!.c === 1, 'holidays and all non-admin staff cleared; only the administrator remains');
  ok(cnt('SELECT COUNT(*) c FROM employee_schedules') === 0, 'working-hour records of cleared staff are removed too');
  ok(cnt('SELECT COUNT(*) c FROM audit_logs') === 1 && dbm.get<Cols>('SELECT action FROM audit_logs')!.action === 'data_cleared', 'audit log cleared except for the record of clearing it');
  r = await admin.get('/'); ok(r.status === 200, 'administrator dashboard still works on the emptied system');

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
