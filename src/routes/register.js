// Public sign-up: a company administrator registers the company and gets a free trial.
const router = require('express').Router();
const saas = require('../saas');
const mailer = require('../mailer');
const tenant = require('../tenant');
const { get } = require('../db');
const startSession = require('../startSession');

const recent = new Map(); // sign-ups per address in the last hour
const LIMIT = 5;

const page = (res, f, errors, status = 200) => res.status(status).render('register', { title: 'Register your company', f, errors, days: saas.TRIAL_DAYS });

router.get('/register', (req, res) => {
  if (req.user) return res.redirect('/');
  if (process.env.ALLOW_SIGNUP === '0') return res.status(403).render('error', { title: 'Sign-up closed', message: 'Please contact us to open a company account.' });
  page(res, {}, []);
});

router.post('/register', (req, res) => {
  if (req.user) return res.redirect('/');
  if (process.env.ALLOW_SIGNUP === '0') return res.status(403).render('error', { title: 'Sign-up closed', message: 'Please contact us to open a company account.' });
  const f = req.body;
  const hits = (recent.get(req.ip) || []).filter((t) => Date.now() - t < 3600000);
  if (hits.length >= LIMIT) return page(res, f, ['Too many sign-ups from this network. Please try again later.'], 429);
  const errors = saas.validateSignup(f);
  if (errors.length) return page(res, f, errors, 422);
  const company = saas.createCompany(f);
  recent.set(req.ip, [...hits, Date.now()]);
  return tenant.runAs(company, () => {
    const user = get("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1");
    mailer.send({ to: company.contact_email, subject: `Welcome to ${company.name}'s HR portal`, text: `Hello ${company.contact_name},\n\n${company.name} is registered. Your free trial runs for ${saas.TRIAL_DAYS} days.\n\nCompany code: ${company.slug} (your staff need it to sign in)\nLogin: ${company.contact_email}\n\n${mailer.signInLine(company)}\n` });
    const welcome = { type: 'ok', msg: `Welcome! Your company code is "${company.slug}". Start with Settings (office time and location), then add your staff.` };
    return startSession(req, res, company, user, (msg) => page(res, f, [msg], 500), welcome);
  });
});

module.exports = router;
