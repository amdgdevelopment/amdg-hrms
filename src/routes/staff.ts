import { Router } from 'express';
const router = Router();
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { get, all, run, tx, nextEmpCode, ensureBalances } from '../db';
import { requireRole, dropSessions } from '../auth';
import * as saas from '../saas';
import * as mailer from '../mailer';
import * as verification from '../verification';
import { audit } from '../audit';
import { notify } from '../notify';
import { photoUpload, docUpload, safeUpload, storeFile, lists, flash, one, intParam, BLOOD_GROUPS } from '../util';
import * as leave from '../leaveCalc';
import { deleteEmployee } from '../staffDelete';
import * as att from '../attendanceStatus';
import * as schedule from '../schedule';
import * as punches from '../punches';
import T from '../time';
import type { Request } from 'express';
import type { SqlParam } from '../driver/types';
import type { Employee, EmployeeDocument, Id, LeaveApplication, Role, User, UserStatus } from '../types/rows';
import type { Form, SessionUser } from '../types/express';

const ROLES: string[] = ['admin', 'director', 'asst_director', 'staff'];
const TYPES = ['Full-time', 'Part-time', 'Contract', 'Temporary', 'Intern'];
const viewers = requireRole('admin', 'director', 'asst_director');

type StaffRow = Employee & {
  user_id: number; role: Role; status: UserStatus; last_login: string | null;
  department: string | null; designation: string | null; reporting_name: string | null;
};
const SELECT_EMP = `
  SELECT e.*, u.id user_id, u.role, u.status, u.last_login, d.name department, g.name designation, r.name reporting_name
    FROM employees e JOIN users u ON u.employee_id=e.id
    LEFT JOIN departments d ON d.id=e.department_id
    LEFT JOIN designations g ON g.id=e.designation_id
    LEFT JOIN employees r ON r.id=e.reporting_officer_id`;

const tempPassword = () => crypto.randomBytes(5).toString('base64url') + '@' + (10 + crypto.randomInt(90));
// A browser sends a text box's line breaks as CR LF; only LF is stored.
const clean = (v: unknown) => { const s = String(v ?? '').replace(/\r\n?/g, '\n').trim(); return s || null; };
// An Employee ID also signs a person in, so it must not look like an email address or be anyone else's login.
const EMP_CODE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,18}[A-Za-z0-9])?$/;
const codeInUse = (value: string, ignoreId?: number) => !!get('SELECT 1 FROM employees WHERE upper(emp_code)=upper(?) AND id IS NOT ?', value, ignoreId || null);
function empCodeError(code: string, id: number) {
  if (!EMP_CODE.test(code)) return 'Employee ID must be 1-20 letters or numbers; hyphens, dots and underscores are allowed inside.';
  if (codeInUse(code, id)) return 'That Employee ID is already used by another employee.';
  if (get('SELECT 1 FROM employees WHERE mobile=? AND id<>?', code, id)) return 'That Employee ID is the mobile number of another employee.';
  return null;
}

function formLists() {
  return { ...lists(), roles: ROLES, types: TYPES, bloodGroups: BLOOD_GROUPS, officers: all<Employee>('SELECT e.id,e.name,e.emp_code FROM employees e JOIN users u ON u.employee_id=e.id WHERE u.status=\'active\' ORDER BY e.name') };
}

function validate(b: Form, ignoreId?: number) {
  const err: string[] = [];
  if (!clean(b.name)) err.push('Full name is required.');
  const email = clean(b.email), mobile = clean(b.mobile);
  if (!email && !mobile) err.push('Provide an email or mobile number (used for login).');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) err.push('Email address looks invalid.');
  if (mobile && !/^[0-9+\-\s]{7,15}$/.test(mobile)) err.push('Mobile number looks invalid.');
  if (email && get('SELECT 1 FROM employees WHERE lower(email)=lower(?) AND id IS NOT ?', email, ignoreId || null)) err.push('That email is already used by another employee.');
  if (mobile && get('SELECT 1 FROM employees WHERE mobile=? AND id IS NOT ?', mobile, ignoreId || null)) err.push('That mobile number is already used by another employee.');
  if (mobile && codeInUse(mobile, ignoreId)) err.push('That mobile number is the Employee ID of another employee.');
  if (b.doj && !T.isDate(b.doj)) err.push('Date of joining is invalid.');
  if (b.dob && !T.isDate(b.dob)) err.push('Date of birth is invalid.');
  if (b.blood_group && !BLOOD_GROUPS.includes(b.blood_group)) err.push('Choose a valid blood group.');
  return err;
}

// A self-registered company adds staff only after its email address is verified. Support mode is exempt.
const toVerify = (req: Request) => (req.support ? null : verification.unverified(req.company!.id));
const VERIFY_FIRST = 'Verify your email address before adding staff. Use the link we emailed you.';

// ------------------------------------------------------------ list
router.get('/staff', viewers, (req, res) => {
  const { q = '', dept = '', desig = '' } = req.query;
  const status = one(req.query.status);
  const where = ['1=1'], p: SqlParam[] = [];
  if (q) { where.push('(e.name LIKE ? OR e.emp_code LIKE ? OR e.email LIKE ? OR e.mobile LIKE ?)'); p.push(...Array(4).fill(`%${q}%`)); }
  if (dept) { where.push('e.department_id=?'); p.push(intParam(dept)); }
  if (desig) { where.push('e.designation_id=?'); p.push(intParam(desig)); }
  if (status) { where.push('u.status=?'); p.push(status); }
  const rows = all<StaffRow>(`${SELECT_EMP} WHERE ${where.join(' AND ')} ORDER BY e.emp_code`, ...p);
  res.render('staff/list', { title: 'Staff', rows, q, dept, desig, status, ...lists() });
});

// ------------------------------------------------------------ create
router.get('/staff/new', requireRole('admin'), (req, res) => {
  const full = toVerify(req) ? VERIFY_FIRST : saas.staffLimitError(req.company!);
  if (full) { flash(req, 'err', full); return res.redirect('/staff'); }
  res.render('staff/form', { title: 'Add staff', emp: { role: 'staff', employment_type: 'Full-time', doj: T.today() }, isNew: true, errors: [], ...formLists() });
});

router.post('/staff', requireRole('admin'), safeUpload(photoUpload, 'photo'), (req, res) => {
  const b = req.body as Form;
  const errors = validate(b);
  if (req.uploadError) errors.push(req.uploadError);
  if (!ROLES.includes(b.role!)) errors.push('Choose a valid role.');
  const full = saas.staffLimitError(req.company!);
  if (full) errors.push(full);
  if (toVerify(req)) errors.push(VERIFY_FIRST);
  if (errors.length) return res.status(422).render('staff/form', { title: 'Add staff', emp: b, isNew: true, errors, ...formLists() });
  const pw = clean(b.password) || tempPassword();
  if (pw.length < 8) return res.status(422).render('staff/form', { title: 'Add staff', emp: b, isNew: true, errors: ['Password must be at least 8 characters.'], ...formLists() });
  const added = saas.takePlace(req.company!, () => {
    const now = T.stamp();
    const r = run(
      `INSERT INTO employees(emp_code,name,photo,mobile,email,department_id,designation_id,doj,dob,gender,employment_type,reporting_officer_id,address,emergency_contact,blood_group,track_attendance,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      nextEmpCode(), clean(b.name), req.file ? storeFile(req.file) : null, clean(b.mobile), clean(b.email),
      Number(b.department_id) || null, Number(b.designation_id) || null, clean(b.doj), clean(b.dob), clean(b.gender),
      TYPES.includes(b.employment_type!) ? b.employment_type : 'Full-time', Number(b.reporting_officer_id) || null,
      clean(b.address), clean(b.emergency_contact), clean(b.blood_group), b.track_attendance === '0' ? 0 : 1, now, now);
    const empId = Number(r.lastInsertRowid);
    run('INSERT INTO users(employee_id,password_hash,role,must_change,created_at) VALUES(?,?,?,1,?)', empId, bcrypt.hashSync(pw, 10), b.role, now);
    ensureBalances(empId, T.thisYear());
    return empId;
  });
  if (added.full !== undefined) return res.status(422).render('staff/form', { title: 'Add staff', emp: b, isNew: true, errors: [added.full], ...formLists() });
  const id = added.value;
  audit(req, 'staff_create', 'employee', id, { name: b.name, role: b.role });
  const emailed = mailer.accountEmail({ to: clean(b.email), name: clean(b.name), loginId: clean(b.email), password: pw });
  flash(req, 'ok', `${emailed ? 'The login details were emailed. ' : ''}Staff added. Login: ${clean(b.email) || clean(b.mobile)}  |  Temporary password: ${pw}  (they must change it at first login). Note it down now – it is not shown again.`);
  res.redirect(`/staff/${id}`);
});

// ------------------------------------------------------------ own profile & directory (all roles)
router.get('/profile', (req, res) => res.redirect(`/staff/${req.user!.employee_id}`));

router.get('/directory', (req, res) => {
  const { q = '', dept = '' } = req.query;
  const where = ['u.status=\'active\''], p: SqlParam[] = [];
  if (q) { where.push('(e.name LIKE ? OR g.name LIKE ? OR e.emp_code LIKE ?)'); p.push(...Array(3).fill(`%${q}%`)); }
  if (dept) { where.push('e.department_id=?'); p.push(intParam(dept)); }
  const rows = all<StaffRow>(`${SELECT_EMP} WHERE ${where.join(' AND ')} ORDER BY e.name`, ...p);
  res.render('staff/directory', { title: 'Staff directory', rows, q, dept, ...lists() });
});

// ------------------------------------------------------------ working hours & work days
const SCHEDULE_COLS = 'effective_from,start_time,end_time,working_days';
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function realDate(s: string) { // a calendar date that exists (not 2026-02-30)
  if (!T.isDate(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
const scheduleRow = (employeeId: number, date: string) => get<schedule.ScheduleRow>(
  `SELECT ${SCHEDULE_COLS} FROM employee_schedules WHERE employee_id=? AND effective_from<=? ORDER BY effective_from DESC LIMIT 1`, employeeId, date);

// What the schedule card on the profile needs.
function scheduleCard(employeeId: number) {
  const today = T.today();
  const defaults = schedule.defaults();
  const next = get<schedule.ScheduleRow>(`SELECT ${SCHEDULE_COLS} FROM employee_schedules WHERE employee_id=? AND effective_from>? ORDER BY effective_from LIMIT 1`, employeeId, today);
  const saved = scheduleRow(employeeId, today);
  return {
    today, defaults,
    current: schedule.effective(saved, defaults),
    saved: saved || null,
    upcoming: next ? { effective_from: next.effective_from, ...schedule.effective(next, defaults) } : null,
  };
}

// Reads the posted form into the values to store (NULL = organisation default).
type Values = { start_time: string | null; end_time: string | null; working_days: string | null };
function parseSchedule(b: Record<string, unknown> = {}) { // no body or multipart leaves req.body undefined
  const errors: string[] = [];
  const row: Values = { start_time: null, end_time: null, working_days: null };
  // JSON bodies can carry anything: accept only text (and a flat list of it for the working days).
  const days = ([] as unknown[]).concat(b.working_days ?? []);
  if (![b.effective_from, b.reset, b.start_time, b.end_time, b.days_mode, ...days].every((v) => v == null || typeof v === 'string')) {
    return { date: '', row, errors: ['Invalid form data.'] };
  }
  const date = String(b.effective_from || '');
  if (!realDate(date)) errors.push('Choose a valid "effective from" date.');
  else if (date < T.today()) errors.push('The change cannot start in the past.');
  if (b.reset) return { date, row, errors };

  const start = String(b.start_time || ''), end = String(b.end_time || '');
  if (start || end) {
    if (!start || !end) errors.push('Enter both a check-in and a check-out time, or leave both empty.');
    else if (!HHMM.test(start) || !HHMM.test(end)) errors.push('Times must be in HH:MM (24-hour) format.');
    else if (end <= start) errors.push('The check-out time must be after the check-in time.');
    else Object.assign(row, { start_time: start, end_time: end });
  }
  if (b.days_mode === 'custom') {
    const picked = days.filter((d): d is string => typeof d === 'string' && d !== '');
    if (!picked.length) errors.push('Select at least one working day.');
    else if (!picked.every((d) => /^[0-6]$/.test(d))) errors.push('Choose valid working days.');
    else row.working_days = [...new Set(picked)].sort().join(',');
  } else if (b.days_mode !== 'default') errors.push('Choose default or custom working days.');
  return { date, row, errors };
}

router.post('/staff/:id/schedule', requireRole('admin'), (req, res) => {
  const id = intParam(req.params.id);
  if (!get('SELECT 1 FROM employees WHERE id=?', id)) return res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' });
  const { date, row, errors } = parseSchedule(req.body as Record<string, unknown> | undefined);
  if (errors.length) { flash(req, 'err', errors.join(' ')); return res.redirect(`/staff/${id}`); }

  const prev = scheduleRow(id, date);
  const values = (r: Values | undefined) => ({ start_time: r?.start_time || null, end_time: r?.end_time || null, working_days: r?.working_days || null });
  tx(() => {
    run(`INSERT INTO employee_schedules(employee_id,effective_from,start_time,end_time,working_days,created_by,created_at) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(employee_id,effective_from) DO UPDATE SET start_time=excluded.start_time,end_time=excluded.end_time,
           working_days=excluded.working_days,created_by=excluded.created_by,created_at=excluded.created_at`,
      id, date, row.start_time, row.end_time, row.working_days, req.user!.id, T.stamp());
    if (date === T.today()) punches.refreshFlags(id, date); // past days keep the flags they were recorded with
  });
  audit(req, 'staff_schedule_update', 'employee', id, { effective_from: date, old: values(prev), new: values(row) });
  flash(req, 'ok', `Working hours saved, effective from ${T.fmtDate(date)}.`);
  res.redirect(`/staff/${id}`);
});

// ------------------------------------------------------------ view
function canView(user: SessionUser, id: string) { return user.role !== 'staff' || user.employee_id === Number(id); }

router.get('/staff/:id', (req, res, next) => {
  if (!/^\d+$/.test(String(req.params.id))) return next();
  if (!canView(req.user!, String(req.params.id))) return res.status(403).render('error', { title: 'Not allowed', message: 'You can only view your own profile.' });
  const emp = get<StaffRow>(`${SELECT_EMP} WHERE e.id=?`, String(req.params.id));
  if (!emp) return res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' });
  const isSelfOrAdmin = req.user!.role === 'admin' || req.user!.employee_id === emp.id;
  const ym = T.isMonth(req.query.month) ? req.query.month : T.thisMonth();
  const dates = T.monthDates(ym).filter((d) => d <= T.today());
  const mx = att.matrix([emp.id], dates).get(emp.id)!;
  const attRows = [...mx.entries()].reverse().map(([d, v]) => ({ date: d, ...v }));
  const leaves = all<LeaveApplication & { type_name: string }>(
    `SELECT l.*, t.name type_name FROM leave_applications l JOIN leave_types t ON t.id=l.leave_type_id
      WHERE l.employee_id=? ORDER BY l.id DESC LIMIT 30`, emp.id);
  res.render('staff/view', {
    title: emp.name, emp, ym, attRows, totals: att.totals(mx), CODES: att.CODES,
    balances: leave.balanceRows(emp.id, T.thisYear()), leaves,
    docs: isSelfOrAdmin ? all<EmployeeDocument>('SELECT * FROM employee_documents WHERE employee_id=? ORDER BY id DESC', emp.id) : [],
    isSelfOrAdmin, schedule: scheduleCard(emp.id), ...formLists(),
  });
});

// ------------------------------------------------------------ edit
router.get('/staff/:id/edit', requireRole('admin'), (req, res) => {
  const emp = get<StaffRow>(`${SELECT_EMP} WHERE e.id=?`, String(req.params.id));
  if (!emp) return res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' });
  res.render('staff/form', { title: `Edit ${emp.name}`, emp, isNew: false, errors: [], ...formLists() });
});

router.post('/staff/:id', safeUpload(photoUpload, 'photo'), (req, res) => {
  const id = Number(req.params.id);
  const emp = get<StaffRow>(`${SELECT_EMP} WHERE e.id=?`, id);
  if (!emp) return res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' });
  const b = req.body as Form;
  const isAdmin = req.user!.role === 'admin';
  if (!isAdmin && req.user!.employee_id !== id) return res.status(403).render('error', { title: 'Not allowed', message: 'You can only edit your own profile.' });

  if (!isAdmin) { // staff may update only contact details and photo
    const mobile = clean(b.mobile);
    if (mobile && !/^[0-9+\-\s]{7,15}$/.test(mobile)) { flash(req, 'err', 'Mobile number looks invalid.'); return res.redirect(`/staff/${id}`); }
    if (mobile && (get('SELECT 1 FROM employees WHERE mobile=? AND id<>?', mobile, id) || codeInUse(mobile, id))) { flash(req, 'err', 'That mobile number is already in use.'); return res.redirect(`/staff/${id}`); }
    run('UPDATE employees SET mobile=?,address=?,emergency_contact=?,photo=COALESCE(?,photo),updated_at=? WHERE id=?',
      mobile, clean(b.address), clean(b.emergency_contact), req.file ? storeFile(req.file) : null, T.stamp(), id);
    audit(req, 'profile_update', 'employee', id, {});
    flash(req, req.uploadError ? 'err' : 'ok', req.uploadError || 'Profile updated.');
    return res.redirect(`/staff/${id}`);
  }

  const errors = validate(b, id);
  // Absent from the form means unchanged. An unchanged ID is not re-checked, so older ones keep saving.
  const empCode = b.emp_code === undefined ? emp.emp_code : String(b.emp_code).trim();
  const codeError = empCode === emp.emp_code ? null : empCodeError(empCode, id);
  if (codeError) errors.push(codeError);
  if (req.uploadError) errors.push(req.uploadError);
  if (!ROLES.includes(b.role!)) errors.push('Choose a valid role.');
  if (id === req.user!.employee_id && b.role !== 'admin') errors.push('You cannot remove your own Administration role.');
  // Until verification, the contact administrator's address is the one being verified: change it on the verification page.
  const pending = toVerify(req)?.email.toLowerCase();
  if (pending && emp.email?.toLowerCase() === pending && (clean(b.email) || '').toLowerCase() !== pending) errors.push('Change this email address from the email verification page until it is verified.');
  if (errors.length) return res.status(422).render('staff/form', { title: `Edit ${emp.name}`, emp: { ...emp, ...b }, isNew: false, errors, ...formLists() });
  tx(() => {
    run(`UPDATE employees SET name=?,mobile=?,email=?,department_id=?,designation_id=?,doj=?,dob=?,gender=?,employment_type=?,
         reporting_officer_id=?,address=?,emergency_contact=?,blood_group=?,track_attendance=?,photo=COALESCE(?,photo),emp_code=?,updated_at=? WHERE id=?`,
      clean(b.name), clean(b.mobile), clean(b.email), Number(b.department_id) || null, Number(b.designation_id) || null,
      clean(b.doj), clean(b.dob), clean(b.gender), TYPES.includes(b.employment_type!) ? b.employment_type : 'Full-time',
      Number(b.reporting_officer_id) === id ? null : Number(b.reporting_officer_id) || null,
      clean(b.address), clean(b.emergency_contact), b.blood_group === undefined ? emp.blood_group : clean(b.blood_group), b.track_attendance === '0' ? 0 : 1, req.file ? storeFile(req.file) : null, empCode, T.stamp(), id);
    run('UPDATE users SET role=? WHERE employee_id=?', b.role, id);
  });
  audit(req, 'staff_update', 'employee', id, { name: b.name, role: b.role });
  const renamed = empCode !== emp.emp_code;
  if (renamed) audit(req, 'employee_id_change', 'employee', id, { from: emp.emp_code, to: empCode });
  flash(req, 'ok', renamed
    ? `Staff record updated. Employee ID changed from ${emp.emp_code} to ${empCode}: print their ID card again, as old cards show the old ID.`
    : 'Staff record updated.');
  res.redirect(`/staff/${id}`);
});

// ------------------------------------------------------------ status / password
router.post('/staff/:id/status', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  const status = (req.body as Form).status;
  if (!['active', 'inactive', 'suspended'].includes(status!)) return res.redirect(`/staff/${id}`);
  if (id === req.user!.employee_id) { flash(req, 'err', 'You cannot change your own account status.'); return res.redirect(`/staff/${id}`); }
  const target = get<User>('SELECT id,status FROM users WHERE employee_id=?', id);
  if (!target) return res.redirect('/staff');
  const save = () => run('UPDATE users SET status=? WHERE employee_id=?', status, id);
  if (status === 'active') {
    const { full } = saas.takePlace(req.company!, save, () => get<User>('SELECT status FROM users WHERE employee_id=?', id)?.status !== 'active');
    if (full) { flash(req, 'err', full); return res.redirect(`/staff/${id}`); }
  } else save();
  dropSessions(target.id); // force sign-out
  audit(req, 'staff_status', 'employee', id, { status });
  flash(req, 'ok', `Account marked ${status}. History is retained.`);
  res.redirect(`/staff/${id}`);
});

router.post('/staff/:id/reset', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  const target = get<Id>('SELECT id FROM users WHERE employee_id=?', id);
  if (!target) return res.redirect('/staff');
  const pw = tempPassword();
  run('UPDATE users SET password_hash=?,must_change=1 WHERE employee_id=?', bcrypt.hashSync(pw, 10), id);
  // Sign them out everywhere, unless it is your own account. In support mode the account is not yours.
  if (req.support || target.id !== req.user!.id) dropSessions(target.id);
  audit(req, 'password_reset', 'employee', id, {});
  const who = get<Employee>('SELECT name,email FROM employees WHERE id=?', id);
  const emailed = who && mailer.accountEmail({ to: who.email, name: who.name, loginId: who.email, password: pw, reset: true });
  flash(req, 'ok', `${emailed ? 'It was also emailed to them. ' : ''}Temporary password: ${pw}  – give it to the employee; they must change it at next login. It is not shown again.`);
  res.redirect(`/staff/${id}`);
});


// ------------------------------------------------------------ permanent delete (Administration only)
// Removes the person and everything linked to them. Deactivating keeps history and is usually the better choice.
router.post('/staff/:id/delete', requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  const emp = get<StaffRow>(`${SELECT_EMP} WHERE e.id=?`, id);
  if (!emp) return res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' });
  const back = `/staff/${id}`;
  if (id === req.user!.employee_id) { flash(req, 'err', 'You cannot delete your own account.'); return res.redirect(back); }
  if (String((req.body as Form).confirm || '').trim().toUpperCase() !== String(emp.emp_code).toUpperCase()) {
    flash(req, 'err', `Type the Employee ID (${emp.emp_code}) exactly to confirm the deletion.`); return res.redirect(back);
  }
  const reason = String((req.body as Form).reason || '').trim();
  if (!reason) { flash(req, 'err', 'A reason is required to delete a staff record.'); return res.redirect(back); }

  const { counts, userId } = deleteEmployee(id)!;
  if (userId) dropSessions(userId);
  audit(req, 'staff_delete', 'employee', id, { name: emp.name, emp_code: emp.emp_code, role: emp.role, reason, deleted: counts });
  flash(req, 'ok', `${emp.name} (${emp.emp_code}) was permanently deleted, with ${counts.attendance} attendance record(s), ${counts.leave} leave application(s) and ${counts.documents} document(s).`);
  res.redirect('/staff');
});

// ------------------------------------------------------------ documents (Admin only)
router.post('/staff/:id/docs', requireRole('admin'), safeUpload(docUpload, 'file'), (req, res) => {
  const id = Number(req.params.id);
  if (req.uploadError || !req.file) { flash(req, 'err', req.uploadError || 'Choose a file to upload.'); return res.redirect(`/staff/${id}`); }
  run('INSERT INTO employee_documents(employee_id,title,file,original_name,uploaded_by,created_at) VALUES(?,?,?,?,?,?)',
    id, clean((req.body as Form).title) || req.file.originalname, storeFile(req.file), req.file.originalname, req.user!.id, T.stamp());
  audit(req, 'document_upload', 'employee', id, { file: req.file.originalname });
  notify(get<Id>('SELECT id FROM users WHERE employee_id=?', id)!.id, 'A document was added to your records', (req.body as Form).title || '', `/staff/${id}`);
  flash(req, 'ok', 'Document uploaded.');
  res.redirect(`/staff/${id}`);
});

export default router;
