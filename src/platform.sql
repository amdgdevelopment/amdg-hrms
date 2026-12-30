-- The platform (control) database: shared by all companies. Each company's HR data lives separately (schema.sql).
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  sid     TEXT PRIMARY KEY,
  sess    TEXT NOT NULL,
  expires BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  max_staff   INTEGER NOT NULL DEFAULT 25,
  price_month REAL NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS companies (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  slug          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  plan_id       INTEGER NOT NULL REFERENCES plans(id),
  trial_ends    TEXT,
  paid_until    TEXT,
  contact_name  TEXT,
  contact_email TEXT,
  contact_phone TEXT,
  reminded_for  TEXT,
  created_at    TEXT
);

CREATE TABLE IF NOT EXISTS payments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER NOT NULL REFERENCES companies(id),
  plan_id    INTEGER NOT NULL REFERENCES plans(id),
  months     INTEGER NOT NULL,
  amount     REAL NOT NULL DEFAULT 0,
  note       TEXT,
  paid_until TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS platform_admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  must_change   INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT
);

CREATE TABLE IF NOT EXISTS email_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id INTEGER,
  from_name  TEXT,
  to_addr    TEXT NOT NULL,
  subject    TEXT NOT NULL,
  body       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'queued',
  attempts   INTEGER NOT NULL DEFAULT 0,
  claimed_at BIGINT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT,
  sent_at    TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  action     TEXT NOT NULL,
  entity     TEXT,
  entity_id  INTEGER,
  details    TEXT,
  ip         TEXT,
  created_at TEXT
);

-- One-time links sent by email (password reset, address verification). Only a hash of the link's secret is kept.
CREATE TABLE IF NOT EXISTS account_tokens (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  purpose        TEXT NOT NULL CHECK (purpose IN ('reset','verify')),
  scope          TEXT NOT NULL CHECK (scope IN ('user','platform')),
  company_id     INTEGER NOT NULL DEFAULT 0,
  account_id     INTEGER NOT NULL DEFAULT 0,
  email          TEXT NOT NULL,
  pw_fingerprint TEXT NOT NULL DEFAULT '',
  token_hash     TEXT NOT NULL UNIQUE,
  expires_at     BIGINT NOT NULL,
  used_at        BIGINT NOT NULL DEFAULT 0,
  created_at     BIGINT NOT NULL
);

-- Email verification of companies that signed up themselves. No row means verified.
CREATE TABLE IF NOT EXISTS company_verification (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id  INTEGER NOT NULL UNIQUE REFERENCES companies(id),
  email       TEXT NOT NULL,
  verified_at TEXT,
  created_at  TEXT
);

-- Main administrators who have been disabled. A row here blocks sign-in and password reset.
CREATE TABLE IF NOT EXISTS platform_admin_disabled (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id    INTEGER NOT NULL UNIQUE REFERENCES platform_admins(id),
  disabled_by INTEGER,
  disabled_at TEXT
);

-- Sign-in code requests of main administrators. The code is not stored in any form, only its expiry and tries.
CREATE TABLE IF NOT EXISTS platform_login_codes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id   INTEGER NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  used_at    BIGINT NOT NULL DEFAULT 0,
  verified   INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);

-- What a plan shows on its card and which modules it leaves out. No row means all modules on and no discount.
CREATE TABLE IF NOT EXISTS plan_details (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id          INTEGER NOT NULL UNIQUE REFERENCES plans(id),
  tagline          TEXT,
  original_price   REAL,
  features         TEXT,
  disabled_modules TEXT,
  sort_order       INTEGER NOT NULL DEFAULT 0
);

-- What a plan costs when bought for longer than a month. An empty price means it is not sold that way.
CREATE TABLE IF NOT EXISTS plan_prices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id       INTEGER NOT NULL UNIQUE REFERENCES plans(id),
  price_quarter REAL,
  price_year    REAL
);

-- A company administrator's request for a plan, approved or rejected by hand by a main administrator.
CREATE TABLE IF NOT EXISTS plan_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id   INTEGER NOT NULL REFERENCES companies(id),
  plan_id      INTEGER NOT NULL REFERENCES plans(id),
  months       INTEGER NOT NULL,
  note         TEXT,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  requested_by TEXT,
  created_at   TEXT,
  decided_by   TEXT,
  decided_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_request_pending ON plan_requests(company_id) WHERE status='pending';

-- Past payments imported from a file. A whole batch can be undone; only payments listed here can ever be deleted.
CREATE TABLE IF NOT EXISTS payment_import_batches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  filename   TEXT,
  rows_count INTEGER NOT NULL,
  total      REAL NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT,
  undone_by  TEXT,
  undone_at  TEXT
);

CREATE TABLE IF NOT EXISTS payment_import_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id   INTEGER NOT NULL REFERENCES payment_import_batches(id),
  payment_id INTEGER NOT NULL UNIQUE
);
