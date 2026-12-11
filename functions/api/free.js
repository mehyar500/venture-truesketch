// functions/api/free.js
// POST /api/free — the freemium claim for one FULL TrueSketch (portrait
// sketch + 2-page reading). Free sweep retrofit row 14 (2026-12-10): the
// Dec 2 email+consent claim gate is replaced by the fleet sign-in gate.
//
// Fleet model (SIGNIN-GATE-PATTERN.md):
//   - Google sign-in is the gate: a live account session (ts_acct) is
//     required; the session email is the claim identity — the intake must
//     belong to that email. Anonymous claims get 401 signin_required.
//   - The account's first FREE_USES (2) full readings are free; a real
//     paid order covers further readings uncounted; once the free
//     allowance is spent the claim returns the quiet paywall (402)
//     naming the existing $37 one-time tier (truesketch-reading).
//   - Usage is metered in product_usage (action 'full_reading', or
//     'full_reading_covered' for covered claims) — recorded only when
//     the generate core accepts the claim.
//   - Abuse backstops ride AFTER entitlement as a silent layer:
//     8/day per email, 8/day per IP, 300/day global (429 limit_per_day).
//   - Injection screen runs first, exactly as the Dec 2 flip shipped.
//
// Generation still runs the proven paid core (generate.js's handler) in
// waitUntil with a synthetic NEGATIVE payment_id (-claimId) and a fresh
// access token, so the orders table keeps a clean line between free
// claims and real billing ids. The buyer experience is unchanged:
// token-gated success/gallery page, status polled from /api/order-status.
//
// FREE_MODE=false restores the pre-flip world exactly: this route 404s
// and the paid checkout (app.js startCheckout) is the only way in. No
// Stripe product/price/webhook is touched by the flag either way.

import { onRequestPost as generatePost } from "./generate.js";
import {
  FREE_MODE,
  CAPS,
  screenFields,
  ensureFreeTables,
  countClaimsToday,
  countGlobalClaimsToday,
} from "./_lib/free.js";
import {
  readAccountSession,
  entitlement,
  recordUse,
  USE_ACTION,
  COVERED_ACTION,
} from "./_gate.js";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
}

function clean(s, max) {
  s = String(s == null ? "" : s).trim();
  return s.length > max ? s.slice(0, max) : s;
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const waitUntil =
    typeof context.waitUntil === "function"
      ? context.waitUntil.bind(context)
      : null;
  try {
    if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 404);
    const db = env.LEADS_DB;
    if (!db) return json({ ok: false, error: "no_db" }, 503);
    await ensureFreeTables(db);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "bad_json" }, 400);
    }
    const intake_id = clean(body && body.intake_id, 100);
    const bodyEmail = clean(body && body.email, 200).toLowerCase();

    // Injection screen first — before session/quota/DB logic (same order
    // as the other sweep flips: a probe gets input_rejected, always).
    if (screenFields([bodyEmail, intake_id])) {
      return json({ ok: false, error: "input_rejected" }, 400);
    }
    if (!intake_id) return json({ ok: false, error: "missing_intake" }, 400);

    // ── the gate: a live account session is required ──
    const sess = await readAccountSession(db, request).catch(() => null);
    if (!sess) return json({ ok: false, error: "signin_required" }, 401);
    const email = sess.email;
    const extra = {};
    if (sess.refreshCookie) extra["set-cookie"] = sess.refreshCookie;

    // The intake is the capture record; it must belong to the signed-in
    // email (a body email can never claim for someone else).
    const intake = await db
      .prepare("SELECT * FROM truesketch_intakes WHERE intake_id=?")
      .bind(intake_id)
      .first();
    if (!intake) return json({ ok: false, error: "intake_not_found" }, 404, extra);
    if (String(intake.email || "").toLowerCase() !== email) {
      return json({ ok: false, error: "email_mismatch" }, 400, extra);
    }
    if (screenFields([intake.name, intake.personality_goals])) {
      return json({ ok: false, error: "input_rejected" }, 400, extra);
    }

    // Idempotent re-claim: same intake already claimed → hand back its
    // order token instead of burning another generation slot. Runs BEFORE
    // entitlement, so a delivered use never paywalls on replay.
    const existingClaim = await db
      .prepare("SELECT id FROM truesketch_free_claims WHERE intake_id=?")
      .bind(intake_id)
      .first();
    if (existingClaim) {
      const order = await db
        .prepare("SELECT access_token, status FROM truesketch_orders WHERE payment_id=?")
        .bind(-Number(existingClaim.id))
        .first();
      if (order) {
        const ent = await entitlement(db, env, email);
        return json({
          ok: true,
          replay: true,
          status: order.status,
          token: order.access_token,
          covered: ent.covered,
          uses_used: ent.uses,
          free_uses: ent.free_uses,
          uses_left: ent.left,
          success_url: `https://truesketch.mehyar.us/success.html?token=${order.access_token}`,
        }, 200, extra);
      }
    }

    // ── entitlement: paid coverage serves uncounted; the free allowance
    //    meters; past it, the quiet paywall names the $37 tier ──
    const ent = await entitlement(db, env, email);
    if (!ent.covered && ent.uses >= ent.free_uses) {
      return json({
        ok: false,
        error: "paywall",
        uses_used: ent.uses,
        free_uses: ent.free_uses,
        buy: [{ product_id: "truesketch-reading", price: 37 }],
      }, 402, extra);
    }

    // ── silent abuse backstops (after entitlement, fleet ordering) ──
    const ip = request.headers.get("cf-connecting-ip") || "";
    const perEmail = await countClaimsToday(db, "email", email);
    if (perEmail >= CAPS.fullPerEmailDay) {
      return json({ ok: false, error: "limit_per_day", scope: "per_email_day" }, 429, extra);
    }
    if (ip) {
      const perIp = await countClaimsToday(db, "ip", ip);
      if (perIp >= CAPS.fullPerIpDay) {
        return json({ ok: false, error: "limit_per_day", scope: "per_ip_day" }, 429, extra);
      }
    }
    const globalToday = await countGlobalClaimsToday(db);
    if (globalToday >= CAPS.fullGlobalDay) {
      return json({ ok: false, error: "limit_per_day", scope: "global_day" }, 429, extra);
    }

    // ── claim the slot (UNIQUE intake_id rejects double-claims) ──
    let claimId;
    try {
      const ins = await db
        .prepare(
          "INSERT INTO truesketch_free_claims (intake_id, email, ip) VALUES (?, ?, ?)"
        )
        .bind(intake_id, email, ip || null)
        .run();
      claimId = Number(ins.meta.last_row_id);
    } catch (e) {
      return json({ ok: false, error: "already_claimed" }, 409, extra);
    }
    // No capture write here: the identity landed in subscribers_global
    // (suppression-safe) + truesketch_subscribers at Google sign-in.

    // ── generation: invoke the proven paid core with a synthetic free
    //    payment_id (negative claim id) + a fresh capability token ──
    const accessToken =
      crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
    const secret = env.TRUESKETCH_GENERATE_SECRET;
    if (!secret) return json({ ok: false, error: "no_generate_secret" }, 503, extra);
    const genRequest = new Request(new URL("/api/generate", request.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        payment_id: -claimId,
        access_token: accessToken,
        email,
        product_id: "truesketch-reading",
        intake_id,
      }),
    });
    const runGeneration = async () => {
      try {
        const resp = await generatePost({ request: genRequest, env });
        const data = await resp.json().catch(() => ({}));
        if (!data.ok) {
          console.error("truesketch/free generation failed", data.error || resp.status);
        } else {
          // Meter the use only when the generate core accepted it.
          await recordUse(db, email, ent.covered ? COVERED_ACTION : USE_ACTION, {
            claim_id: claimId,
            payment_id: -claimId,
          }).catch(() => {});
        }
        // Ops diagnostic: keep the generation outcome on the claim row
        // (worker console logs are not readable from the sweep desk).
        try {
          await db
            .prepare("UPDATE truesketch_free_claims SET gen_result=? WHERE id=?")
            .bind(JSON.stringify(data).slice(0, 500), claimId)
            .run();
        } catch {}
      } catch (e) {
        console.error("truesketch/free generation threw", e && e.message);
        try {
          await db
            .prepare("UPDATE truesketch_free_claims SET gen_result=? WHERE id=?")
            .bind(JSON.stringify({ ok: false, error: "threw", detail: String((e && e.message) || e).slice(0, 300) }), claimId)
            .run();
        } catch {}
      }
    };
    if (waitUntil) waitUntil(runGeneration());
    else await runGeneration();

    return json({
      ok: true,
      replay: false,
      status: "generating",
      token: accessToken,
      covered: ent.covered,
      uses_used: ent.covered ? ent.uses : ent.uses + 1,
      free_uses: ent.free_uses,
      uses_left: ent.covered ? null : Math.max(0, ent.free_uses - ent.uses - 1),
      success_url: `https://truesketch.mehyar.us/success.html?token=${accessToken}`,
      gallery_url: `https://truesketch.mehyar.us/gallery.html?token=${accessToken}`,
    }, 200, extra);
  } catch (e) {
    console.error("truesketch/free failed", e && e.message);
    return json({ ok: false, error: "free_failed" }, 500);
  }
}
