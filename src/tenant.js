// Which company is the current request working for? Every database call is routed by this.
// No company = the platform (control) database: companies, plans, sessions, email outbox.
const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();
const current = () => als.getStore() || null;
const key = () => { const c = current(); return c ? `t_${Number(c.id)}` : 'platform'; };
const runAs = (company, fn) => als.run(company || null, fn);
const platform = (fn) => als.run(null, fn);
const enter = (company) => als.enterWith(company || null); // tests and scripts only

module.exports = { current, key, runAs, platform, enter };
