// One-time secrets for links sent by email. The link carries 32 random bytes; the database keeps only their
// SHA-256, so a copy of the database cannot be used to open an account. Kept in the platform database.
import crypto from 'crypto';
import { drv, get, run, tx } from './db';
import * as tenant from './tenant';
import type { AccountToken, Count } from './types/rows';

export type Purpose = AccountToken['purpose'];
export type Scope = AccountToken['scope'];
// Whose link it is. A "verify" link belongs to the company as a whole (accountId 0).
export interface Subject { purpose: Purpose; scope: Scope; companyId: number; accountId: number }

const MINUTES: Record<Purpose, number> = { reset: 30, verify: 24 * 60 };
// A main administrator's "verify" link moves the account to a new email address, so it lasts only an hour.
const minutes = (s: Subject) => (s.scope === 'platform' && s.purpose === 'verify' ? 60 : MINUTES[s.purpose]);
const PER_MINUTE = 1, PER_HOUR = 3;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const fingerprint = (passwordHash: string) => sha(`pw:${passwordHash}`);
const WHERE = 'purpose=? AND scope=? AND company_id=? AND account_id=?';
const of = (s: Subject) => [s.purpose, s.scope, s.companyId, s.accountId] as const;

// Has this account been sent as many links as it may have for now?
const limited = (s: Subject) => tenant.platform(() => {
  const since = (ms: number) => get<Count>(`SELECT COUNT(*) c FROM account_tokens WHERE ${WHERE} AND created_at>?`, ...of(s), Date.now() - ms)!.c;
  return since(60000) >= PER_MINUTE || since(3600000) >= PER_HOUR;
});

// A new link secret, or null when rate limited. Earlier unused links of the same kind stop working.
// passwordHash ties a reset link to the password it is meant to replace.
function issue(s: Subject, email: string, passwordHash?: string): string | null {
  return tenant.platform(() => tx(() => {
    drv.lockTx();
    const now = Date.now();
    run('DELETE FROM account_tokens WHERE expires_at<?', now - 24 * 3600000);
    if (limited(s)) return null;
    run(`UPDATE account_tokens SET used_at=? WHERE ${WHERE} AND used_at=0`, now, ...of(s));
    const token = crypto.randomBytes(32).toString('base64url');
    run('INSERT INTO account_tokens(purpose,scope,company_id,account_id,email,pw_fingerprint,token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ...of(s), email, passwordHash ? fingerprint(passwordHash) : '', sha(token), now + minutes(s) * 60000, now);
    return token;
  }));
}

// The unused, unexpired link behind a secret. The caller still checks that the account has not changed.
const find = (token: string, purpose: Purpose, scope: Scope) => tenant.platform(() => get<AccountToken>(
  'SELECT * FROM account_tokens WHERE token_hash=? AND purpose=? AND scope=? AND used_at=0 AND expires_at>?',
  sha(token), purpose, scope, Date.now())) || null;

// Still the same address and password as when the link was made?
const matches = (t: AccountToken, email: string | null | undefined, passwordHash: string) =>
  String(email || '').toLowerCase() === t.email.toLowerCase() && t.pw_fingerprint === fingerprint(passwordHash);

// Uses a link up. False if it was already used or has expired, so it works once however many requests arrive.
const consume = (t: AccountToken) => tenant.platform(() => Number(
  run('UPDATE account_tokens SET used_at=? WHERE id=? AND used_at=0 AND expires_at>?', Date.now(), t.id, Date.now()).changes) === 1);

export { limited, issue, find, matches, consume };
