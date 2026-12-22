const bcrypt = require('bcryptjs');
const T = require('./time');
const { createDriver } = require('./driver');
const tenant = require('./tenant');

// get / all / run / tx work on the current company's database (or the platform database outside a company).
const drv = createDriver();
const { get, all, run, tx } = drv;
const IS_PG = drv.dialect === 'pg';
const PLATFORM_NAME = process.env.PLATFORM_NAME || 'HR Platform';

const DEFAULT_SETTINGS = {
  org_name: PLATFORM_NAME,
  emp_prefix: 'EMP',
  email_notifications: '1',
  tagline: 'Staff Management & HRMS Portal',
  office_start: '10:00',
  office_end: '18:00',
  grace_minutes: '15',
  half_day_hours: '4',
  working_days: '1,2,3,4,5,6', // Mon-Sat; 0 = Sunday
  qr_refresh_seconds: '45',
  allowed_ip_prefixes: '',
  approval_mode: 'two_level', // two_level | either
  sheets_webhook_url: '',
  sheets_secret: '',
  qr_ttl_grace_seconds: '20',
  min_checkout_minutes: '5', // minimum minutes between two scans by the same person
  location_check: '1', // staff must be near the admin's QR screen to mark attendance
  location_radius_m: '150',
  office_lat: '', // optional fixed office position; when set it replaces the QR screen's own (often inaccurate) location
  office_lng: '',
};
// Configurable permissions (report section 3)
const DEFAULT_PERMS = {
  director: { export_attendance: 1, export_leave: 1, view_reports: 1 },
  asst_director: { export_attendance: 0, export_leave: 0, view_reports: 1 },
  staff: { export_attendance: 1, export_leave: 1, view_reports: 0 }, // own records only
};

// ---- settings accessors
function setting(key) {
  const r = get('SELECT value FROM settings WHERE key=?', key);
  return r ? r.value : DEFAULT_SETTINGS[key];
}
function setSetting(key, value) {
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value ?? ''));
}
function allSettings() {
  const o = { ...DEFAULT_SETTINGS };
  for (const r of all('SELECT key,value FROM settings')) o[r.key] = r.value;
  return o;
}
function hasPerm(role, perm) {
  if (role === 'admin') return true;
  const r = get('SELECT allowed FROM role_permissions WHERE role=? AND perm=?', role, perm);
  return !!(r && r.allowed);
}

// ---- employee id generator: <company prefix>-0001
function nextEmpCode() {
  const r = get("SELECT emp_code FROM employees ORDER BY id DESC LIMIT 1");
  let n = 0;
  if (r) { const m = /(\d+)$/.exec(r.emp_code); if (m) n = parseInt(m[1], 10); }
  const prefix = setting('emp_prefix');
  let code;
  do { n++; code = `${prefix}-${String(n).padStart(4, '0')}`; } while (get('SELECT 1 FROM employees WHERE emp_code=?', code));
  return code;
}

// ---- leave balance bootstrap for a year
function ensureBalances(employeeId, year) {
  const types = all('SELECT * FROM leave_types WHERE active=1');
  for (const t of types) {
    if (get('SELECT 1 FROM leave_balances WHERE employee_id=? AND leave_type_id=? AND year=?', employeeId, t.id, year)) continue;
    let carried = 0;
    if (t.carry_forward) {
      const prev = get('SELECT entitled,carried,used FROM leave_balances WHERE employee_id=? AND leave_type_id=? AND year=?', employeeId, t.id, year - 1);
      if (prev) carried = Math.max(0, Math.min(t.max_carry, prev.entitled + prev.carried - prev.used));
    }
    run('INSERT INTO leave_balances(employee_id,leave_type_id,year,entitled,carried) VALUES(?,?,?,?,?)', employeeId, t.id, year, t.annual_entitlement, carried);
  }
}

// ---- first-run admin
function createEmployeeWithUser({ name, email, mobile, role, password, designation, department, doj, mustChange = 1 }) {
  return tx(() => {
    const desId = designation ? (get('SELECT id FROM designations WHERE name=?', designation) || {}).id || null : null;
    const depId = department ? (get('SELECT id FROM departments WHERE name=?', department) || {}).id || null : null;
    const code = nextEmpCode();
    const now = T.stamp();
    const e = run(
      `INSERT INTO employees(emp_code,name,email,mobile,department_id,designation_id,doj,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      code, name, email || null, mobile || null, depId, desId, doj || T.today(), now, now
    );
    const empId = Number(e.lastInsertRowid);
    run('INSERT INTO users(employee_id,password_hash,role,must_change,created_at) VALUES(?,?,?,?,?)',
      empId, bcrypt.hashSync(password, 10), role, mustChange, now);
    ensureBalances(empId, T.thisYear());
    return empId;
  });
}

function seedBase() {
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    run('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', k, v);
  }

  for (const [role, perms] of Object.entries(DEFAULT_PERMS)) {
    for (const [perm, allowed] of Object.entries(perms)) {
      run('INSERT OR IGNORE INTO role_permissions(role,perm,allowed) VALUES(?,?,?)', role, perm, allowed);
    }
  }

  if (!get('SELECT 1 FROM departments LIMIT 1')) {
    for (const d of ['Administration', 'Operations', 'Accounts', 'Technical', 'Human Resources']) {
      run('INSERT OR IGNORE INTO departments(name) VALUES(?)', d);
    }
  }
  if (!get('SELECT 1 FROM designations LIMIT 1')) {
    for (const d of ['Administrator', 'Director', 'Assistant Director', 'Manager', 'Accountant', 'Coordinator', 'Clerk', 'Staff']) {
      run('INSERT OR IGNORE INTO designations(name) VALUES(?)', d);
    }
  }
  if (!get('SELECT 1 FROM leave_types LIMIT 1')) {
    const lt = [
      ['Casual Leave', 'CL', 12, 1, 0, 0, 0],
      ['Sick Leave', 'SL', 12, 1, 0, 0, 0],
      ['Earned Leave', 'EL', 15, 1, 1, 30, 0],
      ['Leave Without Pay', 'LWP', 0, 1, 0, 0, 1],
    ];
    for (const x of lt) {
      run('INSERT OR IGNORE INTO leave_types(name,code,annual_entitlement,half_day_allowed,carry_forward,max_carry,unlimited) VALUES(?,?,?,?,?,?,?)', ...x);
    }
  }
}

// ---- a new company's database: default lists and settings (runs inside that company's context)
function initCompanyData(overrides) {
  tx(() => {
    drv.lockTx();
    seedBase();
    for (const [k, v] of Object.entries(overrides)) setSetting(k, v);
  });
}

// ---- platform database: starter plans and the main administrator
const DEFAULT_PLANS = [['Starter', 25, 999], ['Business', 100, 2999], ['Enterprise', 1000, 7999]];
function initPlatform() {
  tenant.platform(() => {
    if (get('SELECT 1 FROM platform_admins LIMIT 1')) return;
    if (process.env.VERCEL && !process.env.PLATFORM_ADMIN_PASSWORD) throw new Error('Set PLATFORM_ADMIN_PASSWORD before the first cloud start.');
    tx(() => {
      drv.lockTx();
      if (get('SELECT 1 FROM platform_admins LIMIT 1')) return;
      for (const p of DEFAULT_PLANS) run('INSERT OR IGNORE INTO plans(name,max_staff,price_month) VALUES(?,?,?)', ...p);
      const email = process.env.PLATFORM_ADMIN_EMAIL || 'superadmin@hrplatform.local';
      run('INSERT INTO platform_admins(name,email,password_hash,must_change,created_at) VALUES(?,?,?,1,?)',
        'Main Administrator', email, bcrypt.hashSync(process.env.PLATFORM_ADMIN_PASSWORD || 'ChangeMe@12345', 10), T.stamp());
      console.log(`[setup] Created main administrator: ${email}`);
    });
  });
}
initPlatform();

module.exports = {
  drv, get, all, run, tx, IS_PG, PLATFORM_NAME, DEFAULT_SETTINGS, setting, setSetting, allSettings, hasPerm,
  nextEmpCode, ensureBalances, createEmployeeWithUser, initCompanyData,
};
