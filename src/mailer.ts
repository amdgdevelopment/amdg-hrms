// Email through Google SMTP. Messages are queued in the platform database and sent in the background,
// so a slow or failing mail server never blocks the portal. Failed messages are retried (5 attempts).
import * as tenant from './tenant';
import * as template from './emailTemplate';
import { get, all, run, PLATFORM_NAME } from './db';
import T from './time';
import type { SendMailOptions } from 'nodemailer';
import type { Company, Count, EmailMessage } from './types/rows';

// What a failed send can say about itself (nodemailer's error fields).
interface MailError { message: string; code?: string; command?: string; response?: string; responseCode?: number }
interface Transport { sendMail(m: SendMailOptions): Promise<unknown> }

let waitUntil: ((p: Promise<unknown>) => void) | null = null;
try { ({ waitUntil } = require('@vercel/functions') as typeof import('@vercel/functions')); } catch { /* not on Vercel */ }

let transport: Transport | null = null;
const configured = () => !!(transport || (process.env.SMTP_USER && process.env.SMTP_PASS));
const setTransport = (t: Transport) => { transport = t; }; // tests

function getTransport() {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT) || 465;
    transport = (require('nodemailer') as typeof import('nodemailer')).createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com', port, secure: port === 465,
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000, // a sign-in waits for its code
      auth: { user: process.env.SMTP_USER, pass: String(process.env.SMTP_PASS).replace(/\s+/g, '') }, // Google shows app passwords with spaces
    });
  }
  return transport;
}

// Every message goes out as themed HTML with the plain text beside it.
const content = (brand: string, subject: string, text: string) => ({
  subject, text, html: template.render({ subject, text, brand, appUrl: appUrl() }), attachments: template.attachments(),
});

// Public address used for links in emails. Never taken from request headers, which a visitor can forge.
const appUrl = () => String(process.env.APP_URL || process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const signInLine = (company: Pick<Company, 'slug'> | null) => (appUrl()
  ? `Sign in: ${appUrl()}/login${company ? `?company=${company.slug}` : ''}`
  : `Sign in to the portal${company ? ` with company code "${company.slug}"` : ''}.`);

function send({ to, subject, text }: { to: string | null | undefined; subject: string; text: string }) {
  if (!to || !configured()) return false;
  const company = tenant.current();
  tenant.platform(() => run('INSERT INTO email_outbox(company_id,from_name,to_addr,subject,body,created_at) VALUES(?,?,?,?,?,?)',
    company ? company.id : null, company ? company.name : PLATFORM_NAME, to,
    String(subject).replace(/[\r\n]+/g, ' ').slice(0, 200), text, T.stamp()));
  kick();
  return true;
}

// Runs after the current request's own work, so nothing is sent from inside a database transaction.
// On Vercel the function is kept alive until it is done.
function later<T>(fn: () => T | Promise<T>): Promise<T | undefined> {
  const p = new Promise((resolve) => setImmediate(resolve)).then(fn).catch((e: Error) => { console.error('[mail]', e.message); return undefined; });
  if (process.env.VERCEL && waitUntil) waitUntil(p);
  return p;
}
function kick() { later(flush); }

// Links in emails need both a mail server and the portal's public address.
const linksEnabled = () => configured() && !!appUrl();

// For messages that carry a secret link or code: sent straight away and never queued, so the secret is not stored in
// the database. The outbox gets a row without the text, for the record. There is no retry: ask for a new one instead.
// Resolves to true when the mail server took the message.
function sendNow({ to, subject, text, secret }: { to: string | null | undefined; subject: string; text: string; secret?: string }) {
  if (!to || !configured()) return false;
  const company = tenant.current();
  const name = company ? company.name : PLATFORM_NAME;
  const title = String(subject).replace(/[\r\n]+/g, ' ').slice(0, 200);
  return later(async () => {
    let failed: string | null = null;
    try {
      await getTransport().sendMail({ from: { name, address: process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@localhost' }, to, ...content(name, title, text) });
    } catch (e) {
      failed = String((e as MailError).message).replace(/token=[\w-]+/g, 'token=...');
      if (secret) failed = failed.split(secret).join('...');
      failed = failed.slice(0, 300);
    }
    tenant.platform(() => run("INSERT INTO email_outbox(company_id,from_name,to_addr,subject,body,status,attempts,last_error,created_at,sent_at) VALUES(?,?,?,?,'',?,1,?,?,?)",
      company ? company.id : null, name, to, title, failed ? 'failed' : 'sent', failed, T.stamp(), failed ? null : T.stamp()));
    return !failed;
  });
}

// True when the server refused this one message or its address. Anything else (connection, login, sender,
// daily sending limit) would hit every message alike.
function onlyThisMessage(e: MailError) {
  if (e.responseCode === 421 || /\b5\.4\.5\b/.test(String(e.response || ''))) return false;
  if (e.code === 'EMESSAGE') return true;
  return e.code === 'EENVELOPE' && (e.command === 'RCPT TO' || (e.command === 'API' && /recipient/i.test(e.message)));
}

let sending: Promise<{ sent: number }> | null = null;
// Sends what is queued. A call made while a run is going waits for that run. No new message is started after "until".
function flush(until = Infinity): Promise<{ sent: number }> {
  if (!configured()) return Promise.resolve({ sent: 0 });
  return (sending ||= sendQueued(until).finally(() => { sending = null; }));
}
async function sendQueued(until: number) {
  let sent = 0;
  await tenant.platform(async () => {
    run("UPDATE email_outbox SET status='queued' WHERE status='sending' AND claimed_at<?", Date.now() - 10 * 60000);
    let after = 0; // each message is tried once per run, so a refused one does not use up its attempts at once
    for (let batch = 0; batch < 20; batch++) {
      const rows = all<EmailMessage>("SELECT * FROM email_outbox WHERE status='queued' AND id>? ORDER BY id LIMIT 25", after);
      if (!rows.length) break;
      for (const m of rows) {
        if (Date.now() >= until) return;
        after = m.id;
        if (!run("UPDATE email_outbox SET status='sending',claimed_at=? WHERE id=? AND status='queued'", Date.now(), m.id).changes) continue;
        try {
          await getTransport().sendMail({
            from: { name: m.from_name || PLATFORM_NAME, address: process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@localhost' },
            to: m.to_addr, ...content(m.from_name || PLATFORM_NAME, m.subject, m.body),
          });
          // The text is erased once sent: it can contain temporary passwords.
          run("UPDATE email_outbox SET status='sent',body='',sent_at=?,attempts=attempts+1,last_error=NULL WHERE id=?", T.stamp(), m.id);
          sent++;
        } catch (err) {
          const e = err as MailError;
          const last = m.attempts + 1 >= 5;
          run(`UPDATE email_outbox SET status=?,attempts=attempts+1,last_error=?${last ? ",body=''" : ''} WHERE id=?`, last ? 'failed' : 'queued', String(e.message).slice(0, 300), m.id);
          if (!onlyThisMessage(e)) return; // try again later
        }
      }
    }
  });
  return { sent };
}

const status = () => tenant.platform(() => ({
  configured: configured(),
  queued: get<Count>("SELECT COUNT(*) c FROM email_outbox WHERE status IN ('queued','sending')")!.c,
  failed: get<Count>("SELECT COUNT(*) c FROM email_outbox WHERE status='failed'")!.c,
  sent: get<Count>("SELECT COUNT(*) c FROM email_outbox WHERE status='sent'")!.c,
  lastError: get<EmailMessage>('SELECT last_error FROM email_outbox WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 1')?.last_error || null,
}));

function accountEmail({ to, name, loginId, password, reset }: { to: string | null | undefined; name: string | null | undefined; loginId: string | null | undefined; password: string; reset?: boolean }) {
  const company = tenant.current();
  return send({
    to, subject: reset ? 'Your password was reset' : `Your account at ${company ? company.name : PLATFORM_NAME}`,
    text: `Hello ${name},\n\n${reset ? 'Your password has been reset.' : 'An account has been created for you.'}\n\nLogin: ${loginId}\nTemporary password: ${password}\nYou must change it when you first sign in.\n\n${signInLine(company)}\n`,
  });
}

function start() { setInterval(() => flush().catch(() => {}), 60000).unref(); }

export { configured, linksEnabled, appUrl, later, sendNow, setTransport, send, flush, status, accountEmail, signInLine, start };
