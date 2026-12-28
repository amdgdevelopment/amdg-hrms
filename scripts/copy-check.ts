// Run by tenancy.ts in a separate process: boots the app on a copied database (PGLITE_DIR) and signs in.
import type { AddressInfo } from 'net';
import app from '../src/app';
import * as dbm from '../src/db';
import * as saas from '../src/saas';
import * as tenant from '../src/tenant';

(async () => {
  const [code = '', email = '', password = ''] = process.argv.slice(2);
  const server = app.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const page = await fetch(base + '/login');
  const sid = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('hr.sid='))?.split(';')[0] || '';
  const csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await page.text())![1]!;
  const signIn = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { Cookie: sid(page), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf: csrf, company: code, identifier: email, password }) });
  const session = sid(signIn);
  const staff = await (await fetch(base + '/staff', { headers: { Cookie: session }, redirect: 'manual' })).text();
  const company = saas.companyBySlug(code);
  // a new record must get a fresh id: the sequences were carried over
  const added = tenant.runAs(company, () => {
    const max = Number(dbm.get<{ m: number }>('SELECT MAX(id) m FROM employees')!.m);
    return { id: Number(dbm.run("INSERT INTO employees(emp_code,name) VALUES('CHECK-1','Check')").lastInsertRowid), max };
  });
  console.log('RESULT ' + JSON.stringify({ login: signIn.status, staff, added }));
  server.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
