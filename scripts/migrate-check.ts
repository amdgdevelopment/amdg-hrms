// Run by smoke.ts in a process of its own, on a folder of its own: "old" makes a company as it was before the
// blood group column, "new" starts again on it. Never a shared database.
import * as dbm from '../src/db';
import * as saas from '../src/saas';
import * as tenant from '../src/tenant';
import * as demo from './seed-demo';

const company = saas.companyBySlug('demo') || demo.demoCompany('Admin@12345');
tenant.runAs(company, () => {
  if (process.argv[2] === 'old') dbm.run('ALTER TABLE employees DROP COLUMN blood_group');
  else {
    dbm.run("UPDATE employees SET blood_group='O+'");
    console.log('RESULT ' + JSON.stringify(dbm.all<{ name: string; blood_group: string }>('SELECT name,blood_group FROM employees')));
  }
});
process.exit(0);
