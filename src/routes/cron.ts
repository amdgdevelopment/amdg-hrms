// The timed jobs for hosts with no always-running process (Vercel): a scheduler calls POST /cron/tick.
// Mounted before the session middleware, so it needs no sign-in, CSRF token or session, only the shared secret.
import crypto from 'crypto';
import { Router } from 'express';
import * as mailer from '../mailer';
import * as reminders from '../reminders';
import * as saas from '../saas';
const router = Router();

// The host stops a request after 30 s (vercel.json), so the work is cut off well before that.
const REMINDERS_MS = 10000, MAIL_MS = 18000, REPLY_MS = 25000;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest();

router.all('/cron/tick', async (req, res) => {
  const secret = process.env.CRON_SECRET || '';
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'POST' || secret.length < 16) return res.sendStatus(404);
  if (!crypto.timingSafeEqual(sha(req.get('authorization') || ''), sha(`Bearer ${secret}`))) return res.sendStatus(401);

  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await reminders.tick(new Date(), start + REMINDERS_MS);
    saas.sendRenewalReminders();
    // Anything not sent in time stays queued for the next call.
    await Promise.race([mailer.flush(start + MAIL_MS), new Promise((done) => { timer = setTimeout(done, start + REPLY_MS - Date.now()); })]);
    res.json({ ok: true }); // nothing about any company: the caller's log may be public
  } catch (e) {
    console.error('[cron]', (e as Error).message);
    res.status(500).json({ ok: false });
  } finally { clearTimeout(timer); }
});

export default router;
