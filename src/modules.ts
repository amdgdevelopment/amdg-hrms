// The parts of the portal a plan can switch off. Sign-in, staff records, calendar and holidays, settings, the audit
// log, the subscription page and security emails are never switched off.
export const MODULES = [
  { key: 'attendance', label: 'QR attendance' },
  { key: 'leave', label: 'Leave management' },
  { key: 'announcements', label: 'Announcements' },
  { key: 'reports', label: 'Reports, export and import' },
  { key: 'idcards', label: 'Digital ID cards' },
  { key: 'sheets', label: 'Google Sheet sync' },
  { key: 'email', label: 'Email notifications' },
] as const;
export type ModuleKey = (typeof MODULES)[number]['key'];
export type Modules = Record<ModuleKey, boolean>;

// Which modules an address needs. The first matching line counts.
const RULES: [RegExp, ModuleKey[]][] = [
  [/^\/(a|scan|corrections|location|locations)(\/|$)/, ['attendance']],
  [/^\/attendance\/(export|import)(\/|$)/, ['attendance', 'reports']],
  [/^\/attendance\/sheet(\/|$)/, ['attendance', 'sheets']],
  [/^\/attendance(\/|$)/, ['attendance']],
  [/^\/reports\/(register|daily|exceptions|yearly)(\/|$)/, ['reports', 'attendance']],
  [/^\/reports\/(leavebalance|leaveregister)(\/|$)/, ['reports', 'leave']],
  [/^\/reports(\/|$)/, ['reports']],
  [/^\/leave(\/|$)/, ['leave']],
  [/^\/announcements(\/|$)/, ['announcements']],
  [/^\/idcard(-pdf)?(\/|$)/, ['idcards']],
  [/^\/settings\/sheet(\/|$)/, ['sheets']],
  [/^\/settings\/leave-types(\/|$)/, ['leave']],
];

// Express matches addresses whatever the letter case, and decodes parameters such as a report's name.
function needs(path: string): ModuleKey[] {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* not decodable: match it as it is */ }
  p = p.toLowerCase();
  return RULES.find(([re]) => re.test(p))?.[1] || [];
}

const label = (key: ModuleKey) => MODULES.find((m) => m.key === key)!.label;
const everything = () => Object.fromEntries(MODULES.map((m) => [m.key, true])) as Modules;

export { needs, label, everything };
