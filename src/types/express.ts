// What the app adds to the request and the session.
import type { Company, PlatformAdmin, Role, UserStatus } from './rows';

// The signed-in person (see auth.loadUser).
export interface SessionUser {
  id: number; role: Role; status: UserStatus; must_change: number; employee_id: number; emp_code: string; name: string;
  photo: string | null; email: string | null; mobile: string | null; department_id: number | null;
  department: string | null; designation: string | null;
}
export interface Flash { type: 'ok' | 'err'; msg: string }

// A posted form (express.urlencoded with extended:false). A repeated field arrives as an array; only the
// fields that may repeat (tick lists) are read as one, through [].concat().
export type Form = { [field: string]: string | undefined };

declare module 'express-session' {
  interface SessionData {
    companyId?: number; userId?: number | null; sk?: string; csrf?: string; flash?: Flash; returnTo?: string; platformId?: number;
    pending2fa?: { adminId: number; codeId: number; pw: string; at: number }; // password accepted, code awaited
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user: SessionUser | null;
      company: Company | null;
      platformAdmin: PlatformAdmin | null;
      support: boolean;
      uploadError?: string;
      target?: Company | null; // the company a main-administrator route works on
    }
  }
}
