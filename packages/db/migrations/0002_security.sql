-- Phase 4 security hardening — ADDITIVE ONLY, backward compatible.
-- Apply after 0001_init.sql: psql "$DATABASE_URL" -f packages/db/migrations/0002_security.sql
-- Safe to re-run (IF NOT EXISTS everywhere). No destructive operations.

-- Session lifecycle: idle expiry + CSRF token hash bound to the session.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS csrf_token_hash text;
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);

-- PostgreSQL-backed fixed-window rate limiting (no Redis).
CREATE TABLE IF NOT EXISTS rate_limits (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (key, window_start)
);
CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits(window_start);

-- CLI-assisted password reset: hashed, single-use, expiring tokens.
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_reset_user_idx ON password_reset_tokens(user_id);

-- Audit enrichment (never stores passwords/tokens/keys; detail is allowlisted in app code).
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS ip text;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS user_agent_hash text;
