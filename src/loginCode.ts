// Second sign-in step for main administrators: a 6-digit code sent by email. Neither the code nor a hash of it is stored:
// it is worked out again from the signing key and the request's row. The email goes through sendNow, so it is not queued.
import crypto from 'crypto';
import { drv, get, run, tx } from './db';
import * as tenant from './tenant';
import * as mailer from './mailer';
import secret from './secret';
import type { Count, LoginCode, PlatformAdmin } from './types/rows';

const MINUTES = 1, MAX_ATTEMPTS = 5, RESEND_SECONDS = 60, PER_HOUR = 5;

// Needs a mail server. PLATFORM_2FA=0 turns the step off, for when email is broken.
const required = () => process.env.PLATFORM_2FA !== '0' && mailer.configured();

// The code belonging to one request. Without the signing key the row says nothing about it.
const codeFor = (adminId: number, id: number, createdAt: number) => String(
  crypto.createHmac('sha256', secret()).update(`login:${adminId}:${id}:${createdAt}`).digest().readUIntBE(0, 6) % 1000000).padStart(6, '0');

// The newest code that can still be entered.
const live = (adminId: number) => tenant.platform(() => get<LoginCode>(
  'SELECT * FROM platform_login_codes WHERE admin_id=? AND used_at=0 AND expires_at>? AND attempts<? ORDER BY id DESC LIMIT 1',
  adminId, Date.now(), MAX_ATTEMPTS)) || null;

const cancel = (adminId: number) => tenant.platform(() => run('UPDATE platform_login_codes SET used_at=? WHERE admin_id=? AND used_at=0', Date.now(), adminId));

export type Sent = { id: number } | { error: 'wait' | 'limit' | 'failed' };

// Emails a new code and voids earlier ones. Codes that were used to sign in do not count towards the limits.
async function send(a: PlatformAdmin): Promise<Sent> {
  const made = tenant.platform(() => tx((): { id: number; createdAt: number } | { error: 'wait' | 'limit' } => {
    drv.lockTx();
    const now = Date.now();
    run('DELETE FROM platform_login_codes WHERE created_at<?', now - 24 * 3600000);
    const since = (ms: number) => get<Count>('SELECT COUNT(*) c FROM platform_login_codes WHERE admin_id=? AND verified=0 AND created_at>?', a.id, now - ms)!.c;
    if (since(RESEND_SECONDS * 1000)) return { error: 'wait' };
    if (since(3600000) >= PER_HOUR) return { error: 'limit' };
    cancel(a.id);
    return { id: Number(run('INSERT INTO platform_login_codes(admin_id,expires_at,created_at) VALUES(?,?,?)', a.id, now + MINUTES * 60000, now).lastInsertRowid), createdAt: now };
  }));
  if ('error' in made) return made;
  const code = codeFor(a.id, made.id, made.createdAt);
  const ok = await tenant.platform(() => mailer.sendNow({
    to: a.email, subject: 'Your sign-in code', secret: code,
    text: `Hello ${a.name},\n\nYour sign-in code is ${code}\n\nIt works once, for ${MINUTES} minute. If you did not try to sign in, change your password now.\n`,
  }));
  if (ok) return { id: made.id };
  tenant.platform(() => run('DELETE FROM platform_login_codes WHERE id=?', made.id)); // nothing was sent, so it does not count
  return { error: 'failed' };
}

// Each try is counted before the code is compared, so parallel requests cannot get more than the maximum.
function check(id: number, adminId: number, code: string): 'ok' | 'wrong' | 'dead' {
  return tenant.platform(() => {
    const counted = Number(run('UPDATE platform_login_codes SET attempts=attempts+1 WHERE id=? AND admin_id=? AND used_at=0 AND expires_at>? AND attempts<?',
      id, adminId, Date.now(), MAX_ATTEMPTS).changes) === 1;
    if (!counted) return 'dead';
    const row = get<LoginCode>('SELECT * FROM platform_login_codes WHERE id=?', id)!;
    if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(code).digest(), crypto.createHash('sha256').update(codeFor(adminId, id, Number(row.created_at))).digest())) return row.attempts >= MAX_ATTEMPTS ? 'dead' : 'wrong';
    return Number(run('UPDATE platform_login_codes SET used_at=?, verified=1 WHERE id=? AND used_at=0', Date.now(), id).changes) === 1 ? 'ok' : 'dead';
  });
}

export { required, live, send, check, cancel };
