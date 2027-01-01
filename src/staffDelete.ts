// Permanently removes one person and everything linked to them. Used by "Delete this staff record" and "Clear test data".
// The caller signs the person out (the returned userId) after the outermost commit: sessions are in the platform database.
import { get, all, run, tx } from './db';
import type { Count } from './types/rows';

function deleteEmployee(id: number) {
  const emp = get<{ id: number; photo: string | null; user_id: number | null }>('SELECT e.id, e.photo, u.id AS user_id FROM employees e LEFT JOIN users u ON u.employee_id=e.id WHERE e.id=?', id);
  if (!emp) return null;
  const n = (sql: string) => get<Count>(sql, id)!.c;
  const counts = {
    attendance: n('SELECT COUNT(*) c FROM attendance WHERE employee_id=?'),
    leave: n('SELECT COUNT(*) c FROM leave_applications WHERE employee_id=?'),
    documents: n('SELECT COUNT(*) c FROM employee_documents WHERE employee_id=?'),
  };
  const files = [emp.photo,
    ...all<{ f: string }>('SELECT file f FROM employee_documents WHERE employee_id=?', id).map((r) => r.f),
    ...all<{ f: string }>('SELECT attachment f FROM leave_applications WHERE employee_id=? AND attachment IS NOT NULL', id).map((r) => r.f)].filter(Boolean);
  tx(() => {
    run('DELETE FROM leave_approvals WHERE application_id IN (SELECT id FROM leave_applications WHERE employee_id=?)', id);
    run('DELETE FROM leave_applications WHERE employee_id=?', id);
    run('DELETE FROM leave_balances WHERE employee_id=?', id);
    run('DELETE FROM sheet_sync_queue WHERE attendance_id IN (SELECT id FROM attendance WHERE employee_id=?)', id); // retired Google Sheet queue: clears rows left from before
    run('DELETE FROM attendance_punches WHERE employee_id=?', id);
    run('DELETE FROM attendance WHERE employee_id=?', id);
    run('DELETE FROM attendance_corrections WHERE employee_id=?', id);
    run('DELETE FROM employee_documents WHERE employee_id=?', id);
    run('DELETE FROM employee_schedules WHERE employee_id=?', id);
    for (const f of files) run('DELETE FROM stored_files WHERE name=?', f);
    if (emp.user_id) {
      run('DELETE FROM notifications WHERE user_id=?', emp.user_id);
    }
    run('UPDATE employees SET reporting_officer_id=NULL WHERE reporting_officer_id=?', id);
    run('DELETE FROM users WHERE employee_id=?', id);
    run('DELETE FROM employees WHERE id=?', id);
  });
  return { counts, userId: emp.user_id };
}

export { deleteEmployee };
