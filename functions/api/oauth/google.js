// functions/api/oauth/google.js
// GET /api/oauth/google?next=/intake.html — start of the fleet Google
// sign-in: server-side auth-code flow with PKCE (S256). The state is stored
// hashed in D1 (10-minute TTL, single use); the raw state rides in an
// HttpOnly cookie for the callback comparison. Fails closed with 503
// google_unavailable until GOOGLE_CLIENT_SECRET is configured.

import {
  PRODUCT,
  OAUTH_COOKIE,
  ensureGateTables,
  googleClientId,
  googleConfigured,
  randomB64url,
  sha256hex,
  json,
} from "../_gate.js";

function safeNext(raw) {
  const v = String(raw || "");
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[\r\n]/.test(v)) {
    return "/intake.html";
  }
  return v.slice(0, 200);
}

export async function onRequestGet({ request, env }) {
  if (!googleConfigured(env)) {
    return json({ ok: false, error: "google_unavailable" }, 503);
  }
  const db = env.LEADS_DB;
  if (!db) return json({ ok: false, error: "not_configured" }, 503);
  await ensureGateTables(db);

  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get("next"));
  const state = randomB64url(32);
  const verifier = randomB64url(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Buffer.from(digest)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await db
    .prepare(
      `INSERT INTO product_oauth_states (state_hash, product, verifier, return_to, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`
    )
    .bind(await sha256hex(state), PRODUCT, verifier, next, Date.now() + 10 * 60 * 1000)
    .run();

  const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  auth.searchParams.set("client_id", googleClientId(env));
  auth.searchParams.set("redirect_uri", `${url.origin}/api/oauth/google/callback`);
  auth.searchParams.set("response_type", "code");
  auth.searchParams.set("scope", "openid email profile");
  auth.searchParams.set("state", state);
  auth.searchParams.set("code_challenge", challenge);
  auth.searchParams.set("code_challenge_method", "S256");
  auth.searchParams.set("access_type", "online");
  auth.searchParams.set("prompt", "select_account");

  return new Response(null, {
    status: 302,
    headers: {
      location: auth.toString(),
      "set-cookie": `${OAUTH_COOKIE}=${state}; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax`,
      "cache-control": "no-store",
    },
  });
}
