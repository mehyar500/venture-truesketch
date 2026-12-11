// functions/api/auth/me.js
// GET /api/auth/me — the account state the pages render: signed in or not,
// the paid-coverage flag and the free-uses counter (2 free full readings,
// then the $37 tier). Re-issues the session cookie when it slid forward.

import { readAccountSession, entitlement, json } from "../_gate.js";

export async function onRequestGet({ request, env }) {
  const db = env.LEADS_DB;
  if (!db) return json({ signed_in: false });
  const sess = await readAccountSession(db, request).catch(() => null);
  if (!sess) return json({ signed_in: false });
  const ent = await entitlement(db, env, sess.email);
  const headers = {};
  if (sess.refreshCookie) headers["set-cookie"] = sess.refreshCookie;
  return json(
    {
      signed_in: true,
      email: sess.email,
      covered: ent.covered,
      uses_used: ent.uses,
      free_uses: ent.free_uses,
      uses_left: ent.left,
    },
    200,
    headers
  );
}
