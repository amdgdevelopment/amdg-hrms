// Private file access: nothing is public. Each file is released only to people who may see it.
import { Router } from 'express';
const router = Router();
import path from 'path';
import fs from 'fs';
import { get, setting } from '../db';
import { UPLOAD_DIR, MIME } from '../util';
import type { Employee, StoredFile } from '../types/rows';

router.get('/files/:name', (req, res) => {
  const name = path.basename(String(req.params.name));
  const u = req.user!;
  let ok = false;
  if (get('SELECT 1 FROM employees WHERE photo=?', name)) ok = true; // photos: any signed-in user (directory / ID cards)
  if (name === setting('logo')) ok = true; // the company logo: any signed-in user of this company
  const leave = get<{ employee_id: number }>('SELECT employee_id FROM leave_applications WHERE attachment=?', name);
  if (leave) ok = u.role !== 'staff' ? true : leave.employee_id === u.employee_id;
  const doc = get<{ employee_id: number }>('SELECT employee_id FROM employee_documents WHERE file=?', name);
  if (doc) ok = u.role === 'admin' || doc.employee_id === u.employee_id;
  if (!ok) return res.status(403).render('error', { title: 'Not allowed', message: 'You do not have access to this file.' });

  const row = get<StoredFile>('SELECT mime,data FROM stored_files WHERE name=?', name);
  if (row) {
    res.set('Content-Type', row.mime || MIME[path.extname(name)] || 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=3600');
    return res.send(Buffer.from(row.data));
  }
  // Files saved by older versions of the app live on disk (local installs only).
  const legacy = path.join(UPLOAD_DIR, name);
  if (fs.existsSync(legacy)) return res.sendFile(legacy);
  res.status(404).render('error', { title: 'Not found', message: 'That file is no longer available.' });
});

export default router;
