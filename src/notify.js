const { run, all, get, setting } = require('./db');
const T = require('./time');
const mailer = require('./mailer');
const tenant = require('./tenant');

function notify(userId, title, body, link) {
  if (!userId) return;
  run('INSERT INTO notifications(user_id,title,body,link,created_at) VALUES(?,?,?,?,?)', userId, title, body || '', link || null, T.stamp());
  if (!mailer.configured() || setting('email_notifications') !== '1') return;
  const u = get("SELECT e.email,e.name FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.id=? AND u.status='active'", userId);
  if (!u || !u.email) return;
  mailer.send({ to: u.email, subject: title, text: `Hello ${u.name},\n\n${title}\n${body ? body + '\n' : ''}\n${mailer.signInLine(tenant.current())}\n` });
}
function notifyRole(role, title, body, link) {
  for (const u of all("SELECT id FROM users WHERE role=? AND status='active'", role)) notify(u.id, title, body, link);
}
function notifyAll(title, body, link, departmentId) {
  const rows = departmentId
    ? all("SELECT u.id FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.status='active' AND e.department_id=?", departmentId)
    : all("SELECT id FROM users WHERE status='active'");
  for (const u of rows) notify(u.id, title, body, link);
}
function unreadCount(userId) {
  return get('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0', userId).c;
}

module.exports = { notify, notifyRole, notifyAll, unreadCount };
