// Main administrators. A disabled one has a row in platform_admin_disabled: they cannot sign in or reset a password.
import { get } from './db';
import * as tenant from './tenant';
import type { PlatformAdmin } from './types/rows';

const isDisabled = (id: number) => tenant.platform(() => !!get('SELECT 1 FROM platform_admin_disabled WHERE admin_id=?', id));

// The account if it exists and may be used, else null.
const activeById = (id: number) => tenant.platform(() => {
  const a = get<PlatformAdmin>('SELECT * FROM platform_admins WHERE id=?', id);
  return a && !isDisabled(a.id) ? a : null;
});

export { isDisabled, activeById };
