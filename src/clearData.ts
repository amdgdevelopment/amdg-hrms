// "Clear test data" (Administration). Always keeps: administrator accounts, settings, departments,
// designations and leave types. Everything else is removable by category.
import { get, all, run, tx } from './db';
import { deleteEmployee } from './staffDelete';
import { dropSessions } from './auth';
import type { Count, Id } from './types/rows';

const SCOPES = ['attendance', 'leave', 'notifications', 'announcements', 'calendar', 'holidays', 'audit', 'staff'];

function counts() {
  const n = (sql: string) => get<Count>(sql)!.c;
  return {
    attendance: n('SELECT COUNT(*) c FROM attendance'),
    leave: n('SELECT COUNT(*) c FROM leave_applications'),
    notifications: n('SELECT COUNT(*) c FROM notifications'),
    announcements: n('SELECT COUNT(*) c FROM announcements'),
    calendar: n("SELECT COUNT(*) c FROM calendar_events WHERE type<>'holiday'"),
    holidays: n("SELECT COUNT(*) c FROM calendar_events WHERE type='holiday'"),
    audit: n('SELECT COUNT(*) c FROM audit_logs'),
    staff: n("SELECT COUNT(*) c FROM users WHERE role<>'admin'"),
  };
}

// Returns how many records of each chosen category were removed.
function clear(scopes: string[]) {
  const want = new Set(scopes.filter((s) => SCOPES.includes(s)));
  const done: Record<string, number> = {};
  const before = counts();
  const signOut: number[] = [];
  tx(() => {
    if (want.has('staff')) { // every non-administrator, with all their linked data
      const ids = all<Id>("SELECT employee_id AS id FROM users WHERE role<>'admin'").map((r) => r.id);
      for (const id of ids) { const gone = deleteEmployee(id); if (gone?.userId) signOut.push(gone.userId); }
      done.staff = ids.length;
    }
    if (want.has('attendance')) {
      run('DELETE FROM sheet_sync_queue'); // retired Google Sheet queue: clears rows left from before
      run('DELETE FROM attendance_punches');
      run('DELETE FROM attendance');
      run('DELETE FROM attendance_corrections');
      run('DELETE FROM attendance_qr_tokens');
      run('DELETE FROM attendance_sessions');
      done.attendance = before.attendance;
    }
    if (want.has('leave')) {
      run('DELETE FROM stored_files WHERE name IN (SELECT attachment FROM leave_applications WHERE attachment IS NOT NULL)');
      run('DELETE FROM leave_approvals');
      run('DELETE FROM leave_applications');
      run('DELETE FROM leave_balances'); // recreated automatically from the leave types when next needed
      done.leave = before.leave;
    }
    if (want.has('notifications')) { run('DELETE FROM notifications'); done.notifications = before.notifications; }
    if (want.has('announcements')) { run('DELETE FROM announcements'); done.announcements = before.announcements; }
    if (want.has('calendar')) { run("DELETE FROM calendar_events WHERE type<>'holiday'"); done.calendar = before.calendar; }
    if (want.has('holidays')) { run("DELETE FROM calendar_events WHERE type='holiday'"); done.holidays = before.holidays; }
    if (want.has('audit')) { run('DELETE FROM audit_logs'); done.audit = before.audit; }
  });
  for (const userId of signOut) dropSessions(userId); // after the commit: sessions are in the platform database
  return done;
}

export { SCOPES, counts, clear };
