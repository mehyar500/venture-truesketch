// functions/api/oauth/google/callback.js
// GET /api/oauth/google/callback — completes the fleet Google sign-in:
// verifies the single-use hashed state, exchanges the code, verifies the
// ID token against Google's JWKS (RS256, issuer, audience, expiry,
// email_verified), captures the identity into subscribers_global (brand
// 'truesketch', suppression-safe), opens a 30-day account session and
// returns the visitor to where they started.

import {
  PRODUCT,
  OAUTH_COOKIE,
  ensureGateTables,
  googleClientId,
  googleConfigured,
  parseCookies,
  sha256hex,
  upsertIdentity,
  createAccountSession,
  sessionCookieHeader,
} from "../../_gate.js";

const DEFAULT_NEXT = "/intake.html";
let jwksCache = { at: 0, keys: [] };

function fail(request, reason) {
  const url = new URL(request.url);
  return new Response(null, {
    status: 302,
    headers: {
      location: `${url.origin}${DEFAULT_NEXT}?signin=${encodeURIComponent(reason)}`,
      "set-cookie": `${OAUTH_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
      "cache-control": "no-store",
    },
  });
}

function b64urlJson(part) {
  const s = part.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(s + "=".repeat((4 - (s.length % 4)) % 4)));
}

async function getJwks() {
  if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!res.ok) throw new Error("jwks_fetch_failed");
  const data = await res.json();
  jwksCache = { at: Date.now(), keys: data.keys || [] };
  return jwksCache.keys;
}

async function verifyIdToken(token, clientId) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("bad_token");
  const header = b64urlJson(parts[0]);
  const payload = b64urlJson(parts[1]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("bad_header");
  const keys = await getJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown_kid");
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const sig = Uint8Array.from(
    atob(parts[2].replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (parts[2].length % 4)) % 4)),
    (c) => c.charCodeAt(0)
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    sig,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  );
  if (!ok) throw new Error("bad_signature");
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") {
    throw new Error("bad_issuer");
  }
  if (payload.aud !== clientId) throw new Error("bad_audience");
  if (!payload.exp || payload.exp <= now) throw new Error("token_expired");
  if (payload.email_verified !== true) throw new Error("email_unverified");
  if (!payload.email) throw new Error("no_email");
  return payload;
}

export async function onRequestGet({ request, env }) {
  if (!googleConfigured(env)) return fail(request, "unavailable");
  const db = env.LEADS_DB;
  if (!db) return fail(request, "unavailable");
  await ensureGateTables(db);

  const url = new URL(request.url);
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  if (url.searchParams.get("error") || !code || !state) return fail(request, "denied");
  if (parseCookies(request)[OAUTH_COOKIE] !== state) return fail(request, "state");

  const stateHash = await sha256hex(state);
  const row = await db
    .prepare(
      `SELECT verifier, return_to, expires_at FROM product_oauth_states WHERE state_hash = ?1 AND product = ?2`
    )
    .bind(stateHash, PRODUCT)
    .first();
  await db
    .prepare(`DELETE FROM product_oauth_states WHERE state_hash = ?1`)
    .bind(stateHash)
    .run()
    .catch(() => {});
  if (!row || !row.expires_at || row.expires_at <= Date.now()) return fail(request, "state");

  let payload;
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: googleClientId(env),
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/oauth/google/callback`,
        grant_type: "authorization_code",
        code_verifier: row.verifier,
      }),
    });
    if (!tokenRes.ok) return fail(request, "exchange");
    const tokens = await tokenRes.json();
    if (!tokens.id_token) return fail(request, "exchange");
    payload = await verifyIdToken(tokens.id_token, googleClientId(env));
  } catch {
    return fail(request, "verify");
  }

  const email = String(payload.email).toLowerCase();
  await upsertIdentity(db, email, payload.name || null, payload.sub || null);
  const session = await createAccountSession(db, email);

  return new Response(null, {
    status: 302,
    headers: {
      location: `${url.origin}${row.return_to || DEFAULT_NEXT}`,
      "set-cookie": [
        sessionCookieHeader(session.raw, session.maxAge),
        `${OAUTH_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
      ],
      "cache-control": "no-store",
    },
  });
}
