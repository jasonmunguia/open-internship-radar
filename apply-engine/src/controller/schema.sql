PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  employer TEXT NOT NULL,
  employer_key TEXT NOT NULL,
  requisition TEXT NOT NULL,
  requisition_key TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  title TEXT,
  description_hash TEXT,
  status TEXT NOT NULL DEFAULT 'selected',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (employer_key, requisition_key)
);

CREATE TABLE IF NOT EXISTS application_requests (
  id TEXT PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  source TEXT NOT NULL,
  email_track TEXT NOT NULL CHECK (email_track IN ('edu', 'personal')),
  requested_at TEXT NOT NULL,
  user_selected INTEGER NOT NULL CHECK (user_selected IN (0, 1)),
  request_url TEXT NOT NULL,
  description_hash TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES application_requests(id),
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  employer_key TEXT NOT NULL,
  requisition_key TEXT NOT NULL,
  email_track TEXT NOT NULL CHECK (email_track IN ('edu', 'personal')),
  state TEXT NOT NULL CHECK (state IN (
    'queued', 'preflighted', 'account_ready', 'resume_ready', 'filling',
    'verifying', 'ready_for_user_submit', 'user_submitting', 'submitted',
    'receipt_confirmed', 'exception', 'reconciliation_required'
  )),
  lease_id TEXT NOT NULL,
  retry_budget INTEGER NOT NULL,
  model_budget INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_contexts (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  description_text TEXT NOT NULL,
  description_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS application_targets (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  adapter TEXT NOT NULL CHECK (adapter IN (
    'workday', 'greenhouse', 'lever', 'ashby', 'smartrecruiters'
  )),
  application_url TEXT NOT NULL,
  requisition TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_application_identity
ON runs (employer_key, requisition_key, email_track)
WHERE state NOT IN ('exception', 'submitted', 'receipt_confirmed');

CREATE TABLE IF NOT EXISTS run_transitions (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  previous_state TEXT,
  next_state TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_attempts (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  ats_stage TEXT NOT NULL,
  page_fingerprint TEXT NOT NULL,
  adapter TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  readback_summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS answers (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  semantic_key TEXT NOT NULL,
  evidence_reference TEXT NOT NULL,
  answer_scope TEXT NOT NULL,
  redacted_value_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  output_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  page_count INTEGER NOT NULL,
  upload_receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  employer_domain TEXT NOT NULL,
  email_track TEXT NOT NULL CHECK (email_track IN ('edu', 'personal')),
  keychain_reference TEXT NOT NULL,
  verification_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (employer_domain, email_track)
);

CREATE TABLE IF NOT EXISTS submit_attempts (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  pre_submit_evidence_json TEXT NOT NULL,
  clicked_at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reconciliation_state TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  confirmation_number TEXT,
  confirmation_url TEXT,
  email_receipt_identifier TEXT,
  screenshots_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS exceptions (
  id INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  cause TEXT NOT NULL,
  last_proven_state TEXT NOT NULL,
  safe_resume_point TEXT,
  required_resolution TEXT NOT NULL,
  supporting_evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learned_mappings (
  id INTEGER PRIMARY KEY,
  field_fingerprint TEXT NOT NULL,
  semantic_key TEXT NOT NULL,
  evidence_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (field_fingerprint, semantic_key)
);
