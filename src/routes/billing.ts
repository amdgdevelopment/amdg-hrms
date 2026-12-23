// The company administrator's view of the subscription. Payments are recorded by the main administrator.
import { Router } from 'express';
const router = Router();
import { requireRole } from '../auth';
import * as saas from '../saas';

router.get('/billing', requireRole('admin'), (req, res) => {
  const c = req.company!;
  res.render('billing', {
    title: 'Subscription', c, state: saas.state(c), ends: saas.endsOn(c), plan: saas.planById(c.plan_id),
    plans: saas.plans().filter((p) => p.active), used: saas.activeStaff(c), payments: saas.payments(c.id),
    contact: process.env.SALES_EMAIL || process.env.SMTP_USER || '',
  });
});

export default router;
