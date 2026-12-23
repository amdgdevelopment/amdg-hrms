import { run } from './db';
import T from './time';
import type { Request } from 'express';

function audit(req: Request | null, action: string, entity: string | null, entityId: number | null | undefined, details?: string | object | null) {
  const uid = req && req.session ? req.session.userId || null : null;
  const ip = req && req.ip ? req.ip : null;
  // Actions taken by the main administrator are marked as such in the company's own audit log.
  if (req && req.platformAdmin && typeof details !== 'string') details = { ...(details || {}), mainAdmin: req.platformAdmin.email };
  run('INSERT INTO audit_logs(user_id,action,entity,entity_id,details,ip,created_at) VALUES(?,?,?,?,?,?,?)',
    uid, action, entity || null, entityId || null,
    typeof details === 'string' ? details : JSON.stringify(details || {}), ip, T.stamp());
}

export { audit };
