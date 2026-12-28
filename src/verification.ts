// Email verification for companies that sign up themselves. A company has a row here only if it must verify
// (public sign-up while email links are available); no row means verified.
import { get, run } from './db';
import * as tenant from './tenant';
import * as tokens from './tokens';
import * as mailer from './mailer';
import T from './time';
import type { CompanyVerification } from './types/rows';

const subject = (companyId: number): tokens.Subject => ({ purpose: 'verify', scope: 'user', companyId, accountId: 0 });

// The pending verification of a company, or null when nothing has to be verified.
const unverified = (companyId: number) => tenant.platform(() => get<CompanyVerification>(
  'SELECT * FROM company_verification WHERE company_id=? AND verified_at IS NULL', companyId)) || null;

const markPending = (companyId: number, email: string) => tenant.platform(() => run(
  'INSERT INTO company_verification(company_id,email,created_at) VALUES(?,?,?)', companyId, email, T.stamp()));

const changeEmail = (companyId: number, email: string) => tenant.platform(() => run(
  'UPDATE company_verification SET email=? WHERE company_id=? AND verified_at IS NULL', email, companyId));

// With an email, only if that is the address waiting to be verified. True if something changed.
const markVerified = (companyId: number, email?: string) => tenant.platform(() => {
  const row = unverified(companyId);
  if (!row || (email !== undefined && row.email.toLowerCase() !== email.toLowerCase())) return false;
  return Number(run('UPDATE company_verification SET verified_at=? WHERE id=? AND verified_at IS NULL', T.stamp(), row.id).changes) === 1;
});

const limited = (companyId: number) => tokens.limited(subject(companyId));

// Emails a new 24-hour link after the given text. False when rate limited or email links are off.
function sendLink(companyId: number, to: string, mailSubject: string, text: string) {
  if (!mailer.linksEnabled()) return false;
  const token = tokens.issue(subject(companyId), to);
  if (!token) return false;
  mailer.sendNow({ to, subject: mailSubject, text: `${text}\nVerify your email address within 24 hours (needed before you can add staff):\n${mailer.appUrl()}/verify-email?token=${token}\n` });
  return true;
}

export { unverified, markPending, changeEmail, markVerified, limited, sendLink };
