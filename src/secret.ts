// Key for signing sessions, location claims and ID cards: SESSION_SECRET, or a random one kept in the platform database.
import crypto from 'crypto';
import * as tenant from './tenant';
import type { Setting } from './types/rows';
import { get, run } from './db';

let cached: string | null = null;
function secret(): string {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (cached) return cached;
  return tenant.platform(() => {
    run('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', 'secret', crypto.randomBytes(32).toString('hex'));
    cached = get<Setting>("SELECT value FROM settings WHERE key='secret'")!.value;
    return cached;
  });
}

export default secret;
