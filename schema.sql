-- schema.sql — TrueSketch D1 schema + billing catalog seed.
-- Apply to the mehyar_leads_prod D1 (the DB whose LEADS_DB binding the
-- mehyar-web webhook uses — same DB as designful_orders/billing_products).
-- Safe to re-run (IF NOT EXISTS / upserts).

-- ── orders: one row per paid TrueSketch purchase ───────────────────────────
CREATE TABLE IF NOT EXISTS truesketch_orders (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id       INTEGER NOT NULL,   -- billing_payments.id (UNIQUE: idempotent fulfill)
  access_token     TEXT NOT NULL,      -- buyer capability token (the billing token, stored by /api/generate)
  email            TEXT NOT NULL,
  product_id       TEXT NOT NULL DEFAULT 'truesketch-reading',
  name             TEXT,
  birthdate        TEXT,
  personality_goals TEXT,
  intake_id        TEXT,               -- truesketch_intakes.intake_id (nullable: checkout without intake)
  sketch_r2_key    TEXT,               -- R2 key of the sketch JPEG
  reading          TEXT,               -- rendered reading HTML
  status           TEXT NOT NULL DEFAULT 'generating', -- generating|ready|failed
  created_at       TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  fulfilled_at     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ts_orders_payment ON truesketch_orders(payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ts_orders_token ON truesketch_orders(access_token);

-- ── intakes: buyer details captured before checkout ────────────────────────
CREATE TABLE IF NOT EXISTS truesketch_intakes (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  intake_id         TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  email             TEXT NOT NULL,
  birthdate         TEXT,
  personality_goals TEXT,
  selfie_r2_key     TEXT,              -- optional selfie (style reference only)
  created_at        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ts_intakes_id ON truesketch_intakes(intake_id);

-- ── free tier: one real use per IP (claimed before generation) ──────────────
CREATE TABLE IF NOT EXISTS truesketch_free_uses (
  ip         TEXT PRIMARY KEY,  -- request.headers cf-connecting-ip
  used_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  count      INTEGER NOT NULL DEFAULT 1
);

-- ── brand subscriber list (free-tier opt-in; mirrored to subscribers_global) ─
CREATE TABLE IF NOT EXISTS truesketch_subscribers (
  email           TEXT PRIMARY KEY,
  status          TEXT NOT NULL DEFAULT 'subscribed', -- subscribed|unsubscribed
  created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  unsubscribed_at TEXT
);

-- ── billing catalog: the one SKU, fulfillment='truesketch' ─────────────────
INSERT INTO billing_products
  (id, name, brand, price_cents, currency, fulfillment, description,
   success_url_template, cancel_url, allowed_return_hosts, active, digital_file)
VALUES
  ('truesketch-reading', 'TrueSketch Reading', 'truesketch', 3700, 'usd', 'truesketch',
   'A personalized AI portrait sketch plus a 2-page reading about you.',
   'https://truesketch.mehyar.us/success.html?token={access_token}',
   'https://truesketch.mehyar.us/#pricing', 'truesketch.mehyar.us', 1, NULL)
ON CONFLICT(id) DO UPDATE SET
  name=excluded.name, price_cents=excluded.price_cents, fulfillment=excluded.fulfillment,
  description=excluded.description, success_url_template=excluded.success_url_template,
  cancel_url=excluded.cancel_url, allowed_return_hosts=excluded.allowed_return_hosts,
  active=excluded.active;

-- ── free sweep (2026-12-02, row 14): FREE_MODE claim + teaser tables ──
-- Created self-healing at runtime by functions/api/_lib/free.js
-- (ensureFreeTables); recorded here as the schema of record.
CREATE TABLE IF NOT EXISTS truesketch_free_claims (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  intake_id  TEXT NOT NULL UNIQUE,
  email      TEXT NOT NULL,
  ip         TEXT,
  day        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d','now')),
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS truesketch_teaser_daily (
  ip    TEXT NOT NULL,
  day   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d','now')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, day)
);

-- ── freemium retrofit (2026-12-10, row 14): fleet sign-in gate ──
-- Created self-healing at runtime by functions/api/_gate.js
-- (ensureGateTables); shared fleet shapes in the same hub D1.
CREATE TABLE IF NOT EXISTS product_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product TEXT NOT NULL,
  email TEXT NOT NULL,
  action TEXT NOT NULL,
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_product_usage_pe ON product_usage(product, email);
CREATE TABLE IF NOT EXISTS product_sessions (
  id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  exp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS product_oauth_states (
  state_hash TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  verifier TEXT NOT NULL,
  return_to TEXT,
  expires_at INTEGER NOT NULL
);

-- ── capture standard (2026-12-10): phone/ZIP/SMS-consent columns ──
-- Added self-healing at runtime by functions/api/subscribe.js
-- (ensureCaptureColumns); recorded here as the schema of record.
ALTER TABLE truesketch_subscribers ADD COLUMN phone TEXT;
ALTER TABLE truesketch_subscribers ADD COLUMN zip TEXT;
ALTER TABLE truesketch_subscribers ADD COLUMN sms_consent INTEGER DEFAULT 0;
ALTER TABLE truesketch_subscribers ADD COLUMN sms_consent_at TEXT;
ALTER TABLE truesketch_subscribers ADD COLUMN sms_consent_version TEXT;
