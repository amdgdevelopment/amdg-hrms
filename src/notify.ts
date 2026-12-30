import { run, all, get, setting } from './db';
import T from './time';
import type { Count, Id, Role } from './types/rows';
import * as mailer from './mailer';
import * as tenant from './tenant';
import * as saas from './saas';

// Every notice shows in the portal. Only those asked for with "email" (new announcements, approved leave) are also emailed.
function notify(userId: number | null | undefined, title: string, body?: string | null, link?: string | null, email = false) {
  if (!userId) return;
  run('INSERT INTO notifications(user_id,title,body,link,created_at) VALUES(?,?,?,?,?)', userId, title, body || '', link || null, T.stamp());
  if (!email || !mailer.configured() || setting('email_notifications') !== '1' || !saas.hasModule(tenant.current(), 'email')) return;
  const u = get<{ email: string | null; name: string }>("SELECT e.email,e.name FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.id=? AND u.status='active'", userId);
  if (!u || !u.email) return;
  mailer.send({ to: u.email, subject: title, text: `Hello ${u.name},\n\n${title}\n${body ? body + '\n' : ''}\n${mailer.signInLine(tenant.current())}\n` });
}
function notifyRole(role: Role, title: string, body?: string | null, link?: string | null) {
  for (const u of all<Id>("SELECT id FROM users WHERE role=? AND status='active'", role)) notify(u.id, title, body, link);
}
function notifyAll(title: string, body?: string | null, link?: string | null, departmentId?: number | null, email = false) {
  const rows = departmentId
    ? all<Id>("SELECT u.id FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.status='active' AND e.department_id=?", departmentId)
    : all<Id>("SELECT id FROM users WHERE status='active'");
  for (const u of rows) notify(u.id, title, body, link, email);
}
function unreadCount(userId: number) {
  return get<Count>('SELECT COUNT(*) c FROM notifications WHERE user_id=? AND is_read=0', userId)!.c;
}

export { notify, notifyRole, notifyAll, unreadCount };
