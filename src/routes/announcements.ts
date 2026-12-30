import { Router } from 'express';
const router = Router();
import { all, run, get } from '../db';
import { requireRole } from '../auth';
import { audit } from '../audit';
import { notifyAll } from '../notify';
import { flash, lists } from '../util';
import T from '../time';
import type { Announcement } from '../types/rows';
import type { Form } from '../types/express';

router.get('/announcements', (req, res) => {
  const rows = all<Announcement & { department: string | null; author: string | null }>(
    `SELECT a.*, d.name department, e.name author FROM announcements a
       LEFT JOIN departments d ON d.id=a.department_id
       LEFT JOIN users u ON u.id=a.created_by LEFT JOIN employees e ON e.id=u.employee_id
      WHERE a.department_id IS NULL OR a.department_id=? OR ?='admin' ORDER BY a.id DESC LIMIT 100`,
    req.user!.department_id || 0, req.user!.role);
  res.render('announcements', { title: 'Announcements', rows, ...lists() });
});

router.post('/announcements', requireRole('admin'), (req, res) => {
  const b = req.body as Form;
  const title = String(b.title || '').trim();
  const body = String(b.body || '').trim();
  if (!title || !body) { flash(req, 'err', 'Title and message are required.'); return res.redirect('/announcements'); }
  const dep = Number(b.department_id) || null;
  const r = run('INSERT INTO announcements(title,body,department_id,created_by,created_at) VALUES(?,?,?,?,?)', title, body, dep, req.user!.id, T.stamp());
  notifyAll(`Announcement: ${title}`, body.slice(0, 140), '/announcements', dep, true);
  audit(req, 'announcement_create', 'announcement', Number(r.lastInsertRowid), { title });
  flash(req, 'ok', 'Announcement posted and staff notified.');
  res.redirect('/announcements');
});

router.post('/announcements/:id/delete', requireRole('admin'), (req, res) => {
  if (get('SELECT 1 FROM announcements WHERE id=?', String(req.params.id))) {
    run('DELETE FROM announcements WHERE id=?', String(req.params.id));
    audit(req, 'announcement_delete', 'announcement', Number(req.params.id), {});
  }
  res.redirect('/announcements');
});

export default router;
