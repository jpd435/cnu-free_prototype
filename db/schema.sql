-- CNU Free V2 — Persistent PostgreSQL Schema (Supabase / Vercel Postgres compatible)
-- Idempotent DDL safe to execute on cold starts or directly in the SQL editor.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  email TEXT,
  password_hash TEXT,
  google_sub TEXT,
  first_name TEXT,
  last_name TEXT DEFAULT '',
  name TEXT,
  avatar_class TEXT DEFAULT 'av-ink',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
  ON users (google_sub)
  WHERE google_sub IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_email_lower
  ON users (LOWER(email));

CREATE TABLE IF NOT EXISTS schedule_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  short TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  day INTEGER NOT NULL,
  days JSONB NOT NULL DEFAULT '[]'::jsonb,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  kind TEXT DEFAULT 'class',
  source TEXT DEFAULT 'seed',
  repeat TEXT DEFAULT 'weekly',
  notes TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_schedule_entries_user_id
  ON schedule_entries (user_id);

CREATE TABLE IF NOT EXISTS share_links (
  token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  audience TEXT NOT NULL DEFAULT 'free_busy',
  mode TEXT NOT NULL DEFAULT 'free_busy',
  hours_start INTEGER NOT NULL DEFAULT 540,
  hours_end INTEGER NOT NULL DEFAULT 1020,
  expires_at BIGINT NOT NULL,
  expiry_days INTEGER NOT NULL DEFAULT 7,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_links_owner_id
  ON share_links (owner_id);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions (user_id);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);
