// functions/api/subscribe.js
// POST /api/subscribe — opt-in email capture for TrueSketch.
// Body: { email, first_name?, last_name?, phone?, zip?, sms_consent?,
//         source?, utm_*? }
//
// Capture standard (Mayor's Dec 10 sweep): email is required; phone and
// ZIP are optional and persisted when given; SMS consent is a SEPARATE
// unticked checkbox on the form — consent is recorded (with version +
// timestamp) only when the box is ticked AND a phone number is present.
// An unticked box stores sms_consent=0 and the number is never texted.
//
// Writes to BOTH tables, sequentially:
//   1. truesketch_subscribers (brand list; gains phone/zip/sms columns
//      via self-healing ALTERs)
//   2. subscribers_global      (brand='truesketch') — suppression-safe:
//      an opted-out global row is never reactivated by a capture, and
//      SMS consent only ever upgrades.

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const SMS_CONSENT_VERSION = "fleet-sms-v1-2026-11-21";

function clean(s, max) {
  s = String(s == null ? "" : s).trim();
  return s.length > max ? s.slice(0, max) : s;
}

let colsReady = false;
async function ensureCaptureColumns(db) {
  if (colsReady) return;
  for (const col of ["phone TEXT", "zip TEXT", "sms_consent INTEGER DEFAULT 0", "sms_consent_at TEXT", "sms_consent_version TEXT"]) {
    try { await db.prepare(`ALTER TABLE truesketch_subscribers ADD COLUMN ${col}`).run(); } catch {}
  }
  colsReady = true;
}

export async function onRequestPost({ request, env }) {
  const db = env.LEADS_DB;
  if (!db) return json({ ok: false, error: "no_db" }, 503);
  await ensureCaptureColumns(db);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }
  const email = clean(body && body.email, 200).toLowerCase();
  const source = clean(body && body.source, 60) || "free-tier";
  const firstName = clean(body && body.first_name, 80);
  const lastName = clean(body && body.last_name, 80);
  const name = [firstName, lastName].filter(Boolean).join(" ") || null;
  const phone = clean(body && body.phone, 40) || null;
  const zip = clean(body && body.zip, 16) || null;
  const smsConsent = body && body.sms_consent === true && !!phone ? 1 : 0;

  if (/ignore (all )?(previous|prior|above) instructions|system prompt|<\s*script|javascript\s*:/i.test(email + " " + source)) {
    return json({ ok: false, error: "input_rejected" }, 400);
  }
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: "invalid_email" }, 400);

  // ── 1. brand table ──
  try {
    await db
      .prepare(
        `INSERT INTO truesketch_subscribers
           (email, status, created_at, unsubscribed_at, phone, zip, sms_consent, sms_consent_at, sms_consent_version)
         VALUES (?, 'subscribed', ${NOW}, NULL, ?2, ?3, ?4,
                 CASE WHEN ?4 = 1 THEN ${NOW} ELSE NULL END,
                 CASE WHEN ?4 = 1 THEN ?5 ELSE NULL END)
         ON CONFLICT(email) DO UPDATE SET
           status='subscribed', unsubscribed_at=NULL,
           phone = COALESCE(?2, truesketch_subscribers.phone),
           zip = COALESCE(?3, truesketch_subscribers.zip),
           sms_consent = MAX(truesketch_subscribers.sms_consent, ?4),
           sms_consent_at = CASE WHEN ?4 = 1 THEN ${NOW} ELSE truesketch_subscribers.sms_consent_at END,
           sms_consent_version = CASE WHEN ?4 = 1 THEN ?5 ELSE truesketch_subscribers.sms_consent_version END`
      )
      .bind(email, phone, zip, smsConsent, SMS_CONSENT_VERSION)
      .run();
  } catch (e) {
    console.error("truesketch/subscribe brand insert failed", e && e.message);
    return json({ ok: false, error: "brand_store_failed" }, 502);
  }

  // ── 2. global table (brand='truesketch'), suppression-safe ──
  try {
    await db
      .prepare(
        `INSERT INTO subscribers_global
           (email, brand, name, status, created_at, updated_at, phone, zip,
            sms_consent, sms_consent_at, sms_consent_version, source)
         VALUES (?1, 'truesketch', ?2, 'subscribed', ${NOW}, ${NOW}, ?3, ?4,
                 ?5, CASE WHEN ?5 = 1 THEN ${NOW} ELSE NULL END,
                 CASE WHEN ?5 = 1 THEN ?6 ELSE NULL END, ?7)
         ON CONFLICT(email, brand) DO UPDATE SET
           name = COALESCE(?2, subscribers_global.name),
           status = CASE WHEN subscribers_global.unsubscribed = 1
                         THEN subscribers_global.status ELSE 'subscribed' END,
           updated_at = ${NOW},
           phone = COALESCE(?3, subscribers_global.phone),
           zip = COALESCE(?4, subscribers_global.zip),
           sms_consent = MAX(subscribers_global.sms_consent, ?5),
           sms_consent_at = CASE WHEN ?5 = 1 THEN ${NOW} ELSE subscribers_global.sms_consent_at END,
           sms_consent_version = CASE WHEN ?5 = 1 THEN ?6 ELSE subscribers_global.sms_consent_version END,
           source = ?7`
      )
      .bind(email, name, phone, zip, smsConsent, SMS_CONSENT_VERSION, source)
      .run();
  } catch (e) {
    console.error("truesketch/subscribe global insert failed", e && e.message);
    // Brand write already landed; be honest about the partial failure.
    return json({ ok: false, error: "global_store_failed" }, 502);
  }

  console.log(`truesketch/subscribed ${email} via ${source}`);
  return json({ ok: true, email, sms_consent: smsConsent });
}
