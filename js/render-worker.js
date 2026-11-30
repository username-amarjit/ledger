/*
 * Ledger render worker — the ONLY place Nunjucks runs.
 *
 * SECURITY: Nunjucks is not a sandbox; a template expression such as
 * `{{ range.constructor("…")() }}` can execute arbitrary JavaScript. Running it
 * in a dedicated Web Worker means template code has no DOM, no access to the
 * page, and no access to the session token (workers can't read sessionStorage
 * or localStorage). Network APIs are removed after start-up so a pasted
 * template can't send invoice data anywhere. The main thread also kills this
 * worker if a render takes too long (e.g. an accidental infinite loop) and
 * displays the output only inside a script-disabled sandboxed iframe.
 */
/* global importScripts, nunjucks, LedgerFilters */
importScripts("../vendor/nunjucks.min.js", "filters.js");

(function (scope) {
  "use strict";

  var options = { currency: "₹", locale: "en-IN", dateFormat: "DD/MM/YYYY" };
  var env = new nunjucks.Environment(null, { autoescape: true });
  LedgerFilters.register(env, nunjucks, function () { return options; });
  // Plain text (email subject/body, WhatsApp message): nothing is HTML-escaped.
  var textEnv = new nunjucks.Environment(null, { autoescape: false });
  LedgerFilters.register(textEnv, nunjucks, function () { return options; });

  ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "Worker", "SharedWorker",
    "indexedDB", "caches", "BroadcastChannel", "WebTransport"].forEach(function (name) {
    try { scope[name] = undefined; } catch (e) { /* not writable in this browser */ }
  });

  // Nunjucks errors look like "(unknown path) [Line 3, Column 5]\n  Error: …".
  function describe(err) {
    var msg = String((err && err.message) || err || "Unknown error");
    var pos = /\[Line (\d+), Column (\d+)\]/.exec(msg);
    var core = msg.replace(/^\(unknown path\)\s*(\[Line \d+, Column \d+\])?\s*/, "").replace(/^\s*Error:\s*/, "").trim();
    return pos ? core + " (line " + pos[1] + ", column " + pos[2] + ")" : core;
  }

  scope.onmessage = function (e) {
    var m = e.data || {};
    if (m.type !== "render") return;
    options = m.options || options;
    try {
      var html = (m.text ? textEnv : env).renderString(String(m.layout || ""), m.context || {});
      scope.postMessage({ id: m.id, ok: true, html: String(html) });
    } catch (err) {
      scope.postMessage({ id: m.id, ok: false, error: describe(err) });
    }
  };
})(self);
