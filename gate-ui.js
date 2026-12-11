// gate-ui.js — TrueSketch sign-in gate UI (fleet freemium pattern).
// Renders the account state into every [data-ts-auth] slot: a Google
// sign-in link when signed out; the account email, the uses-left counter
// and a sign-out button when signed in. Also exposes window.TSAuth for
// pages (intake) that gate their own flow on the session.
"use strict";

(function () {
  var me = null;
  var ready = null;

  function nextParam() {
    var p = window.location.pathname;
    if (p === "/" || p === "") p = "/index.html";
    return encodeURIComponent(p);
  }

  function counterText(m) {
    if (m.covered) return "Paid — readings covered";
    if (m.uses_left > 1) return m.uses_left + " free readings left";
    if (m.uses_left === 1) return "1 free reading left";
    return "Free readings used — next is $37";
  }

  function render() {
    var slots = document.querySelectorAll("[data-ts-auth]");
    slots.forEach(function (slot) {
      if (!me || !me.signed_in) {
        slot.innerHTML =
          '<a href="/api/oauth/google?next=' + nextParam() + '">Sign in with Google</a>';
        return;
      }
      slot.innerHTML =
        "<span>" + me.email + '</span> · <span class="ts-count"></span> ' +
        '<button type="button" data-ts-signout>Sign out</button>';
      slot.querySelector(".ts-count").textContent = counterText(me);
      var btn = slot.querySelector("[data-ts-signout]");
      if (btn) {
        btn.addEventListener("click", function () {
          fetch("/api/auth/signout", { method: "POST" }).then(function () {
            window.location.reload();
          });
        });
      }
    });
  }

  function refresh() {
    ready = fetch("/api/auth/me", { headers: { accept: "application/json" } })
      .then(function (r) { return r.json(); })
      .catch(function () { return { signed_in: false }; })
      .then(function (data) {
        me = data || { signed_in: false };
        render();
        return me;
      });
    return ready;
  }

  window.TSAuth = {
    refresh: refresh,
    whenReady: function () { return ready || refresh(); },
    counterText: counterText,
    get me() { return me; },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refresh);
  } else {
    refresh();
  }
})();
