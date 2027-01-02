import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { get, all, run } from './db';
import T from './time';
import type { RequestHandler, Request } from 'express';
import type { Multer } from 'multer';
import { ROOT } from './paths';
import type { SessionUser } from './types/express';
import type { Id, Lookup } from './types/rows';
import * as tenant from './tenant';

const UPLOAD_DIR = path.join(ROOT, 'uploads');

function makeUpload({ kinds, maxMb }: { kinds: string[]; maxMb: number }) {
  return multer({
    storage: multer.memoryStorage(), // files are saved into the database (Vercel has no persistent disk)
    limits: { fileSize: maxMb * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (kinds.includes(ext)) cb(null, true);
      else cb(new Error(`File type ${ext || '(none)'} is not allowed. Allowed: ${kinds.join(', ')}`));
    },
  });
}
const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
// Saves an uploaded file in the database and returns its generated name. The type is taken from the extension, never from the client.
function storeFile(file: Express.Multer.File) {
  const ext = path.extname(file.originalname).toLowerCase();
  const name = crypto.randomBytes(16).toString('hex') + ext;
  run('INSERT INTO stored_files(name,mime,size,data,created_at) VALUES(?,?,?,?,?)', name, MIME[ext] || 'application/octet-stream', file.size, file.buffer, T.stamp());
  return name;
}
const photoUpload = makeUpload({ kinds: ['.jpg', '.jpeg', '.png', '.webp'], maxMb: 3 });
const importUpload = makeUpload({ kinds: ['.csv', '.xlsx'], maxMb: 1 });
const logoUpload = makeUpload({ kinds: ['.jpg', '.jpeg', '.png', '.webp'], maxMb: 2 });
const docUpload = makeUpload({ kinds: ['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx'], maxMb: 4 });

// Staff photos are stored as 3:4 portraits (600 x 800 JPEG). The browser lets the user frame the crop;
// this makes sure the ratio holds whatever is sent. Re-encoding also drops camera metadata such as GPS.
async function portrait(file: Express.Multer.File) {
  const sharp = require('sharp') as typeof import('sharp');
  const buffer = await sharp(file.buffer, { limitInputPixels: 50e6 }).rotate()
    .resize(600, 800, { fit: 'cover', position: 'attention' }).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
  return { ...file, buffer, size: buffer.length, originalname: 'photo.jpg' };
}

// The company logo: at most 400 x 400, never enlarged, as PNG so that transparency stays. The content decides what
// it is: an SVG (or anything else) under a picture's name is refused.
async function logoImage(file: Express.Multer.File) {
  const sharp = require('sharp') as typeof import('sharp');
  const image = sharp(file.buffer, { limitInputPixels: 50e6 });
  const { format } = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(String(format))) throw new Error('Not a PNG, JPG or WebP picture.');
  const buffer = await image.rotate().resize(400, 400, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  return { ...file, buffer, size: buffer.length, originalname: 'logo.png' };
}

// Wrap a multer middleware so upload errors become flash messages instead of crashes.
// Multer's stream callbacks lose the company context, so it is restored exactly as it was before carrying on.
const safeUpload = (mw: Multer, field: string): RequestHandler => (req, res, next) => {
  const restore = tenant.keep();
  mw.single(field)(req, res, (err?: unknown) => restore(async () => {
    if (err) { req.uploadError = (err as Error).message; req.body = req.body || {}; }
    else if (field === 'photo' && req.file) {
      try { req.file = await portrait(req.file); }
      catch { req.uploadError = 'That photo could not be read. Please use a normal JPG, PNG or WebP picture.'; req.file = undefined; }
    } else if (field === 'logo' && req.file) {
      try { req.file = await logoImage(req.file); }
      catch { req.uploadError = 'That logo could not be read. Please use a normal JPG, PNG or WebP picture.'; req.file = undefined; }
    }
    next();
  }));
};

// Who may a user see? Staff: only themselves. Others: everyone.
const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

const canSeeAll = (user: SessionUser) => user && user.role !== 'staff';

function visibleEmployeeIds(user: SessionUser) {
  if (canSeeAll(user)) return all<Id>('SELECT id FROM employees WHERE track_attendance=1 OR id IN (SELECT employee_id FROM users WHERE status=\'active\')').map((r) => r.id);
  return [user.employee_id];
}

const dateParam = (v: unknown, T: { isDate(s: unknown): boolean }, fallback: string) => (T.isDate(v) ? v as string : fallback);

function lists() {
  return {
    departments: all<Lookup>('SELECT * FROM departments ORDER BY name'),
    designations: all<Lookup>('SELECT * FROM designations ORDER BY name'),
  };
}

// Query values come from the address bar: a repeated key arrives as an array (the first one counts),
// and a number the database cannot take ("abc", "1e999", "1.5") becomes 0.
const one = (v: unknown) => String(([] as unknown[]).concat(v ?? '')[0]);
const intParam = (v: unknown) => (/^\d{1,9}$/.test(one(v)) ? Number(one(v)) : 0);

function flash(req: Request, type: 'ok' | 'err', msg: string) { req.session.flash = { type, msg }; }

export { one, intParam, BLOOD_GROUPS, UPLOAD_DIR, MIME, storeFile, logoUpload, photoUpload, docUpload, importUpload, safeUpload, canSeeAll, visibleEmployeeIds, dateParam, lists, flash };
