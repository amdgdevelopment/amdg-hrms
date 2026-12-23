// Optional: creates demo accounts for testing. Run:  npm run seed:demo
import 'dotenv/config';
import T from '../src/time';
import type { Role } from '../src/types/rows';
import { get, createEmployeeWithUser, run } from '../src/db';
import * as saas from '../src/saas';
import * as tenant from '../src/tenant';

// Creates (once) a demo company with code "demo" and fills it with sample people.
function demoCompany(adminPassword = 'Demo@12345', mustChange = 0) {
  return saas.companyBySlug('demo') || saas.createCompany({ company: 'Demo Company', slug: 'demo', name: 'Demo Administrator', email: 'admin@amdghr.local', password: adminPassword }, { mustChange });
}

function seed() {
  return tenant.runAs(demoCompany(), seedPeople);
}

function seedPeople() {
  const PASSWORD = 'Demo@12345';
  const people: { name: string; email: string; role: Role; designation: string; department: string }[] = [
    { name: 'Dr. Director', email: 'director@amdghr.local', role: 'director', designation: 'Director', department: 'Administration' },
    { name: 'Asha Assistant', email: 'ad@amdghr.local', role: 'asst_director', designation: 'Assistant Director', department: 'Administration' },
    { name: 'Ravi Accountant', email: 'ravi@amdghr.local', role: 'staff', designation: 'Accountant', department: 'Accounts' },
    { name: 'Meena Coordinator', email: 'meena@amdghr.local', role: 'staff', designation: 'Coordinator', department: 'Operations' },
    { name: 'Kiran Clerk', email: 'kiran@amdghr.local', role: 'staff', designation: 'Clerk', department: 'Operations' },
  ];
  for (const p of people) {
    if (get('SELECT 1 FROM employees WHERE email=?', p.email)) { console.log('exists:', p.email); continue; }
    createEmployeeWithUser({ ...p, password: PASSWORD, mustChange: 0 });
    console.log('created:', p.email, `(${p.role})`);
  }
  if (!get("SELECT 1 FROM calendar_events WHERE type='holiday'")) {
    const y = T.thisYear();
    for (const [d, t] of [[`${y}-01-26`, 'Republic Day'], [`${y}-08-15`, 'Independence Day'], [`${y}-10-02`, 'Gandhi Jayanti'], [`${y}-12-25`, 'Christmas']]) {
      run("INSERT INTO calendar_events(title,type,start_date,created_at) VALUES(?,'holiday',?,?)", t, d, T.stamp());
    }
    console.log('added sample holidays');
  }
  console.log(`\nCompany code: demo   Administrator: admin@amdghr.local\nDemo password for all demo accounts: ${PASSWORD}`);
}

const PASSWORD = 'Demo@12345';
export { seed, demoCompany, PASSWORD };
if (require.main === module) seed();
