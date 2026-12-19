-- janfada-post-bot: KV -> D1 migration (2026-12-19, Carter approved)
-- kv_store keeps the exact KV key/value contract (JSON text values) so all
-- bot behavior (queue, watermark, backup, captcha retries) is unchanged;
-- D1 is the primary store, legacy KV is read-only lazy-migration fallback
-- after the KV daily-limit reset (2026-12-20T00:00:00Z).
CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  status TEXT GENERATED ALWAYS AS (json_extract(value, '$.status')) VIRTUAL,
  publish_state TEXT GENERATED ALWAYS AS (json_extract(value, '$.publishState')) VIRTUAL,
  scheduled_at INTEGER GENERATED ALWAYS AS (json_extract(value, '$.scheduledAt')) VIRTUAL,
  created_at INTEGER GENERATED ALWAYS AS (json_extract(value, '$.createdAt')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_store (expires_at)
  WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kv_due ON kv_store (publish_state, scheduled_at)
  WHERE publish_state = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_kv_status_created ON kv_store (status, created_at);
-- One row per legacy KV key/prefix already handled (migrated / absent /
-- deleted / list_done / merge_done / sweep_done) so KV is never re-scanned.
CREATE TABLE IF NOT EXISTS kv_migration (
  key TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  done_at INTEGER NOT NULL
);
