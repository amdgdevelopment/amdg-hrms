// Which company is the current request working for? Every database call is routed by this.
// No company = the platform (control) database: companies, plans, sessions, email outbox.
import { AsyncLocalStorage } from 'async_hooks';
import type { Company } from './types/rows';

const als = new AsyncLocalStorage<Company | null>();
const current = () => als.getStore() || null;
const key = () => { const c = current(); return c ? `t_${Number(c.id)}` : 'platform'; };
const runAs = <T>(company: Company | null | undefined, fn: () => T): T => als.run(company || null, fn);
const platform = <T>(fn: () => T): T => als.run(null, fn);
const enter = (company: Company | null) => als.enterWith(company || null); // tests and scripts only

export { current, key, runAs, platform, enter };
