// functions/api/_gate.js
// TrueSketch sign-in gate — shared fleet pattern (SIGNIN-GATE-PATTERN.md):
// Google sign-in is the gate; the first FREE_USES (2) full sketch + reading
// sets are free; after that the $37 one-time tier applies. Sessions are
// 30-day sliding cookies; identity lands in subscribers_global with brand
// attribution; usage is metered in product_usage (one row per full use).
// The shared client ID is public (it ships in every OAuth URL), so it is
// defaulted here; the SECRET comes only from env and the gate fails closed
// (503 google_unavailable) until it is configured.

export const PRODUCT = "truesketch";
export const BRAND = "truesketch";
export const USE_ACTION = "full_reading";
export const COVERED_ACTION = "full_reading_covered";
export const SESSION_COOKIE = "ts_acct";
export const OAUTH_COOKIE = "__Host-ts_oauth";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, sliding
const SESSION_REFRESH_MS = 15 * 24 * 60 * 60 * 1000; // refresh when <15d remain

export function freeUses(env) {
  const n = parseInt(String((env && env.FREE_USES) || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

export const GOOGLE_CLIENT_ID_DEFAULT =
  "254702188444-gqo157cr97kcaf1l8oko12i7tvg50bpm.apps.googleusercontent.com";
export function googleClientId(env) {
  return (env && env.GOOGLE_CLIENT_ID) || GOOGLE_CLIENT_ID_DEFAULT;
}
export function googleConfigured(env) {
  return !!(env && env.GOOGLE_CLIENT_SECRET);
}

// --- tables (shared fleet shapes, hub D1) ------------------------------------
let tablesReady = false;
export async function ensureGateTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS product_usage (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         product TEXT NOT NULL,
         email TEXT NOT NULL,
         action TEXT NOT NULL,
         meta TEXT,
         created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       )`
    ),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_product_usage_pe ON product_usage(product, email)`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS product_sessions (
         id TEXT PRIMARY KEY,
         product TEXT NOT NULL,
         email TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         exp INTEGER NOT NULL
       )`
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS product_oauth_states (
         state_hash TEXT PRIMARY KEY,
         product TEXT NOT NULL,
         verifier TEXT NOT NULL,
         return_to TEXT,
         expires_at INTEGER NOT NULL
       )`
    ),
  ]);
  tablesReady = true;
}

// --- small crypto / cookie helpers --------------------------------------------
export async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomB64url(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  let s = "";
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function sessionCookieHeader(value, maxAgeSec) {
  return `${SESSION_COOKIE}=${value}; Max-Age=${maxAgeSec}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}
export function clearSessionCookieHeader() {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

// --- identity ------------------------------------------------------------------
// Suppression-safe upsert into subscribers_global: an opted-out row is never
// reactivated by a sign-in; attribution records the Google identity.
export async function upsertIdentity(db, email, name, googleSub) {
  const attr = JSON.stringify({ source: "google-signin", google_sub: googleSub || null });
  await db
    .prepare(
      `INSERT INTO subscribers_global (email, brand, name, status, attribution_json)
       VALUES (?1, ?2, ?3, 'subscribed', ?4)
       ON CONFLICT(email, brand) DO UPDATE SET
         name = COALESCE(excluded.name, subscribers_global.name),
         status = CASE WHEN subscribers_global.unsubscribed = 1
                       THEN subscribers_global.status ELSE 'subscribed' END,
         attribution_json = excluded.attribution_json,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
    )
    .bind(email, BRAND, name || null, attr)
    .run();
  // Brand-local capture too — written directly (NOT via captureSubscriber,
  // whose global upsert would reactivate an opted-out row and defeat the
  // suppression-safe write above).
  await db
    .prepare(
      `INSERT INTO truesketch_subscribers (email, status) VALUES (?1, 'subscribed')
       ON CONFLICT(email) DO UPDATE SET
         status = CASE WHEN truesketch_subscribers.status = 'unsubscribed'
                       THEN truesketch_subscribers.status ELSE 'subscribed' END,
         unsubscribed_at = CASE WHEN truesketch_subscribers.status = 'unsubscribed'
                       THEN truesketch_subscribers.unsubscribed_at ELSE NULL END`
    )
    .bind(email)
    .run()
    .catch(() => {});
}

// --- sessions -------------------------------------------------------------------
export async function createAccountSession(db, email) {
  await ensureGateTables(db);
  const raw = randomB64url(32);
  const id = await sha256hex(raw);
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO product_sessions (id, product, email, created_at, exp) VALUES (?1, ?2, ?3, ?4, ?5)`
    )
    .bind(id, PRODUCT, email, now, now + SESSION_TTL_MS)
    .run();
  await db
    .prepare(`DELETE FROM product_sessions WHERE product = ?1 AND exp < ?2`)
    .bind(PRODUCT, now)
    .run()
    .catch(() => {});
  return { raw, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

// Returns { email, refreshCookie } or null. refreshCookie is set when the
// session was slid forward and the client cookie should be re-issued.
export async function readAccountSession(db, request) {
  await ensureGateTables(db);
  const raw = parseCookies(request)[SESSION_COOKIE];
  if (!raw) return null;
  const id = await sha256hex(raw);
  const row = await db
    .prepare(`SELECT email, exp FROM product_sessions WHERE id = ?1 AND product = ?2`)
    .bind(id, PRODUCT)
    .first();
  if (!row) return null;
  const now = Date.now();
  if (!row.exp || row.exp <= now) return null;
  let refreshCookie = null;
  if (row.exp - now < SESSION_REFRESH_MS) {
    const exp = now + SESSION_TTL_MS;
    await db
      .prepare(`UPDATE product_sessions SET exp = ?1 WHERE id = ?2`)
      .bind(exp, id)
      .run()
      .catch(() => {});
    refreshCookie = sessionCookieHeader(raw, Math.floor(SESSION_TTL_MS / 1000));
  }
  return { email: String(row.email).toLowerCase(), refreshCookie };
}

export async function destroyAccountSession(db, request) {
  await ensureGateTables(db);
  const raw = parseCookies(request)[SESSION_COOKIE];
  if (!raw) return;
  const id = await sha256hex(raw);
  await db
    .prepare(`DELETE FROM product_sessions WHERE id = ?1 AND product = ?2`)
    .bind(id, PRODUCT)
    .run()
    .catch(() => {});
}

// --- usage + entitlement ----------------------------------------------------------
export async function countUses(db, email) {
  await ensureGateTables(db);
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM product_usage WHERE product = ?1 AND email = ?2 AND action = ?3`
    )
    .bind(PRODUCT, email, USE_ACTION)
    .first();
  return row ? Number(row.n) || 0 : 0;
}

export async function recordUse(db, email, action, meta) {
  await ensureGateTables(db);
  await db
    .prepare(
      `INSERT INTO product_usage (product, email, action, meta) VALUES (?1, ?2, ?3, ?4)`
    )
    .bind(PRODUCT, email, action, meta ? JSON.stringify(meta) : null)
    .run();
}

// Covered = the account already paid: a real (billing) order exists.
// Synthetic free claims carry negative payment_ids and never count.
export async function isCovered(db, email) {
  const row = await db
    .prepare(
      `SELECT id FROM truesketch_orders WHERE lower(email) = ?1 AND payment_id > 0 LIMIT 1`
    )
    .bind(email)
    .first()
    .catch(() => null);
  return !!row;
}

export async function entitlement(db, env, email) {
  const [covered, uses] = await Promise.all([isCovered(db, email), countUses(db, email)]);
  const free = freeUses(env);
  return { covered, uses, free_uses: free, left: covered ? null : Math.max(0, free - uses) };
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
}
