// Public sign-up: a company administrator registers the company and gets a free trial.
import { Router } from 'express';
const router = Router();
import * as saas from '../saas';
import * as mailer from '../mailer';
import * as verification from '../verification';
import * as tenant from '../tenant';
import { get } from '../db';
import startSession from '../startSession';
import type { Response } from 'express';
import type { User } from '../types/rows';
import type { Flash, Form } from '../types/express';

const recent = new Map<string | undefined, number[]>(); // sign-ups per address in the last hour
const LIMIT = 5;

const page = (res: Response, f: Form, errors: string[], status = 200): void => res.status(status).render('register', { title: 'Register your company', f, errors, days: saas.TRIAL_DAYS, freeStaff: saas.freePlan()?.max_staff ?? null });

router.get('/register', (req, res) => {
  if (req.user) return res.redirect('/');
  if (process.env.ALLOW_SIGNUP === '0') return res.status(403).render('error', { title: 'Sign-up closed', message: 'Please contact us to open a company account.' });
  page(res, {}, []);
});

router.post('/register', (req, res) => {
  if (req.user) return res.redirect('/');
  if (process.env.ALLOW_SIGNUP === '0') return res.status(403).render('error', { title: 'Sign-up closed', message: 'Please contact us to open a company account.' });
  const f = req.body as Form;
  const hits = (recent.get(req.ip) || []).filter((t) => Date.now() - t < 3600000);
  if (hits.length >= LIMIT) return page(res, f, ['Too many sign-ups from this network. Please try again later.'], 429);
  const errors = saas.validateSignup(f);
  if (errors.length) return page(res, f, errors, 422);
  const company = saas.createCompany(f);
  recent.set(req.ip, [...hits, Date.now()]);
  return tenant.runAs(company, () => {
    const user = get<User>("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
    const subject = `Welcome to ${company.name}'s HR portal`;
    const text = `Hello ${company.contact_name},\n\n${company.name} is registered. Your free trial runs for ${saas.TRIAL_DAYS} days. After that it stays free for up to ${saas.freePlan()!.max_staff} active staff, and you can choose a paid plan at any time.\n\nCompany code: ${company.slug} (your staff need it to sign in)\nLogin: ${company.contact_email}\n\n${mailer.signInLine(company)}\n`;
    // With links available, the address must be verified before staff can be added.
    if (mailer.linksEnabled()) {
      verification.markPending(company.id, company.contact_email!);
      verification.sendLink(company.id, company.contact_email!, subject, text);
    } else mailer.send({ to: company.contact_email, subject, text });
    const welcome: Flash = { type: 'ok', msg: `Welcome! Your company code is "${company.slug}". Start with Settings (office time and location), then add your staff.` };
    return startSession(req, res, company, user!, (msg) => page(res, f, [msg], 500), welcome);
  });
});

export default router;
