const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { get, all, run } = require('./db');
const T = require('./time');
const tenant = require('./tenant');

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

function makeUpload({ kinds, maxMb }) {
  return multer({
    storage: multer.memoryStorage(), // files are saved into the database (Vercel has no persistent disk)
    limits: { fileSize: maxMb * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(kinds.includes(ext) ? null : new Error(`File type ${ext || '(none)'} is not allowed. Allowed: ${kinds.join(', ')}`), kinds.includes(ext));
    },
  });
}
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
// Saves an uploaded file in the database and returns its generated name. The type is taken from the extension, never from the client.
function storeFile(file) {
  const ext = path.extname(file.originalname).toLowerCase();
  const name = crypto.randomBytes(16).toString('hex') + ext;
  run('INSERT INTO stored_files(name,mime,size,data,created_at) VALUES(?,?,?,?,?)', name, MIME[ext] || 'application/octet-stream', file.size, file.buffer, T.stamp());
  return name;
}
const photoUpload = makeUpload({ kinds: ['.jpg', '.jpeg', '.png', '.webp'], maxMb: 3 });
const docUpload = makeUpload({ kinds: ['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx'], maxMb: 4 });

// Staff photos are stored as 3:4 portraits (600 x 800 JPEG). The browser lets the user frame the crop;
// this makes sure the ratio holds whatever is sent. Re-encoding also drops camera metadata such as GPS.
async function portrait(file) {
  const sharp = require('sharp');
  const buffer = await sharp(file.buffer, { limitInputPixels: 50e6 }).rotate()
    .resize(600, 800, { fit: 'cover', position: 'attention' }).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
  return { ...file, buffer, size: buffer.length, originalname: 'photo.jpg' };
}

// Wrap a multer middleware so upload errors become flash messages instead of crashes.
// Multer's stream callbacks lose the company context, so it is restored before carrying on.
const safeUpload = (mw, field) => (req, res, next) => {
  const company = tenant.current();
  mw.single(field)(req, res, (err) => tenant.runAs(company, async () => {
    if (err) { req.uploadError = err.message; req.body = req.body || {}; }
    else if (field === 'photo' && req.file) {
      try { req.file = await portrait(req.file); }
      catch { req.uploadError = 'That photo could not be read. Please use a normal JPG, PNG or WebP picture.'; req.file = undefined; }
    }
    next();
  }));
};

// Who may a user see? Staff: only themselves. Others: everyone.
const canSeeAll = (user) => user && user.role !== 'staff';

function visibleEmployeeIds(user) {
  if (canSeeAll(user)) return all('SELECT id FROM employees WHERE track_attendance=1 OR id IN (SELECT employee_id FROM users WHERE status=\'active\')').map((r) => r.id);
  return [user.employee_id];
}

const dateParam = (v, T, fallback) => (T.isDate(v) ? v : fallback);

function lists() {
  return {
    departments: all('SELECT * FROM departments ORDER BY name'),
    designations: all('SELECT * FROM designations ORDER BY name'),
  };
}

// Query values come from the address bar: a repeated key arrives as an array (the first one counts),
// and a number the database cannot take ("abc", "1e999", "1.5") becomes 0.
const one = (v) => String([].concat(v ?? '')[0]);
const intParam = (v) => (/^\d{1,9}$/.test(one(v)) ? Number(one(v)) : 0);

function flash(req, type, msg) { req.session.flash = { type, msg }; }

module.exports = { one, intParam, UPLOAD_DIR, MIME, storeFile, photoUpload, docUpload, safeUpload, canSeeAll, visibleEmployeeIds, dateParam, lists, flash };
