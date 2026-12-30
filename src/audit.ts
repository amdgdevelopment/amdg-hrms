import { run } from './db';
import T from './time';
import type { Request } from 'express';

export interface AuditEntry { action: string; entity: string | null; entityId?: number | null; details?: string | object | null }

// Many records in one statement (imports).
function auditMany(req: Request | null, entries: AuditEntry[]) {
  const uid = req && req.session ? req.session.userId || null : null;
  const ip = req && req.ip ? req.ip : null;
  // Actions taken by the main administrator are marked as such in the company's own audit log.
  const text = (details: AuditEntry['details']) => {
    if (typeof details === 'string') return details;
    return JSON.stringify(req && req.platformAdmin ? { ...(details || {}), mainAdmin: req.platformAdmin.email } : details || {});
  };
  const now = T.stamp();
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    run(`INSERT INTO audit_logs(user_id,action,entity,entity_id,details,ip,created_at) VALUES ${part.map(() => '(?,?,?,?,?,?,?)').join(',')}`,
      ...part.flatMap((e) => [uid, e.action, e.entity || null, e.entityId || null, text(e.details), ip, now]));
  }
}
const audit = (req: Request | null, action: string, entity: string | null, entityId: number | null | undefined, details?: string | object | null) =>
  auditMany(req, [{ action, entity, entityId, details }]);

export { audit, auditMany };
