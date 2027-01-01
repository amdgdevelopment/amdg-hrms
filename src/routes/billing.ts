// The company administrator's view of the subscription. A plan is asked for here; a main administrator approves it
// after being paid, outside the portal.
import { Router } from 'express';
const router = Router();
import { get, all, run, tx, drv } from '../db';
import { requireRole } from '../auth';
import { audit } from '../audit';
import { flash } from '../util';
import * as saas from '../saas';
import * as tenant from '../tenant';
import T from '../time';
import type { PlanRequest } from '../types/rows';
import type { Form } from '../types/express';

const admin = requireRole('admin');
type Asked = PlanRequest & { plan: string };
// Requests live in the platform database; the company is always the one in the session.
const requestsOf = (companyId: number) => tenant.platform(() => all<Asked>(
  'SELECT r.*, p.name plan FROM plan_requests r JOIN plans p ON p.id=r.plan_id WHERE r.company_id=? ORDER BY r.id DESC LIMIT 10', companyId));

router.get('/billing', admin, (req, res) => {
  const c = req.company!;
  const sales = saas.contacts();
  const requests = requestsOf(c.id);
  res.render('billing', {
    title: 'Subscription', c, state: saas.state(c), ends: saas.endsOn(c), plan: saas.planOf(c), overLimit: saas.overLimit(c),
    plans: saas.planCards(true), free: saas.freePlan(), used: saas.activeStaff(c), payments: saas.payments(c.id),
    pending: requests.find((r) => r.status === 'pending') || null, requests,
    sales, contact: sales.email || process.env.SMTP_USER || '',
  });
});

router.post('/billing/request', admin, (req, res) => {
  const b = req.body as Form;
  const refuse = (msg: string) => { flash(req, 'err', msg); res.redirect('/billing'); };
  const plan = saas.planById(b.plan_id);
  const months = saas.periodMonths({ ...b, months: b.months || '1' }), note = String(b.note || '').trim();
  if (!plan || !plan.active) return refuse('Choose one of the offered plans.');
  if (saas.isFreePlan(plan.id)) return refuse('The Free plan needs no request: it applies by itself when a trial or subscription ends.');
  if (!months || saas.priceFor(plan, months) === null) return refuse('Choose a billing period that this plan offers.');
  if (note.length > 500) return refuse('The note can be at most 500 characters.');
  const companyId = req.company!.id;
  const by = req.support ? req.platformAdmin!.email : req.user!.email || req.user!.name;
  const id = tenant.platform(() => tx(() => {
    drv.lockTx(); // one waiting request per company, however many times the button is pressed
    if (get("SELECT 1 FROM plan_requests WHERE company_id=? AND status='pending'", companyId)) return 0;
    return Number(run('INSERT INTO plan_requests(company_id,plan_id,months,note,requested_by,created_at) VALUES(?,?,?,?,?,?)',
      companyId, plan.id, months, note || null, by, T.stamp()).lastInsertRowid);
  }));
  if (!id) return refuse('A request is already waiting. Cancel it first to ask for something else.');
  audit(req, 'plan_request', 'plan_request', id, { plan: plan.name, months });
  flash(req, 'ok', 'Request sent. The plan starts once payment is received and the request is approved.');
  res.redirect('/billing');
});

router.post('/billing/request/cancel', admin, (req, res) => {
  const companyId = req.company!.id;
  const changed = tenant.platform(() => Number(run("UPDATE plan_requests SET status='cancelled',decided_at=? WHERE company_id=? AND status='pending'", T.stamp(), companyId).changes));
  if (changed) audit(req, 'plan_request_cancel', 'plan_request', null, {});
  flash(req, changed ? 'ok' : 'err', changed ? 'Request cancelled.' : 'There is no waiting request.');
  res.redirect('/billing');
});

export default router;
