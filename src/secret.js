// Key for signing sessions, location claims and ID cards: SESSION_SECRET, or a random one kept in the platform database.
const crypto = require('crypto');
const tenant = require('./tenant');
const { get, run } = require('./db');

let cached = null;
function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (cached) return cached;
  return tenant.platform(() => {
    run('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', 'secret', crypto.randomBytes(32).toString('hex'));
    cached = get("SELECT value FROM settings WHERE key='secret'").value;
    return cached;
  });
}

module.exports = secret;
