const { run } = require('./db');
const T = require('./time');

function audit(req, action, entity, entityId, details) {
  const uid = req && req.session ? req.session.userId || null : null;
  const ip = req && req.ip ? req.ip : null;
  // Actions taken by the main administrator are marked as such in the company's own audit log.
  if (req && req.platformAdmin && typeof details !== 'string') details = { ...(details || {}), mainAdmin: req.platformAdmin.email };
  run('INSERT INTO audit_logs(user_id,action,entity,entity_id,details,ip,created_at) VALUES(?,?,?,?,?,?,?)',
    uid, action, entity || null, entityId || null,
    typeof details === 'string' ? details : JSON.stringify(details || {}), ip, T.stamp());
}

module.exports = { audit };
