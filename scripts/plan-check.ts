// Run by tenancy.ts: one start of the app's database on a folder of its own. It prints the plans found, then runs
// the statements given as arguments, so the next start can meet an "existing" install. Never a shared database.
import * as dbm from '../src/db';
import * as tenant from '../src/tenant';

tenant.platform(() => {
  console.log('RESULT ' + JSON.stringify({
    free: Number(dbm.get<{ value: string }>("SELECT value FROM settings WHERE key='free_plan_id'")?.value) || 0,
    plans: dbm.all('SELECT id,name,max_staff,price_month,active FROM plans ORDER BY id'),
  }));
  for (const sql of process.argv.slice(2)) dbm.run(sql);
});
process.exit(0);
