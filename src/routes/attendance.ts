import { Router } from 'express';
const router = Router();
import QRCode from 'qrcode';
import { get, all, run, tx, setting, hasPerm } from '../db';
import { requireRole } from '../auth';
import { audit } from '../audit';
import { notify, notifyRole } from '../notify';
import { lists, flash, intParam, one, importUpload, safeUpload } from '../util';
import * as kit from '../reportKit';
import * as sheetFile from '../sheetFile';
import * as attImport from '../attendanceImport';
import type { Settings } from '../db';
import * as qr from '../qr';
import * as att from '../attendanceStatus';
import * as sheets from '../sheets';
import * as punches from '../punches';
import * as reminders from '../reminders';
import T from '../time';
import type { Request, Response } from 'express';
import type { Position } from '../punches';
import type { SqlParam } from '../driver/types';

type Listed = { id: number; emp_code: string; name: string; department: string | null; designation: string | null };
import type { Attendance, AttendanceSession, Correction, Count, Employee, Id } from '../types/rows';
import type { Form, SessionUser } from '../types/express';

const viewers = requireRole('admin', 'director', 'asst_director');
const STATUSES = attImport.STATUSES;
// Register codes a list can be filtered by.
const statusFilter = (v: unknown) => (one(v) !== '-' && Object.hasOwn(att.CODES, one(v)) ? one(v) as att.Code : '');

// ------------------------------------------------------------ staff scans the QR (camera app or the in-portal scanner)
const showResult = (res: Response, ok: boolean, title: string, message: string | undefined, extra: { time?: string } = {}): void => res.status(ok ? 200 : 400).render('scan-result', { title: 'Attendance', ok, heading: title, message, ...extra });

// Records the punch and builds the reply. `dist` = metres from the office screen when the location check ran.
function record(req: Request, res: Response, session: AttendanceSession, geo: Position | null) {
  const dist = geo ? geo.dist : null;
  const u: SessionUser = req.user!;
  const r = punches.scan(u.employee_id, session.kind, req.ip, geo);
  if (!r.ok) return showResult(res, false, r.title, r.message);
  sheets.enqueue(r.id);
  if (r.kind === 'in' && r.late) reminders.lateCheckIn(u.id, u.employee_id, r.now);
  audit(req, r.kind === 'in' ? 'attendance_checkin' : 'attendance_checkout', 'attendance', r.id, { time: r.now, late: !!r.late, early: !!(r.row && r.row.early), totalMinutes: r.total, distanceM: dist });
  const total = `Total worked today: ${T.fmtDur(r.total)}.`;
  const near = dist === null || dist === undefined ? '' : ` Location checked (${dist} m from the office screen).`;
  if (r.kind === 'in') {
    return showResult(res, true, r.late ? 'Checked in (late)' : 'Checked in', `Check-in recorded at ${T.fmtTime(r.now)}.${r.late ? ' This is after the grace period, so it is marked as Late Arrival.' : ''}${r.first ? '' : ' Welcome back.'}${near}`, { time: r.now });
  }
  return showResult(res, true, 'Checked out', `Check-out recorded at ${T.fmtTime(r.now)}. ${total}${r.row.early ? ' This is before your scheduled end time (Early Departure).' : ''}${r.missingIn ? ' No check-in was found for today; Administration can review this.' : ''}${near} You can check in again if you return.`, { time: r.now });
}

// Checks every rule that does not depend on the phone's position.
function precheck(req: Request, res: Response) {
  const emp = get<Employee>('SELECT track_attendance FROM employees WHERE id=?', req.user!.employee_id);
  if (!emp!.track_attendance) { showResult(res, false, 'Not required', 'Attendance marking is not enabled for your account.'); return false; }
  if (!qr.ipAllowed(req.ip)) {
    audit(req, 'attendance_rejected', 'attendance', null, { reason: 'network', ip: req.ip });
    showResult(res, false, 'Wrong network', 'Please connect to the office Wi-Fi to mark attendance. If you are on approved off-site duty, ask Administration to record it.');
    return false;
  }
  return true;
}

router.get('/a/:token', (req, res) => {
  const [slug, token] = String(req.params.token).split('.');
  if (slug !== req.company!.slug) return showResult(res, false, 'Different company', 'This QR code belongs to another company. Sign out and sign in with that company code.');
  if (!precheck(req, res)) return;
  const v = qr.validate(token);
  if (v.error) { audit(req, 'attendance_rejected', 'attendance', null, { reason: 'token' }); return showResult(res, false, 'Could not mark attendance', v.error); }
  if (!qr.locationRequired()) return record(req, res, v.session!, null);

  // Location check on: ask the phone where it is, then confirm.
  if (!qr.fixedOffice() && (v.session!.office_lat === null || v.session!.office_lat === undefined)) {
    return showResult(res, false, 'Office location not set', qr.checkLocation(v.session!, null).error);
  }
  const port = req.app.locals.httpsPort;
  const host = (req.headers.host || '').split(':')[0];
  res.render('scan-locate', {
    title: 'Confirm your location', claim: qr.makeClaim(v.session!.id, req.user!.employee_id), kind: v.session!.kind,
    secureUrl: port && host ? `https://${host}:${port}/a/${encodeURIComponent(String(req.params.token))}` : null,
  });
});

router.post('/a/confirm', (req, res) => {
  if (!precheck(req, res)) return;
  const b = req.body as Form;
  const session = qr.verifyClaim(b.claim, req.user!.employee_id);
  if (!session) return showResult(res, false, 'Please scan again', 'That check took too long or the session closed. Scan the QR code currently on the office screen.');
  const pos = { lat: parseFloat(b.lat!), lng: parseFloat(b.lng!), acc: parseFloat(b.acc!) };
  const c = qr.checkLocation(session, pos);
  if (!c.ok) {
    audit(req, 'attendance_rejected', 'attendance', null, { reason: 'location', code: c.code, distanceM: c.dist === undefined ? null : c.dist });
    return showResult(res, false, 'Location check failed', c.error);
  }
  return record(req, res, session, c.dist === null ? null : { dist: c.dist, lat: pos.lat, lng: pos.lng });
});

// "My current location" card: tells the person how far they are from the office. Nothing is stored.
router.post('/location/check', (req, res) => {
  const b = req.body as Form;
  const lat = parseFloat(b.lat!), lng = parseFloat(b.lng!), acc = parseFloat(b.acc!);
  if (!qr.validCoords(lat, lng)) return res.status(400).json({ ok: false, error: 'Invalid location.' });
  const radius = Number(setting('location_radius_m')) || 150;
  const base = { ok: true, required: qr.locationRequired(), radius };
  const off = qr.effectiveOffice();
  if (!off) return res.json({ ...base, office: 'none' });
  const dist = Math.round(qr.distance(off.lat, off.lng, lat, lng));
  const c = qr.checkLocation({ office_lat: off.lat, office_lng: off.lng, office_acc: off.acc || 0 }, { lat, lng, acc: Number.isFinite(acc) ? acc : 0 });
  res.set('Cache-Control', 'no-store').json({ ...base, office: off.source, dist, inside: c.ok || locationOff(c), note: c.ok ? null : c.error });
});
const locationOff = (_c?: unknown) => !qr.locationRequired();

// The admin's QR screen reports where the office screen is (refreshed while the page is open).
router.post('/attendance/session/location', requireRole('admin'), (req, res) => {
  const s = qr.activeSession();
  const b = req.body as Form;
  const lat = parseFloat(b.lat!), lng = parseFloat(b.lng!), acc = parseFloat(b.acc!);
  if (!s) return res.status(400).json({ ok: false, error: 'No session is running.' });
  if (!qr.validCoords(lat, lng)) return res.status(400).json({ ok: false, error: 'Invalid location.' });
  qr.setOfficeLocation(s.id, lat, lng, acc);
  res.json({ ok: true, acc: Number.isFinite(acc) ? Math.round(acc) : null });
});

// Photo-scan page (works on plain HTTP, where live camera access is blocked by browsers)
router.get('/scan', (req, res) => {
  const port = req.app.locals.httpsPort;
  const host = (req.headers.host || '').split(':')[0];
  const today: Partial<Attendance> = get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', req.user!.employee_id, T.today()) || {};
  const list = today.id ? punches.intervals(today.id) : [];
  const isIn = list.length > 0 && !list[list.length - 1]!.out_time;
  const sess = qr.activeSession();
  res.render('scan', { title: 'Mark attendance', today, list, isIn, sessionKind: sess ? sess.kind : null, secureUrl: port && host ? `https://${host}:${port}/scan` : null });
});

// ------------------------------------------------------------ Admin: QR display screen
router.get('/attendance/session', requireRole('admin'), (req, res) => {
  res.render('attendance/session', { title: 'Attendance QR', session: qr.activeSession(), refresh: Number(res.locals.org.qr_refresh_seconds) || 45 });
});
router.post('/attendance/session/start', requireRole('admin'), (req, res) => {
  const asked = (req.body as Form).kind;
  const kind = asked === 'in' || asked === 'out' ? asked : 'both';
  const id = qr.startSession(kind, req.user!.id);
  audit(req, 'attendance_session_start', 'attendance_session', id, { kind });
  res.redirect('/attendance/session');
});
router.post('/attendance/session/stop', requireRole('admin'), (req, res) => {
  const s = qr.activeSession();
  if (s) { qr.endSession(s.id); audit(req, 'attendance_session_stop', 'attendance_session', s.id, {}); }
  res.redirect('/attendance/session');
});
router.get('/attendance/qr.json', requireRole('admin'), async (req, res) => {
  const s = qr.activeSession();
  if (!s) return res.json({ active: false });
  const t = qr.currentToken(s);
  const url = qr.scanUrl(req, t.token);
  const image = await QRCode.toDataURL(url, { width: 560, margin: 1, errorCorrectionLevel: 'M' });
  const count = get<Count>(`SELECT COUNT(*) c FROM attendance WHERE date=? AND ${s.kind === 'out' ? 'check_out' : 'check_in'} IS NOT NULL`, s.date)!.c;
  res.set('Cache-Control', 'no-store').json({ active: true, kind: s.kind, image, nextIn: t.nextIn, count, host: qr.baseUrl(req), locationOn: qr.locationRequired(), officeSet: !!qr.fixedOffice() || (s.office_lat !== null && s.office_lat !== undefined), officeAcc: s.office_acc === null || s.office_acc === undefined ? null : Math.round(s.office_acc) });
});

// ------------------------------------------------------------ dashboard (Admin / Director / Asst. Director)
router.get('/attendance', (req, res) => {
  if (req.user!.role === 'staff') return res.redirect('/attendance/my');
  const date = T.isDate(req.query.date) ? req.query.date : T.today();
  const dept = intParam(req.query.dept);
  const q = String(req.query.q || '').trim();
  const status = statusFilter(req.query.status);
  const where = ['u.status=\'active\'', 'e.track_attendance=1'], p: SqlParam[] = [];
  if (dept) { where.push('e.department_id=?'); p.push(dept); }
  if (q) { where.push('(e.name LIKE ? OR e.emp_code LIKE ?)'); p.push(`%${q}%`, `%${q}%`); }
  const emps = all<Listed>(
    `SELECT e.id,e.emp_code,e.name,d.name department,g.name designation FROM employees e
       JOIN users u ON u.employee_id=e.id LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN designations g ON g.id=e.designation_id
      WHERE ${where.join(' AND ')} ORDER BY e.emp_code`, ...p);
  const mx = att.matrix(emps.map((e) => e.id), [date]);
  const c = { present: 0, late: 0, absent: 0, onLeave: 0, notOut: 0 };
  const rows = emps.map((e) => {
    const cell = mx.get(e.id)!.get(date)!;
    if (['P', 'LT', 'HD', 'OD'].includes(cell.code)) c.present++;
    if (cell.code === 'LT') c.late++;
    if (cell.code === 'A') c.absent++;
    if (cell.code === 'L') c.onLeave++;
    if (cell.att && cell.att.check_in && !cell.att.check_out) c.notOut++;
    return { ...e, ...cell };
  });
  const shown = status ? rows.filter((r) => r.code === status) : rows;
  res.render('attendance/dashboard', { title: 'Attendance', date, dept, q, status, canExport: canExport(req, res), rows: shown, c, CODES: att.CODES, sync: req.user!.role === 'admin' ? sheets.status() : null, ...lists() });
});

// ------------------------------------------------------------ export, with the screen's filters (staff: own rows only)
const canExport = (req: Request, res: Response) => hasPerm(req.user!.role, 'export_attendance') && !!res.locals.modules.reports;
const realDate = (s: unknown): s is string => T.isDate(s) && T.addDays(s, 0) === s;

router.get('/attendance/export', (req, res) => {
  const refuse = (code: number, message: string) => res.status(code).render('error', { title: code === 403 ? 'Not allowed' : 'Export', message });
  if (!hasPerm(req.user!.role, 'export_attendance')) return refuse(403, 'Exporting is not enabled for your role. Ask Administration.');
  const format = one(req.query.format);
  if (!['csv', 'xlsx', 'pdf'].includes(format)) return refuse(422, 'Choose Excel, CSV or PDF.');
  const from = one(req.query.from) || one(req.query.date) || T.today();
  const to = one(req.query.to) || from;
  if (!realDate(from) || !realDate(to) || to < from || T.spanDays(from, to) > 31) return refuse(422, 'Choose a date range of at most 31 days.');
  const status = statusFilter(req.query.status);
  const staff = req.user!.role === 'staff';
  const dept = staff ? 0 : intParam(req.query.dept);
  const q = staff ? '' : one(req.query.q).trim();
  const where: string[] = [], p: SqlParam[] = [];
  if (staff) { where.push('e.id=?'); p.push(req.user!.employee_id); }
  else {
    where.push("e.track_attendance=1 AND (u.status='active' OR EXISTS (SELECT 1 FROM attendance a WHERE a.employee_id=e.id AND a.date BETWEEN ? AND ?))");
    p.push(from, to);
  }
  if (dept) { where.push('e.department_id=?'); p.push(dept); }
  if (q) { where.push('(e.name LIKE ? OR e.emp_code LIKE ?)'); p.push(`%${q}%`, `%${q}%`); }
  const emps = all<Listed>(
    `SELECT e.id,e.emp_code,e.name,d.name department,g.name designation FROM employees e
       JOIN users u ON u.employee_id=e.id LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN designations g ON g.id=e.designation_id
      WHERE ${where.join(' AND ')} ORDER BY e.emp_code`, ...p);
  const dates = T.range(from, to).filter((d) => d <= T.today());
  const mx = att.matrix(emps.map((e) => e.id), dates);
  const rows: kit.Value[][] = [];
  for (const date of dates) {
    for (const e of emps) {
      const c = mx.get(e.id)!.get(date)!;
      if (status && c.code !== status) continue;
      rows.push([T.fmtDate(date), e.emp_code, e.name, e.department || '', e.designation || '', att.CODES[c.code] || '', c.att ? T.fmtTime(c.att.check_in) : '', c.att ? T.fmtTime(c.att.check_out) : '', c.att ? T.fmtDur(c.att.total_minutes) : '',
        c.punches.map((x) => `${x.in_time ? T.fmtTime(x.in_time) : '?'}-${x.out_time ? T.fmtTime(x.out_time) : 'in'}`).join(', '), c.att ? c.att.source : '', c.att?.remarks || '']);
    }
  }
  const rep: kit.Report = {
    title: from === to ? `Attendance ${T.fmtDate(from)}` : `Attendance ${T.fmtDate(from)} to ${T.fmtDate(to)}`,
    subtitle: status ? att.CODES[status] : 'All statuses',
    columns: [['Date', 10], ['Emp ID', 9], ['Name', 20], ['Department', 14], ['Designation', 14], ['Status', 13], ['First in', 9], ['Last out', 9], ['Total hours', 9], ['All in / out', 24], ['Source', 8], ['Remarks', 16]].map(([header, width]) => ({ header: String(header), width: Number(width) })),
    rows,
  };
  const file = `attendance-${from}-to-${to}`, org = (res.locals.org as Settings).org_name;
  audit(req, 'attendance_export', 'attendance', null, { from, to, format, rows: rows.length });
  if (format === 'csv') return kit.sendCsv(res, rep, file);
  if (format === 'pdf') return kit.sendPdf(res, rep, file, org);
  return kit.sendExcel(res, rep, file, org);
});

// ------------------------------------------------------------ import from CSV / Excel (Administration only)
const importPage = (res: Response, extra: { result?: attImport.Outcome | null; error?: string | null; overwrite?: boolean }, status = 200) =>
  res.status(status).render('attendance/import', { title: 'Import attendance', columns: attImport.COLUMNS, statuses: STATUSES, maxRows: attImport.MAX_ROWS, result: null, error: null, overwrite: false, ...extra });

router.get('/attendance/import', requireRole('admin'), (req, res) => importPage(res, {}));
router.get('/attendance/import/template', requireRole('admin'), (req, res) =>
  sheetFile.sendTemplate(res, one(req.query.format), 'attendance-import-template', attImport.COLUMNS));
router.post('/attendance/import', requireRole('admin'), safeUpload(importUpload, 'file'), async (req, res) => {
  const b = req.body as Form;
  const overwrite = !!b.overwrite;
  const fail = (error: string) => importPage(res, { error, overwrite }, 422);
  if (req.uploadError) return fail(req.uploadError);
  if (!req.file) return fail('Choose a CSV or Excel (.xlsx) file.');
  const read = await sheetFile.readTable(req.file, attImport.COLUMNS, attImport.REQUIRED, attImport.MAX_ROWS);
  if ('error' in read) return fail(read.error);
  const result = attImport.run(req, read.records, { write: b.action === 'import', overwrite, filename: req.file.originalname });
  importPage(res, { result, overwrite }, result.mode === 'import' && !result.done ? 422 : 200);
});

// ------------------------------------------------------------ my attendance
router.get('/attendance/my', (req, res) => {
  const ym = T.isMonth(req.query.month) ? req.query.month : T.thisMonth();
  const dates = T.monthDates(ym);
  const mx = att.matrix([req.user!.employee_id], dates).get(req.user!.employee_id)!;
  const rows = [...mx.entries()].map(([d, v]) => ({ date: d, ...v })).reverse();
  res.render('attendance/my', { title: 'My attendance', canExport: canExport(req, res), ym, rows, totals: att.totals(mx), CODES: att.CODES, prev: T.addMonths(ym, -1), next: T.addMonths(ym, 1) });
});


// ------------------------------------------------------------ deleting (Administration only, always audited)
// Clear saved scan positions (coordinates and distances). The attendance itself is kept.
router.post('/locations/delete', requireRole('admin'), (req, res) => {
  const b = req.body as Form;
  const scope = String(b.scope || '');
  const cols = 'in_lat=NULL,in_lng=NULL,out_lat=NULL,out_lng=NULL,in_dist=NULL,out_dist=NULL';
  const has = 'WHERE (in_lat IS NOT NULL OR out_lat IS NOT NULL OR in_dist IS NOT NULL OR out_dist IS NOT NULL)';
  let r, label;
  if (scope === 'today') { r = run(`UPDATE attendance_punches SET ${cols} ${has} AND date=?`, T.today()); label = "today's"; }
  else if (scope === 'all') { r = run(`UPDATE attendance_punches SET ${cols} ${has}`); label = 'all'; }
  else if (scope === 'older') {
    const days = Math.max(1, Math.min(3650, parseInt(b.days!, 10) || 30));
    r = run(`UPDATE attendance_punches SET ${cols} ${has} AND date<?`, T.addDays(T.today(), -days)); label = `older than ${days} days`;
  } else if (scope === 'person') {
    const id = Number(b.employee_id);
    if (!get('SELECT 1 FROM employees WHERE id=?', id)) { flash(req, 'err', 'Employee not found.'); return res.redirect('/'); }
    r = run(`UPDATE attendance_punches SET ${cols} ${has} AND employee_id=?`, id); label = 'saved';
  } else { flash(req, 'err', 'Choose what to delete.'); return res.redirect('/'); }
  audit(req, 'locations_delete', 'attendance_punches', null, { scope, count: r.changes, employee_id: scope === 'person' ? Number(b.employee_id) : null });
  flash(req, 'ok', `Deleted ${label} scan locations (${r.changes} scan${r.changes === 1 ? '' : 's'}). Attendance records were kept.`);
  res.redirect('/');
});

// Delete one person's attendance for one day (wrong or test entry). Needs a reason.
router.post('/attendance/delete', requireRole('admin'), (req, res) => {
  const b = req.body as Form;
  const emp = get<Employee>('SELECT id,name,emp_code FROM employees WHERE id=?', b.employee_id);
  const reason = String(b.reason || '').trim();
  const back = `/attendance/manual?emp=${encodeURIComponent(b.employee_id || '')}&date=${encodeURIComponent(b.date || '')}`;
  if (!emp || !T.isDate(b.date)) { flash(req, 'err', 'Choose an employee and a valid date.'); return res.redirect('/attendance'); }
  if (!reason) { flash(req, 'err', 'A reason is required to delete an attendance record.'); return res.redirect(back); }
  const a = get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', emp.id, b.date);
  if (!a) { flash(req, 'err', 'There is no attendance record for that person on that date.'); return res.redirect(back); }
  const pcs = punches.intervals(a.id);
  tx(() => {
    run('DELETE FROM sheet_sync_queue WHERE attendance_id=?', a.id);
    run('DELETE FROM attendance_punches WHERE attendance_id=?', a.id);
    run('DELETE FROM attendance WHERE id=?', a.id);
  });
  audit(req, 'attendance_delete', 'attendance', a.id, { employee: `${emp.emp_code} ${emp.name}`, date: b.date, firstIn: a.check_in, lastOut: a.check_out, totalMinutes: a.total_minutes, intervals: pcs.length, reason });
  flash(req, 'ok', `Attendance record for ${emp.name} on ${T.fmtDate(b.date)} deleted. (A row already sent to the Google Sheet is not removed from the sheet.)`);
  res.redirect(`/attendance?date=${b.date}`);
});

// ------------------------------------------------------------ Admin manual entry / correction (reason + audit mandatory)
// The caller sends the returned id to the Google Sheet, after any transaction has committed: the sheet setting is
// read from the platform database, which a company transaction must not touch.
interface ManualEntry { employee_id: number; date: string; check_in?: string; check_out?: string; status: string; reason: string }
function applyManual(req: Request, { employee_id, date, check_in, check_out, status, reason }: ManualEntry) {
  const ci = T.isTime(check_in) ? check_in.slice(0, 5) + ':00' : null;
  const co = T.isTime(check_out) ? check_out.slice(0, 5) + ':00' : null;
  const f = att.flagsFor(employee_id, date, ci, co);
  const before = get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', employee_id, date);
  let id: number;
  if (before) {
    run('UPDATE attendance SET check_in=?,check_out=?,status=?,late=?,early=?,source=?,remarks=?,updated_at=? WHERE id=?',
      ci, co, status, f.late, f.early, 'manual', reason, T.stamp(), before.id);
    id = before.id;
  } else {
    id = Number(run('INSERT INTO attendance(employee_id,date,check_in,check_out,status,late,early,source,remarks,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      employee_id, date, ci, co, status, f.late, f.early, 'manual', reason, T.stamp(), T.stamp()).lastInsertRowid);
  }
  punches.setSingle(id, employee_id, date, ci, co);
  audit(req, 'attendance_correction', 'attendance', id, { employee_id, date, before: before ? { in: before.check_in, out: before.check_out, status: before.status } : null, after: { in: ci, out: co, status }, reason });
  return id;
}

router.get('/attendance/manual', requireRole('admin'), (req, res) => {
  const emps = all<Employee>('SELECT e.id,e.name,e.emp_code FROM employees e JOIN users u ON u.employee_id=e.id WHERE e.track_attendance=1 AND u.status=\'active\' ORDER BY e.name');
  const f = { employee_id: intParam(req.query.emp) || '', date: T.isDate(req.query.date) ? req.query.date : T.today() };
  const existing = f.employee_id ? get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', f.employee_id, f.date) : null;
  res.render('attendance/manual', { title: 'Manual attendance entry', emps, STATUSES, f, error: null, existing, list: existing ? punches.intervals(existing.id) : [] });
});
router.post('/attendance/manual', requireRole('admin'), (req, res) => {
  const b = req.body as Form;
  const emps = all<Employee>('SELECT e.id,e.name,e.emp_code FROM employees e JOIN users u ON u.employee_id=e.id WHERE e.track_attendance=1 AND u.status=\'active\' ORDER BY e.name');
  const fail = (error: string) => res.status(422).render('attendance/manual', { title: 'Manual attendance entry', emps, STATUSES, f: b, error, existing: null, list: [] });
  if (!get('SELECT 1 FROM employees WHERE id=?', b.employee_id)) return fail('Choose an employee.');
  if (!T.isDate(b.date) || b.date > T.today()) return fail('Choose a valid date that is not in the future.');
  if (!STATUSES.includes(b.status!)) return fail('Choose a valid status.');
  if (!String(b.reason || '').trim()) return fail('A reason is required for every manual entry.');
  if (!T.isTime(b.check_in) && !T.isTime(b.check_out)) return fail('Enter a check-in and/or check-out time.');
  sheets.enqueue(applyManual(req, { employee_id: Number(b.employee_id), date: b.date, check_in: b.check_in, check_out: b.check_out, status: b.status!, reason: String(b.reason).trim() }));
  flash(req, 'ok', 'Attendance saved and recorded in the audit log.');
  res.redirect(`/attendance?date=${b.date}`);
});

// ------------------------------------------------------------ correction requests (staff -> admin)
router.get('/corrections', (req, res) => {
  const isAdmin = req.user!.role === 'admin';
  const rows = all<Correction & { name: string; emp_code: string }>(
    `SELECT c.*, e.name, e.emp_code FROM attendance_corrections c JOIN employees e ON e.id=c.employee_id
      ${isAdmin ? '' : 'WHERE c.employee_id=?'} ORDER BY (c.status='pending') DESC, c.id DESC LIMIT 100`, ...(isAdmin ? [] : [req.user!.employee_id]));
  res.render('attendance/corrections', { title: 'Attendance corrections', rows, isAdmin, today: T.today() });
});
router.post('/corrections', (req, res) => {
  const b = req.body as Form;
  if (req.user!.role === 'admin') return res.redirect('/attendance/manual');
  const reason = String(b.reason || '').trim();
  if (!T.isDate(b.date) || b.date > T.today() || !reason || (!T.isTime(b.check_in) && !T.isTime(b.check_out))) {
    flash(req, 'err', 'Enter a valid past date, at least one time, and a reason.');
    return res.redirect('/corrections');
  }
  const r = run('INSERT INTO attendance_corrections(employee_id,date,check_in,check_out,reason,created_at) VALUES(?,?,?,?,?,?)',
    req.user!.employee_id, b.date, T.isTime(b.check_in) ? b.check_in : null, T.isTime(b.check_out) ? b.check_out : null, reason, T.stamp());
  notifyRole('admin', 'Attendance correction requested', `${req.user!.name} for ${T.fmtDate(b.date)}`, '/corrections');
  audit(req, 'correction_request', 'attendance_correction', Number(r.lastInsertRowid), { date: b.date });
  flash(req, 'ok', 'Correction request sent to Administration.');
  res.redirect('/corrections');
});
router.post('/corrections/:id/review', requireRole('admin'), (req, res) => {
  const c = get<Correction>('SELECT * FROM attendance_corrections WHERE id=? AND status=\'pending\'', String(req.params.id));
  if (!c) { flash(req, 'err', 'Request not found or already handled.'); return res.redirect('/corrections'); }
  const b = req.body as Form;
  const approve = b.decision === 'approve';
  const remarks = String(b.remarks || '').trim();
  if (!approve && !remarks) { flash(req, 'err', 'Please add remarks when rejecting.'); return res.redirect('/corrections'); }
  const corrected = tx(() => {
    run('UPDATE attendance_corrections SET status=?,reviewed_by=?,review_remarks=?,reviewed_at=? WHERE id=?', approve ? 'approved' : 'rejected', req.user!.id, remarks, T.stamp(), c.id);
    if (approve) {
      const cur = get<Attendance>('SELECT * FROM attendance WHERE employee_id=? AND date=?', c.employee_id, c.date);
      return applyManual(req, {
        employee_id: c.employee_id, date: c.date,
        check_in: c.check_in || (cur && cur.check_in) || '', check_out: c.check_out || (cur && cur.check_out) || '',
        status: cur ? cur.status : 'Present', reason: `Approved correction request #${c.id}: ${c.reason}`,
      });
    }
    return null;
  });
  if (corrected !== null) sheets.enqueue(corrected);
  const emp = get<Id>('SELECT id FROM users WHERE employee_id=?', c.employee_id)!;
  notify(emp.id, `Correction ${approve ? 'approved' : 'rejected'}`, `${T.fmtDate(c.date)}${remarks ? ' – ' + remarks : ''}`, '/corrections');
  audit(req, 'correction_review', 'attendance_correction', c.id, { approve, remarks });
  res.redirect('/corrections');
});

// ------------------------------------------------------------ sheet sync (Admin)
router.post('/attendance/sheet/resync', requireRole('admin'), async (req, res) => {
  const ym = T.isMonth((req.body as Form).month) ? (req.body as Form).month! : T.thisMonth();
  const n = sheets.requeueMonth(ym);
  flash(req, 'ok', `${n} attendance record(s) for ${T.monthLabel(ym)} queued for the Google Sheet.`);
  res.redirect('/attendance');
});

export default router;
