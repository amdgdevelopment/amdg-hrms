// Database rows, one type per table (schema.sql and platform.sql). Dates are 'YYYY-MM-DD' and times 'HH:MM:SS' strings,
// yes/no columns are 0 or 1.

export type Role = 'admin' | 'director' | 'asst_director' | 'staff';
export type UserStatus = 'active' | 'inactive' | 'suspended';
export type Flag = 0 | 1;

export interface Count { c: number }
export interface Id { id: number }

// ---- platform database
export interface PlatformAdmin {
  id: number; name: string; email: string; password_hash: string; must_change: number; created_at: string | null;
}
// price_quarter and price_year come from plan_prices.
export interface Plan { id: number; name: string; max_staff: number; price_month: number; active: number; price_quarter: number | null; price_year: number | null }
export interface PlanDetails {
  id: number; plan_id: number; tagline: string | null; original_price: number | null; features: string | null;
  disabled_modules: string | null; sort_order: number;
}
export interface PlanRequest {
  id: number; company_id: number; plan_id: number; months: number; note: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'; requested_by: string | null; created_at: string | null;
  decided_by: string | null; decided_at: string | null;
}
export interface ImportBatch {
  id: number; filename: string | null; rows_count: number; total: number; created_by: string | null; created_at: string | null;
  undone_by: string | null; undone_at: string | null;
}
export interface Company {
  id: number; slug: string; name: string; status: 'active' | 'suspended'; plan_id: number;
  trial_ends: string | null; paid_until: string | null; contact_name: string | null; contact_email: string | null;
  contact_phone: string | null; reminded_for: string | null; created_at: string | null;
}
export interface Payment {
  id: number; company_id: number; plan_id: number; months: number; amount: number; note: string | null;
  paid_until: string; created_by: string | null; created_at: string | null;
}
export interface StoredSession { sid: string; sess: string; expires: number }
export interface EmailMessage {
  id: number; company_id: number | null; from_name: string | null; to_addr: string; subject: string; body: string;
  status: string; attempts: number; claimed_at: number; last_error: string | null; created_at: string | null; sent_at: string | null;
}

export interface AccountToken {
  id: number; purpose: 'reset' | 'verify'; scope: 'user' | 'platform'; company_id: number; account_id: number; email: string;
  pw_fingerprint: string; token_hash: string; expires_at: number; used_at: number; created_at: number;
}
export interface LoginCode {
  id: number; admin_id: number; expires_at: number; attempts: number; used_at: number; verified: number; created_at: number;
}
export interface CompanyVerification { id: number; company_id: number; email: string; verified_at: string | null; created_at: string | null }

// ---- company database (audit_logs and settings exist in both)
export interface Setting { key: string; value: string }
export interface Lookup { id: number; name: string } // departments, designations
export interface Employee {
  id: number; emp_code: string; name: string; photo: string | null; mobile: string | null; email: string | null;
  department_id: number | null; designation_id: number | null; doj: string | null; dob: string | null; gender: string | null;
  employment_type: string | null; reporting_officer_id: number | null; address: string | null; emergency_contact: string | null;
  track_attendance: number; created_at: string | null; updated_at: string | null;
}
export interface User {
  id: number; employee_id: number; password_hash: string; role: Role; status: UserStatus; must_change: number;
  last_login: string | null; created_at: string | null;
}
export interface RolePermission { role: Role; perm: string; allowed: number }
export interface EmployeeDocument {
  id: number; employee_id: number; title: string; file: string; original_name: string | null; uploaded_by: number | null; created_at: string | null;
}
export interface AttendanceSession {
  id: number; date: string; kind: 'in' | 'out' | 'both'; active: number; started_by: number | null; started_at: string | null;
  ended_at: string | null; office_lat: number | null; office_lng: number | null; office_acc: number | null; office_at: string | null;
}
export interface QrToken { token: string; session_id: number; issued_at: number; expires_at: number }
export interface Attendance {
  id: number; employee_id: number; date: string; check_in: string | null; check_out: string | null; status: string;
  late: number; early: number; total_minutes: number; source: string; remarks: string | null; in_ip: string | null;
  out_ip: string | null; created_at: string | null; updated_at: string | null;
}
export interface Punch {
  id: number; attendance_id: number; employee_id: number; date: string; in_time: string | null; out_time: string | null;
  in_ip: string | null; out_ip: string | null; in_dist: number | null; out_dist: number | null;
  in_lat: number | null; in_lng: number | null; out_lat: number | null; out_lng: number | null;
}
export interface Correction {
  id: number; employee_id: number; date: string; check_in: string | null; check_out: string | null; reason: string;
  status: string; reviewed_by: number | null; review_remarks: string | null; created_at: string | null; reviewed_at: string | null;
}
export interface LeaveType {
  id: number; name: string; code: string; annual_entitlement: number; half_day_allowed: number; carry_forward: number;
  max_carry: number; unlimited: number; active: number;
}
export interface LeaveBalance {
  id: number; employee_id: number; leave_type_id: number; year: number; entitled: number; carried: number; used: number; pending: number;
}
export type LeaveStatus = 'pending' | 'ad_approved' | 'clarification' | 'approved' | 'rejected' | 'cancelled';
export interface LeaveApplication {
  id: number; employee_id: number; leave_type_id: number; from_date: string; to_date: string; half_day: string | null; days: number;
  reason: string; attachment: string | null; attachment_name: string | null; status: LeaveStatus; stage: number;
  created_at: string; updated_at: string | null;
}
export interface CalendarEvent {
  id: number; title: string; type: string; start_date: string; end_date: string | null; start_time: string | null; end_time: string | null;
  description: string | null; department_id: number | null; created_by: number | null; created_at: string | null;
}
export interface Announcement {
  id: number; title: string; body: string; department_id: number | null; created_by: number | null; created_at: string | null;
}
export interface Notification {
  id: number; user_id: number; title: string; body: string | null; link: string | null; is_read: number; created_at: string | null;
}
export interface AuditLog {
  id: number; user_id: number | null; action: string; entity: string | null; entity_id: number | null; details: string | null;
  ip: string | null; created_at: string | null;
}
export interface SheetQueueEntry {
  id: number; attendance_id: number; done: number; attempts: number; last_error: string | null; created_at: string | null; synced_at: string | null;
}
export interface StoredFile { name: string; mime: string | null; size: number | null; data: Uint8Array; created_at: string | null }
