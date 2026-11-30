/*
 * Ledger template filters — shared by the render worker (importScripts), the
 * main page (ES module side-effect import) and Node tests. No imports/exports
 * so it runs unchanged in all three; it attaches `LedgerFilters` to globalThis.
 *
 * Filter names and meanings are unchanged from the original app:
 *   money, date, nl2br, rupees, paise  (+ Nunjucks built-in `default`)
 * Formatting is driven by explicit options (currency, locale, dateFormat) so an
 * invoice renders identically on every device.
 */
(function (root) {
  "use strict";

  var MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];

  function toNumber(val) {
    var v = parseFloat(val);
    return isFinite(v) ? v : 0;
  }

  // Round half away from zero to 2 decimals, using the decimal string form so
  // values like 49.995 (stored as 49.99499999…) round the way people expect.
  function round2(val) {
    var v = toNumber(val);
    var sign = v < 0 ? -1 : 1;
    var abs = Math.abs(v);
    var s = String(abs);
    var r = s.indexOf("e") === -1 ? Number(Math.round(Number(s + "e2")) + "e-2") : Math.round(abs * 100) / 100;
    return sign * r || 0;
  }

  // Whole paise (integer), sign preserved.
  function toPaise(val) {
    var v = toNumber(val);
    var sign = v < 0 ? -1 : 1;
    var s = String(Math.abs(v));
    var p = s.indexOf("e") === -1 ? Math.round(Number(s + "e2")) : Math.round(Math.abs(v) * 100);
    return sign * p || 0;
  }

  function formatNumber(val, locale, digits) {
    var v = digits === 0 ? toNumber(val) : round2(val);
    try {
      return v.toLocaleString(locale || "en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    } catch (e) {
      return v.toFixed(digits);
    }
  }

  function formatMoney(val, currency, locale) {
    var c = currency == null ? "₹" : String(currency);
    return c + formatNumber(val, locale, 2);
  }

  // Rupees part of an amount (integer, locale-grouped). Computed from whole
  // paise so ₹0.995 becomes 1 Rs. 00 P. instead of 0 Rs. 100 P.
  function rupees(val, locale) {
    var p = toPaise(val);
    var r = Math.floor(Math.abs(p) / 100);
    var s = formatNumber(r, locale, 0);
    return (p < 0 ? "-" : "") + s;
  }

  function paise(val) {
    var p = Math.abs(toPaise(val)) % 100;
    return (p < 10 ? "0" : "") + p;
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function parseDate(val) {
    var s = String(val).trim();
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (m) {
      var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      return isNaN(d) ? null : d;
    }
    var d2 = new Date(s);
    return isNaN(d2) ? null : d2;
  }

  // Tokens: DD D MM M MMM MMMM YYYY YY. Anything else is copied literally.
  function formatDate(val, format) {
    if (val === null || val === undefined || val === "") return "";
    var d = parseDate(val);
    if (!d) return String(val);
    var fmt = format || "DD/MM/YYYY";
    return String(fmt).replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D/g, function (tok) {
      switch (tok) {
        case "YYYY": return String(d.getFullYear());
        case "YY": return String(d.getFullYear()).slice(-2);
        case "MMMM": return MONTHS[d.getMonth()];
        case "MMM": return MONTHS[d.getMonth()].slice(0, 3);
        case "MM": return pad2(d.getMonth() + 1);
        case "M": return String(d.getMonth() + 1);
        case "DD": return pad2(d.getDate());
        default: return String(d.getDate());
      }
    });
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Registers the filters on a Nunjucks environment. `opts()` returns the
  // current render options {currency, locale, dateFormat}.
  function register(env, nunjucks, opts) {
    env.addFilter("money", function (val) { var o = opts(); return formatMoney(val, o.currency, o.locale); });
    env.addFilter("date", function (val, fmt) { return formatDate(val, fmt || opts().dateFormat); });
    env.addFilter("nl2br", function (val) {
      return new nunjucks.runtime.SafeString(escapeHtml(val == null ? "" : val).replace(/\r?\n/g, "<br>"));
    });
    env.addFilter("rupees", function (val) { return rupees(val, opts().locale); });
    env.addFilter("paise", function (val) { return paise(val); });
  }

  root.LedgerFilters = {
    MONTHS: MONTHS,
    toNumber: toNumber,
    round2: round2,
    toPaise: toPaise,
    formatNumber: formatNumber,
    formatMoney: formatMoney,
    rupees: rupees,
    paise: paise,
    parseDate: parseDate,
    formatDate: formatDate,
    escapeHtml: escapeHtml,
    register: register
  };
})(typeof globalThis !== "undefined" ? globalThis : self);
