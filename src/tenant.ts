// Which company is the current request working for? Every database call is routed by this.
// Three states, with no default between them:
//   none     : nothing is selected, and any database call throws NoCompanyError
//   platform : the control database (companies, plans, sessions, email outbox), only inside platform()
//   company  : one company's database, only inside runAs(company)
// The choice lasts only as long as the function it was made for, so nothing stays set after a query.
import { AsyncLocalStorage } from 'async_hooks';
import type { Company } from './types/rows';

class NoCompanyError extends Error {
  constructor() { super('No company is selected for this database query.'); this.name = 'NoCompanyError'; }
}
class MixedScopeError extends Error {
  constructor() { super('A transaction cannot use another company or the platform database.'); this.name = 'MixedScopeError'; }
}

const PLATFORM = Symbol('platform');
const als = new AsyncLocalStorage<Company | typeof PLATFORM | null>();
// The company, or null outside one. Never throws.
const current = () => { const s = als.getStore(); return s && s !== PLATFORM ? s : null; };
// The database of the current scope.
const key = () => {
  const s = als.getStore();
  if (s === PLATFORM) return 'platform';
  if (!s || !Number.isInteger(s.id) || s.id <= 0) throw new NoCompanyError();
  return `t_${s.id}`;
};
// The scope of a statement. Inside a transaction it must be the one the transaction was opened in ("open").
const statementKey = (open: string | null) => {
  const k = key();
  if (open !== null && k !== open) throw new MixedScopeError();
  return k;
};
// No company means no scope, not the platform.
const runAs = <T>(company: Company | null | undefined, fn: () => T): T => als.run(company || null, fn);
const platform = <T>(fn: () => T): T => als.run(PLATFORM, fn);
// Remembers the scope exactly as it is, for callbacks that lose it (file uploads).
const keep = () => { const s = als.getStore() ?? null; return <T>(fn: () => T): T => als.run(s, fn); };
const enter = (company: Company | null) => als.enterWith(company || null); // tests and scripts only

export { current, key, statementKey, runAs, platform, keep, enter, NoCompanyError, MixedScopeError };
