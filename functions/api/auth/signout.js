// functions/api/auth/signout.js
// POST /api/auth/signout — destroys the account session server-side (the
// cookie alone expiring is not enough) and clears the client cookie.

import { destroyAccountSession, clearSessionCookieHeader, json } from "../_gate.js";

export async function onRequestPost({ request, env }) {
  const db = env.LEADS_DB;
  if (db) await destroyAccountSession(db, request).catch(() => {});
  return json({ ok: true, signed_in: false }, 200, {
    "set-cookie": clearSessionCookieHeader(),
  });
}
