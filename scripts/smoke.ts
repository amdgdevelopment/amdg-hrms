// End-to-end smoke test. Boots the whole app in-process on an in-memory Postgres (PGlite) with demo data,
// then drives it over HTTP. Run:  npm test (or, once built, node dist/scripts/smoke.js)
import './env/smoke';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import crypto from 'crypto';
import { execFile } from 'child_process';
import type { AddressInfo } from 'net';
import sharp from 'sharp';
import { ROOT } from '../src/paths';

import T from '../src/time';
import * as dbm from '../src/db';
import * as qr from '../src/qr';
import * as punches from '../src/punches';
import app from '../src/app';
import * as demo from './seed-demo';
import * as tenant from '../src/tenant';
// The columns these checks read back.
interface Cols {
  id: number; c: number; r: number | null; status: string; action: string; total_minutes: number; late: number;
  used: number; pending: number; photo: string; attachment: string; emp_code: string; in_dist: number; in_lat: number; in_lng: number;
}
const company = demo.demoCompany('Admin@12345', 1);
dbm.run('UPDATE companies SET name=? WHERE id=?', 'AMDG HR', company.id);
tenant.enter(company); // direct database checks below look at this company
dbm.setSetting('org_name', 'AMDG HR');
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
  r = await C().get('/static/manifest.webmanifest'); ok(r.status === 200 && JSON.parse(r.t).icons.length === 2 && JSON.parse(r.t).short_name === 'AMDG HR', 'web app manifest is served and valid');

  // ---------- admin
  const admin = C();
  r = await admin.login('admin@amdghr.local', 'Admin@12345');
  ok(r.status === 302 && r.loc === '/account/password', 'admin first login forces password change');
  await admin.get('/account/password');
  r = await admin.post('/account/password', { current: 'Admin@12345', next: 'Admin@54321x', confirm: 'Admin@54321x' });
  ok(r.status === 302 && r.loc === '/', 'admin changed password');
  r = await admin.get('/'); ok(/class="logo-img" src="\/static\/img\/logo-emblem\.png"/.test(r.t), 'sidebar shows the logo');
  for (const p of ['/', '/staff', '/staff?q=ravi', '/staff/new', '/staff/1', '/staff/4', '/attendance', '/attendance/session', '/attendance/manual', '/corrections', '/leave/approvals', '/leave/approvals?tab=all', '/leave', '/leave/apply', '/calendar', '/calendar?view=week', '/calendar?view=day', '/announcements', '/reports', '/settings', '/audit', '/audit?q=login', '/directory', '/directory?q=a', '/notifications', '/idcard', '/scan']) {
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
  ok(dbm.get<Cols>('SELECT COUNT(*) c FROM sheet_sync_queue WHERE done=0')!.c > 0, 'sheet sync queue filled (no URL configured here)');

  // ---------- leave workflow
  const ravi = C(); await ravi.login('ravi@amdghr.local', 'Demo@12345');
  const dir = C(); await dir.login('director@amdghr.local', 'Demo@12345');
  const d = new Date(); d.setUTCDate(d.getUTCDate() + 15); const d2 = new Date(d); d2.setUTCDate(d2.getUTCDate() + 2);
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
  await admin.post('/settings/general', { org_name: 'AMDG HR', tagline: 'T', office_start: '09:30', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: ['1', '2', '3', '4', '5', '6'], qr_refresh_seconds: '45', approval_mode: 'either', allowed_ip_prefixes: '', location_check: '1', location_radius_m: '150' });
  ok(dbm.setting('approval_mode') === 'either' && dbm.setting('office_start') === '09:30', 'settings saved');
  // ---------- office map picker (Settings)
  r = await admin.get('/settings');
  ok(/id="officeMap"/.test(r.t) && /office-map\.js/.test(r.t) && /leaflet\.js/.test(r.t) && /leaflet\.css/.test(r.t), 'settings page has the office map picker');
  for (const f of ['leaflet.js', 'leaflet.css', 'images/marker-icon.png']) { const a = await admin.get('/static/vendor/leaflet/' + f); ok(a.status === 200, `map asset served: ${f}`); }
  const hdr = (await fetch(base + '/login')).headers.get('content-security-policy') || '';
  ok(/img-src[^;]*tile\.openstreetmap\.org/.test(hdr) && /connect-src[^;]*nominatim\.openstreetmap\.org/.test(hdr) && /script-src 'self'(;|$)/.test(hdr), 'CSP allows map tiles and address search but still no outside scripts');
  const good = { org_name: 'AMDG HR', tagline: 'T', office_start: '09:30', office_end: '18:00', grace_minutes: '10', half_day_hours: '4', working_days: ['1', '2', '3', '4', '5', '6'], qr_refresh_seconds: '45', approval_mode: 'either', allowed_ip_prefixes: '', location_check: '1', location_radius_m: '150' };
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
  ok(r.status === 302 && dbm.setting('org_name') === 'AMDG HR', 'company name sent twice is refused, not a crash');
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
  ok(dbm.get<Cols>("SELECT COUNT(*) c FROM users WHERE role='admin'")!.c >= 1 && dbm.setting('org_name') === 'AMDG HR' && dbm.get<Cols>('SELECT COUNT(*) c FROM leave_types')!.c >= 4 && dbm.get<Cols>('SELECT COUNT(*) c FROM departments')!.c >= 3, 'administrator, settings, leave types and departments are always kept');
  ok(!!dbm.get<Cols>("SELECT 1 FROM audit_logs WHERE action='data_cleared'"), 'the clearing is recorded in the audit log');
  r = await admin.get('/leave'); ok(r.status === 200 && /days left/.test(r.t), 'leave balances are recreated automatically after clearing');
  r = await admin.post('/settings/clear-data', { ...okPw, scope: ['holidays', 'audit', 'staff'] });
  ok(cnt(CL.hol) === 0 && cnt(CL.staff) === 0 && dbm.get<Cols>("SELECT COUNT(*) c FROM employees")!.c === 1, 'holidays and all non-admin staff cleared; only the administrator remains');
  ok(cnt('SELECT COUNT(*) c FROM audit_logs') === 1 && dbm.get<Cols>('SELECT action FROM audit_logs')!.action === 'data_cleared', 'audit log cleared except for the record of clearing it');
  r = await admin.get('/'); ok(r.status === 200, 'administrator dashboard still works on the emptied system');

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
