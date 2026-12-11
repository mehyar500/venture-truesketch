// functions/api/_lib/free.js
// FREE_MODE shared module for the TrueSketch free flip (free sweep row 14,
// the Mayor's 2026-12-01 order: every product fully free).
//
// FREE_MODE is a reversible flag: the paid Stripe checkout path (app.js
// startCheckout, the mehyar-web webhook, /api/generate's paid contract) is
// kept intact behind it — nothing Stripe-side is deleted. While FREE_MODE
// is on, the full portrait + 2-page reading is claimed free through
// POST /api/free (email + consent capture gate) instead of checkout.
//
// Caps (plan, Wave 2): teaser generations 3/day/IP anonymous; full
// generations 8/day verified (verified = email captured on the claim).
// Per-email 8/day + a 300/day global breaker ride along as abuse control.

export const FREE_MODE = true;

export const CAPS = {
  teaserPerIpDay: 3, // anonymous, /api/free-generate
  fullPerIpDay: 8, // verified (email-captured), /api/free
  fullPerEmailDay: 8,
  fullGlobalDay: 300,
};

const INJECTION_PATTERNS = [
  /ignore (all )?(previous|prior|above) instructions/i,
  /disregard (all )?(previous|prior|above)/i,
  /system prompt/i,
  /you are now (a|an|in)/i,
  /developer mode/i,
  /jailbreak/i,
  /reveal (your|the) (prompt|instructions)/i,
  /<\s*(script|iframe|img|svg|object|embed)/i,
  /javascript\s*:/i,
  /\bunion\s+select\b/i,
  /\bdrop\s+table\b/i,
  /;\s*(drop|delete|update|insert)\b/i,
  /\{\{.*\}\}/,
  /\$\{.*\}/,
];

// User content is data only. Anything that smells like an instruction
// override, markup, or SQL is rejected before it reaches a model or a DB
// write path that matters. 1000 chars matches the intake field cap.
export function looksLikeInjection(value) {
  const s = String(value == null ? "" : value);
  if (s.length > 1000) return true;
  return INJECTION_PATTERNS.some((re) => re.test(s));
}

export function screenFields(values) {
  return values.some((v) => looksLikeInjection(v));
}

const DAY_SQL = "strftime('%Y-%m-%d','now')";

// Self-healing table creation (same pattern as BabyPeek's ensure columns):
// the flip ships its own storage so no separate migration step can be missed.
export async function ensureFreeTables(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS truesketch_free_claims (
         id         INTEGER PRIMARY KEY AUTOINCREMENT,
         intake_id  TEXT NOT NULL UNIQUE,
         email      TEXT NOT NULL,
         ip         TEXT,
         day        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d','now')),
         created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       )`
    )
    .run();
  // gen_result: ops diagnostic column (added after first deploy; the
  // ALTER fails harmlessly once the column exists).
  try {
    await db.prepare("ALTER TABLE truesketch_free_claims ADD COLUMN gen_result TEXT").run();
  } catch {}
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS truesketch_teaser_daily (
         ip    TEXT NOT NULL,
         day   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d','now')),
         count INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (ip, day)
       )`
    )
    .run();
}

export async function countClaimsToday(db, column, value) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM truesketch_free_claims WHERE ${column}=? AND day=${DAY_SQL}`
    )
    .bind(value)
    .first();
  return Number((row && row.n) || 0);
}

export async function countGlobalClaimsToday(db) {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM truesketch_free_claims WHERE day=${DAY_SQL}`)
    .first();
  return Number((row && row.n) || 0);
}

// Capture: brand list + central list, same write shape as /api/subscribe
// (source tagging lives on the claims row; subscribers_global is keyed by
// brand='truesketch').
export async function captureSubscriber(db, email) {
  const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  await db
    .prepare(
      `INSERT INTO truesketch_subscribers (email, status, created_at, unsubscribed_at)
       VALUES (?, 'subscribed', ${NOW}, NULL)
       ON CONFLICT(email) DO UPDATE SET status='subscribed', unsubscribed_at=NULL`
    )
    .bind(email)
    .run();
  await db
    .prepare(
      `INSERT INTO subscribers_global (email, brand, status, created_at, updated_at)
       VALUES (?, 'truesketch', 'subscribed', ${NOW}, ${NOW})
       ON CONFLICT(email, brand) DO UPDATE SET status='subscribed', updated_at=${NOW}`
    )
    .bind(email)
    .run();
}
