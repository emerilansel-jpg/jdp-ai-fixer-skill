-- 0002_developer_view.sql
-- Developer View (platform admin console):
--   * dev_chat_messages — platform-level developer chat transcript (no org_id;
--     only platform admins can read/write it). action_json holds the proposed
--     fixer job ({kind:'fix'|'feature', instruction, summary}) or NULL.
--   * Lookup indexes for the logs tabs (audit, ticket email log, chat audit).

CREATE TABLE IF NOT EXISTS dev_chat_messages (
  id TEXT PRIMARY KEY,
  admin_email TEXT,
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
  content TEXT,
  action_json TEXT,
  ticket_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  actor TEXT,
  aksi TEXT NOT NULL,
  detail TEXT,
  ip TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dev_chat_messages_created
  ON dev_chat_messages(created_at);

CREATE INDEX IF NOT EXISTS idx_audit_log_created
  ON audit_log(created_at);

CREATE INDEX IF NOT EXISTS idx_ticket_emails_created
  ON ticket_emails(created_at);

CREATE INDEX IF NOT EXISTS idx_chat_audit_created
  ON chat_audit(created_at);
