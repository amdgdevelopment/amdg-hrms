import { Router } from 'express';
const router = Router();
import path from 'path';
import fs from 'fs';
import QRCode from 'qrcode';
import PDFDocument from 'pdfkit';
import { get, setting } from '../db';
import { UPLOAD_DIR } from '../util';
import { cardUrl } from '../cardLink';
import T from '../time';
import type { Request, Response } from 'express';
import { ROOT } from '../paths';
import type { Employee, StoredFile } from '../types/rows';

// The card's QR opens the person's card page (routes/cardScan.ts). It can never mark attendance.
const QR = { margin: 2, errorCorrectionLevel: 'M' } as const;
const fileData = (name: string) => {
  const row = get<StoredFile>('SELECT data FROM stored_files WHERE name=?', name);
  return row ? Buffer.from(row.data) : null;
};
// "If found, please return to", from Settings.
const returnTo = () => ({ name: setting('org_name'), address: setting('return_address'), phone: setting('return_phone') });

type CardEmployee = Employee & { status: string; department: string | null; designation: string | null };
function load(req: Request, res: Response) {
  const id = req.params.id ? Number(req.params.id) : req.user!.employee_id;
  if (req.user!.role !== 'admin' && id !== req.user!.employee_id) { res.status(403).render('error', { title: 'Not allowed', message: 'You can only view your own ID card.' }); return null; }
  const e = get<CardEmployee>(
    `SELECT e.*, u.status, d.name department, g.name designation FROM employees e JOIN users u ON u.employee_id=e.id
       LEFT JOIN departments d ON d.id=e.department_id LEFT JOIN designations g ON g.id=e.designation_id WHERE e.id=?`, id);
  if (!e) { res.status(404).render('error', { title: 'Not found', message: 'Employee not found.' }); return null; }
  return e;
}

router.get('/idcard{/:id}', async (req, res) => {
  const e = load(req, res); if (!e) return;
  const scanUrl = cardUrl(req, e.id);
  const logo = setting('logo') ? `/files/${setting('logo')}` : '/static/img/logo-emblem.png';
  const contact = returnTo();
  const qr = await QRCode.toDataURL(scanUrl, { ...QR, width: 440 });
  res.render('idcard', { title: 'Digital ID card', e, qr, scanUrl, logo, contact });
});

router.get('/idcard-pdf{/:id}', async (req, res) => {
  const e = load(req, res); if (!e) return;
  const org = setting('org_name');
  const qr = await QRCode.toBuffer(cardUrl(req, e.id), { ...QR, width: 440 });
  const W = 243, H = 380; // ~ CR80 portrait in points (3.37in x 5.3in scaled)
  const doc = new PDFDocument({ size: [W, H], margin: 0 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${e.emp_code}-id-card.pdf"`);
  doc.pipe(res);
  doc.rect(0, 0, W, H).fill('#ffffff');
  doc.rect(0, 0, W, 74).fill('#17324D');
  doc.roundedRect(10, 17, 40, 40, 8).fill('#ffffff');
  const emblem = path.join(ROOT, 'public', 'img', 'logo-emblem.png');
  const fit = { fit: [36, 36] as [number, number], align: 'center' as const, valign: 'center' as const };
  const logo = setting('logo') ? fileData(setting('logo')) : null;
  try { doc.image(logo || emblem, 12, 19, fit); } catch { /* logo file missing or unreadable: leave the white tile */ }
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(13).text(org, 58, 14, { width: W - 66, height: 32, ellipsis: true });
  doc.font('Helvetica').fontSize(7.5).fillColor('#cfe0f2').text('STAFF IDENTITY CARD', 58, 50);
  // photo
  // Photo: stored in the database (older local installs may still have it on disk)
  let photo = null;
  if (e.photo && /\.(jpe?g|png)$/i.test(e.photo)) {
    photo = fileData(e.photo);
    if (!photo) { const f = path.join(UPLOAD_DIR, path.basename(e.photo)); if (fs.existsSync(f)) photo = fs.readFileSync(f); }
  }
  doc.roundedRect(W / 2 - 41.5, 88, 83, 108, 6).lineWidth(1.5).stroke('#17324D');
  if (photo) {
    try { doc.image(photo, W / 2 - 39.5, 90, { fit: [79, 104], align: 'center', valign: 'center' }); } catch { /* unsupported image: leave blank */ }
  } else {
    doc.fillColor('#c9d3de').font('Helvetica-Bold').fontSize(36).text((e.name || '?').trim()[0]!.toUpperCase(), W / 2 - 45, 122, { width: 90, align: 'center' });
  }
  doc.fillColor('#17324D').font('Helvetica-Bold').fontSize(12).text(e.name, 12, 199, { width: W - 24, height: 29, align: 'center', ellipsis: true });
  doc.font('Helvetica').fontSize(9).fillColor('#444').text(e.designation || '', 12, 229, { width: W - 24, height: 11, align: 'center', ellipsis: true });
  doc.fontSize(8.5).text(e.department || '', 12, 241, { width: W - 24, height: 11, align: 'center', ellipsis: true });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#17324D').text(`ID: ${e.emp_code}`, 12, 254, { width: W - 24, align: 'center' });
  doc.font('Helvetica').fontSize(8).fillColor('#444').text(`Joined: ${T.fmtDate(e.doj)}`, 12, 269, { width: W - 24, align: 'center' });
  doc.image(qr, W / 2 - 40, 283, { width: 80 });
  doc.rect(0, H - 14, W, 14).fill(e.status === 'active' ? '#1b7f4b' : '#b3261e');
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(7).text(e.status === 'active' ? 'ACTIVE' : String(e.status).toUpperCase(), 0, H - 10, { width: W, align: 'center' });

  // ---- back. Every text has a fixed height, so a long one is cut short instead of starting another page.
  const back = returnTo();
  doc.addPage({ size: [W, H], margin: 0 });
  doc.rect(0, 0, W, H).fill('#ffffff');
  doc.rect(0, 0, W, 44).fill('#17324D');
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text(org, 12, 10, { width: W - 24, height: 28, align: 'center', ellipsis: true });
  const line = (text: string, y: number, height: number, size = 9, bold = false, color = '#17324D') => doc.fillColor(color)
    .font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).text(text.replace(/\r\n?/g, '\n'), 14, y, { width: W - 28, height, ellipsis: true });
  const field = (label: string, value: string | null, y: number, height = 11) => {
    line(label.toUpperCase(), y, 9, 6.5, false, '#6a7685');
    line(value || '-', y + 9, height);
  };
  field('Blood group', e.blood_group, 52);
  field('Mobile', e.mobile, 76);
  field('Date of birth', e.dob ? T.fmtDate(e.dob) : null, 100);
  field('Address', e.address, 124, 32);
  field('Emergency contact', e.emergency_contact, 174, 22);
  doc.moveTo(14, 212).lineTo(W - 14, 212).lineWidth(0.5).stroke('#c5d0dc');
  line('IF FOUND, PLEASE RETURN TO', 220, 9, 6.5, false, '#6a7685');
  line(back.name, 231, 22, 9, true);
  if (back.address) line(back.address, 255, 33, 8);
  if (back.phone) line(`Phone: ${back.phone}`, 292, 11, 8);
  doc.moveTo(W - 134, 344).lineTo(W - 14, 344).lineWidth(0.5).stroke('#17324D');
  doc.fillColor('#6a7685').font('Helvetica').fontSize(7).text('Authorised signature', W - 134, 349, { width: 120, align: 'center' });
  doc.end();
});

export default router;
