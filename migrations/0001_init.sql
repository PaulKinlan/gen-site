-- makemy.blog initial schema (replaces the Deno KV key space).
-- Apply locally:  npx wrangler d1 migrations apply makemy-blog --local
-- Apply remotely: npx wrangler d1 migrations apply makemy-blog --remote

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

-- Session ids are stored as the SHA-256 hex digest of the cookie token so a
-- database leak does not leak usable session cookies.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS sites (
  subdomain    TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prompt       TEXT NOT NULL DEFAULT '',
  version_uuid TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sites_user ON sites(user_id);

CREATE TABLE IF NOT EXISTS custom_domains (
  host                   TEXT PRIMARY KEY COLLATE NOCASE,
  subdomain              TEXT NOT NULL REFERENCES sites(subdomain) ON DELETE CASCADE,
  uuid                   TEXT NOT NULL,
  status                 TEXT NOT NULL,
  tls_certificate_issued INTEGER NOT NULL DEFAULT 0,
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_domains_subdomain ON custom_domains(subdomain);

-- URLs referenced with `@url` in a site prompt; re-crawled hourly by the cron trigger.
CREATE TABLE IF NOT EXISTS monitored_urls (
  subdomain  TEXT NOT NULL REFERENCES sites(subdomain) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subdomain, url)
);

CREATE TABLE IF NOT EXISTS extracted_markdown (
  subdomain  TEXT NOT NULL REFERENCES sites(subdomain) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  markdown   TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subdomain, url)
);

-- Image generation context captured from `<img data-gen-image="true" ...>` tags.
CREATE TABLE IF NOT EXISTS site_images (
  subdomain TEXT NOT NULL REFERENCES sites(subdomain) ON DELETE CASCADE,
  path      TEXT NOT NULL,
  prompt    TEXT NOT NULL,
  style     TEXT,
  width     INTEGER,
  height    INTEGER,
  alt       TEXT,
  PRIMARY KEY (subdomain, path)
);

-- Metadata for user-uploaded reference images; bytes live in R2 (SITE_BUCKET).
CREATE TABLE IF NOT EXISTS user_images (
  id         TEXT NOT NULL,
  subdomain  TEXT NOT NULL REFERENCES sites(subdomain) ON DELETE CASCADE,
  filename   TEXT NOT NULL,
  mime_type  TEXT NOT NULL,
  width      INTEGER,
  height     INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subdomain, id)
);

-- Prompt audit log (pruned after 30 days by the scheduled handler).
CREATE TABLE IF NOT EXISTS prompt_logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  subdomain   TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  system      TEXT NOT NULL,
  site_json   TEXT NOT NULL,
  images_json TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prompt_logs_subdomain_created ON prompt_logs(subdomain, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompt_logs_created ON prompt_logs(created_at);
