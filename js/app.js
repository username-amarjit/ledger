// Ledger UI. Adapted from the original single-file app; all persistence goes
// through store.js and all template rendering through render.js.
import * as M from "./model.js";
import { createStore, passkeysSupported } from "./store.js";
import { renderTemplate, createPreview, printInvoice, downloadPdf, makePdf, messageHtml } from "./render.js";
import { STARTER_DESIGNS, DEFAULT_LAYOUT, premnathStarterTemplate, sampleInvoice } from "./layouts.js";
import qrcode from "../vendor/qrcode-generator.esm.js";

// SECURITY: refuse to run inside another site's frame (clickjacking).
if (window.top !== window.self) {
  document.body.textContent = "Ledger can't be shown inside another website.";
  throw new Error("Ledger refuses to run in a frame");
}

const $ = (id) => document.getElementById(id);
const esc = M.escapeHtml;
const apiBase = (() => {
  const v = (window.LEDGER_CONFIG || {}).apiBase || "";
  return !v || v.includes("__LEDGER_API_URL__") ? null : v.replace(/\/+$/, "");
})();
const store = createStore({ apiBase });

const ui = {
  appEntered: false,
  editingTemplate: null, // {id, baseVersion}
  formCustomFields: [],
  editingCustomFieldId: null,
  templateDirty: false,
  editingCustomer: null, // {id, baseVersion}
  selection: { templateId: null, customerId: null, mode: "existing" },
  draft: null,
  lastInvoiceHtml: null,
  previewVisible: false,
  busy: new Set(),
  history: null, // {filter, summary} of the invoices currently shown
  reportOpen: false,
  users: [], // admin only: everyone who can sign in (for names, sharing, filters)
};
let itemKey = 0;

// ================================================================ small helpers

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2800);
}

function setBusy(btn, busy, label) {
  if (busy) {
    btn.dataset.label = btn.dataset.label || btn.textContent;
    btn.textContent = label || "Saving…";
    btn.disabled = true;
  } else {
    if (btn.dataset.label) btn.textContent = btn.dataset.label;
    delete btn.dataset.label;
    btn.disabled = false;
  }
}

// Runs an async action once at a time per key (prevents duplicate saves).
async function exclusive(key, fn) {
  if (ui.busy.has(key)) return undefined;
  ui.busy.add(key);
  try {
    return await fn();
  } finally {
    ui.busy.delete(key);
  }
}

function setStatus(el, html, kind = "") {
  el.className = `save-status ${kind}`.trim();
  el.innerHTML = html;
}

function commitHtml(commit) {
  if (commit && commit.url && /^https:\/\//.test(commit.url)) {
    return `Saved to GitHub · <a href="${esc(commit.url)}" target="_blank" rel="noopener noreferrer">commit ${esc(String(commit.sha || "").slice(0, 7))}</a>`;
  }
  return "Saved to GitHub.";
}

const fmtDate = (iso) => (iso ? M.formatDate(iso, store.settings().dateFormat) : "—");
// Label of an invoice's template: the live template, else its frozen copy.
const templateLabelOf = (inv) => (store.template(inv.templateId) || {}).label || (store.snapshotOf(inv) || {}).label || "another template";
const fmtWhen = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d) ? "" : `${M.formatDate(M.toISODate(d), store.settings().dateFormat)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const money = (v, currency) => M.formatMoney(v, currency ?? "₹", store.settings().locale);

// ---------------------------------------------------------------- people + sharing labels

const personName = (id) => (id === (store.user || {}).id ? "you" : (ui.users.find((u) => u.id === id) || {}).name || id);
// "by Priya · shared with Ravi" (admin) or "shared with you" (users).
function ownershipHtml(rec) {
  const parts = [];
  if (store.isAdmin()) {
    const owner = store.ownerOf(rec);
    if (owner && owner !== store.user.id) parts.push(`by ${esc(personName(owner))}`);
    if (rec.sharedWith && rec.sharedWith.length) parts.push(`shared with ${esc(rec.sharedWith.map(personName).join(", "))}`);
  } else if (!store.canEdit(rec)) {
    parts.push("shared with you");
  }
  return parts.length ? ` <span class="badge">${parts.join(" · ")}</span>` : "";
}

// Admin: choose who may use a record (they can't change it).
async function shareDialog(kind, rec, label) {
  const owner = store.ownerOf(rec);
  const people = ui.users.filter((u) => u.role !== "admin" && u.id !== owner && u.status !== "disabled");
  if (!people.length) {
    await dialog({ title: "No one to share with", bodyHtml: "<p>Invite people in <b>Settings → People</b> first. Admins already see everything.</p>", actions: [{ label: "OK", kind: "primary", value: true }] });
    return;
  }
  const current = new Set(rec.sharedWith || []);
  const v = await dialog({
    title: `Share ${label}`,
    bodyHtml: `<p>These people can <b>use</b> it (bill with it, view it, send it) but not change it. Admins already see everything.</p>
      <div class="share-list">${people.map((u) => `<label class="checkbox-row"><input type="checkbox" class="share-user" value="${esc(u.id)}"${current.has(u.id) ? " checked" : ""}> ${esc(u.name)} <span class="muted">${esc(u.id)}</span></label>`).join("")}</div>`,
    actions: [{ label: "Cancel", value: null }, { label: "Save sharing", kind: "primary", value: "save" }],
  });
  if (v !== "save") return;
  const chosen = [...$("dialogBody").querySelectorAll(".share-user:checked")].map((x) => x.value);
  const keep = [...current].filter((id) => !people.some((u) => u.id === id)); // e.g. people who are disabled now
  try {
    await store.share(kind, rec.id, [...chosen, ...keep]);
    toast("Sharing saved");
  } catch (e) {
    toast(describeError(e));
  }
}

async function loadPeople() {
  if (!store.isAdmin()) return;
  try {
    ui.users = await store.listUsers();
  } catch (e) {
    toast(`Couldn't load the list of people: ${e.message}`);
  }
}

// ---------------------------------------------------------------- dialog

let dialogResolve = null;
// onAction(value): optional; return false to keep the dialog open (e.g. a wrong code).
function dialog({ title, bodyHtml = "", actions, wide = false, onAction = null }) {
  if (dialogResolve) dialogResolve(null);
  $("dialogTitle").textContent = title;
  $("dialogBody").innerHTML = bodyHtml;
  $("dialogCard").classList.toggle("wide", wide);
  const box = $("dialogActions");
  box.className = `modal-actions${actions.length > 2 ? " stack" : ""}`;
  box.innerHTML = "";
  return new Promise((resolve) => {
    dialogResolve = resolve;
    for (const a of actions) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn ${a.kind === "primary" ? "btn-primary" : a.kind === "text" ? "btn-text" : "btn-ghost"}`;
      b.textContent = a.label;
      b.addEventListener("click", async () => {
        if (onAction && a.value != null) {
          setBusy(b, true, "…");
          let keep = false;
          try {
            keep = (await onAction(a.value)) === false;
          } finally {
            setBusy(b, false);
          }
          if (keep) return;
        }
        closeDialog(a.value);
      });
      box.appendChild(b);
    }
    $("dialogOverlay").classList.remove("hidden");
    const primary = box.querySelector(".btn-primary") || box.querySelector("button");
    if (primary) primary.focus();
  });
}
function closeDialog(value) {
  $("dialogOverlay").classList.add("hidden");
  const r = dialogResolve;
  dialogResolve = null;
  if (r) r(value ?? null);
}
$("dialogOverlay").addEventListener("click", (e) => {
  if (e.target.id === "dialogOverlay") closeDialog(null);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && dialogResolve) closeDialog(null);
});

async function confirmDialog(title, body, okLabel = "Delete") {
  const v = await dialog({ title, bodyHtml: `<p>${esc(body)}</p>`, actions: [{ label: "Cancel", value: false }, { label: okLabel, kind: "primary", value: true }] });
  return v === true;
}

// ---------------------------------------------------------------- status pill

const STATUS_LABELS = {
  loading: "Loading…", synced: "Up to date", saving: "Saving…", saved: "Saved",
  conflict: "Conflict detected", offline: "Offline", auth: "Sign-in required", error: "Save failed",
};
let pillTimer;
function setPill(state, title = "") {
  const pill = $("syncPill");
  pill.className = `sync-pill st-${state}`;
  $("syncLabel").textContent = STATUS_LABELS[state] || state;
  pill.title = title || "";
  clearTimeout(pillTimer);
  if (state === "saved") pillTimer = setTimeout(() => setPill("synced"), 4000);
}
store.on("status", (s) => setPill(s.state, s.message));
window.addEventListener("offline", () => setPill("offline", "No internet connection — changes can't be saved."));
window.addEventListener("online", () => ui.appEntered && checkForChanges(true));

// ---------------------------------------------------------------- local drafts
// Temporary, this-device-only copies of unsaved editor contents. They are
// never treated as saved data and never override GitHub data: resuming one
// still goes through the normal version check when saving.

const draftKey = (kind) => `ledger.draft.${store.user ? store.user.id : "anon"}.${kind}`;
function saveLocalDraft(kind, data) {
  try {
    localStorage.setItem(draftKey(kind), JSON.stringify({ savedAt: new Date().toISOString(), data }));
  } catch {
    /* storage full or blocked — drafts are best effort */
  }
}
function loadLocalDraft(kind) {
  try {
    return JSON.parse(localStorage.getItem(draftKey(kind)) || "null");
  } catch {
    return null;
  }
}
function clearLocalDraft(kind) {
  try {
    localStorage.removeItem(draftKey(kind));
  } catch {
    /* ignore */
  }
}
// Debounce with flush(): pending work can be forced to run immediately (used
// to write drafts synchronously when the page is being closed or reloaded).
const debounce = (fn, ms) => {
  let t;
  let pending = null;
  const run = (...a) => {
    pending = a;
    clearTimeout(t);
    t = setTimeout(() => {
      pending = null;
      fn(...a);
    }, ms);
  };
  run.flush = () => {
    if (!pending) return;
    clearTimeout(t);
    const a = pending;
    pending = null;
    fn(...a);
  };
  return run;
};

// ================================================================ boot / auth / state screens

function showState(html) {
  $("appRoot").classList.add("hidden");
  $("stateScreen").classList.remove("hidden");
  $("stateCard").innerHTML = html;
}

function showLogin(message) {
  $("authOverlay").classList.remove("hidden");
  $("authForm").classList.remove("hidden");
  $("codeForm").classList.add("hidden");
  $("passkeySignInBtn").classList.toggle("hidden", !passkeysSupported());
  const msg = $("authMsg");
  if (message) {
    msg.textContent = message;
    msg.className = "auth-msg err";
  } else msg.className = "auth-msg";
  $("authSub").textContent = ui.appEntered ? "Your session ended. Sign in again — your unsaved changes are still here." : "Sign in to your invoices.";
  setTimeout(() => ($("auth-username").value ? $("auth-password") : $("auth-username")).focus(), 0);
}

const signInError = (err) =>
  ({
    INVALID_CREDENTIALS: "Invalid username or password.",
    RATE_LIMITED: "Too many attempts. Wait a minute and try again.",
    OFFLINE: "You're offline or the server can't be reached.",
  })[err.code] ||
  err.message ||
  "Sign-in failed.";

// Signed in (fully): continue where the user was, or load the app.
async function afterSignIn() {
  $("auth-password").value = "";
  $("auth-code").value = "";
  $("authOverlay").classList.add("hidden");
  if (ui.appEntered) {
    if (ui.signedInAs && store.user.id !== ui.signedInAs) return window.location.reload(); // someone else: start clean
    $("accountName").textContent = accountLabel();
    setPill("synced");
    toast("Signed in — you can save again.");
    checkForChanges(true);
    return;
  }
  if (store.mfa && store.mfa.setupRequired) return showMfaSetup();
  await loadData();
}

$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = $("auth-username").value.trim();
  const password = $("auth-password").value;
  const msg = $("authMsg");
  if (!username || !password) {
    msg.textContent = "Enter your username and password.";
    msg.className = "auth-msg err";
    return;
  }
  const btn = $("authSubmitBtn");
  setBusy(btn, true, "Signing in…");
  msg.className = "auth-msg";
  try {
    const out = await store.login(username, password, $("auth-remember").checked);
    if (out && out.mfaRequired) return showCodeStep(out, $("auth-remember").checked);
    await afterSignIn();
  } catch (err) {
    msg.textContent = signInError(err);
    msg.className = "auth-msg err";
  } finally {
    setBusy(btn, false);
  }
});

async function passkeySignIn(msgEl) {
  try {
    await store.loginWithPasskey($("auth-remember").checked);
    await afterSignIn();
  } catch (err) {
    msgEl.textContent = signInError(err);
    msgEl.className = "auth-msg err";
  }
}
$("passkeySignInBtn").addEventListener("click", () => exclusive("passkey-login", () => passkeySignIn($("authMsg"))));

// Second step after a correct password: Authenticator code, recovery code or passkey.
let codeStep = null;
function showCodeStep(step, remember) {
  codeStep = { ...step, remember };
  const m = step.methods || {};
  $("authForm").classList.add("hidden");
  $("codeForm").classList.remove("hidden");
  $("codeMsg").className = "auth-msg";
  $("codeSub").textContent = m.totp
    ? "Enter the 6-digit code from your Authenticator app (or one of your recovery codes)."
    : "Use your passkey to finish signing in (or enter one of your recovery codes).";
  $("codeLabel").textContent = m.totp ? "Code" : "Recovery code";
  $("codeField").classList.toggle("hidden", !m.totp && !m.recovery);
  $("codeSubmitBtn").classList.toggle("hidden", !m.totp && !m.recovery);
  $("codePasskeyBtn").classList.toggle("hidden", !m.passkey || !passkeysSupported());
  $("codePasskeyBtn").textContent = m.totp ? "Use a passkey instead" : "Use my passkey";
  setTimeout(() => (m.totp ? $("auth-code") : $("codePasskeyBtn")).focus(), 0);
}
$("codeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("codeMsg");
  const code = $("auth-code").value.trim();
  if (!code) {
    msg.textContent = "Enter the code.";
    msg.className = "auth-msg err";
    return;
  }
  const btn = $("codeSubmitBtn");
  setBusy(btn, true, "Checking…");
  try {
    await store.loginWithCode(codeStep.mfaToken, code, codeStep.remember);
    await afterSignIn();
  } catch (err) {
    msg.textContent = signInError(err);
    msg.className = "auth-msg err";
    if (err.code === "MFA_EXPIRED") setTimeout(() => showLogin(err.message), 1500);
  } finally {
    setBusy(btn, false);
  }
});
$("codePasskeyBtn").addEventListener("click", () => exclusive("passkey-login", () => passkeySignIn($("codeMsg"))));
$("codeBackBtn").addEventListener("click", () => showLogin());

store.on("auth", () => {
  setPill("auth", "Session expired");
  showLogin();
});

async function boot() {
  if (!apiBase) {
    showState(`<div class="section-title">Ledger isn't configured yet</div>
      <p class="section-hint">The address of the Ledger API (Cloudflare Worker) is missing. Set the <code>LEDGER_API_URL</code> repository variable and re-run the GitHub Pages workflow — see the README.</p>`);
    return;
  }
  const invite = inviteTokenFromUrl();
  if (invite) return showInvite(invite);
  if (!store.hasSession()) {
    showState(`<div class="section-title">Ledger</div><p class="section-hint">Sign in to continue.</p>`);
    showLogin();
    return;
  }
  try {
    await store.checkSession();
  } catch (e) {
    if (e.code === "AUTH_REQUIRED") return showLogin();
    return showConnectionError(e);
  }
  if (store.mfa && store.mfa.setupRequired) return showMfaSetup();
  await loadData();
}

// ---------------------------------------------------------------- invite links
// SECURITY: the link's secret is after "#", so it never reaches any server log
// or Referer header; it's removed from the address bar once read.

function inviteTokenFromUrl() {
  const m = /^#invite=([A-Za-z0-9_-]{43})$/.exec(window.location.hash || "");
  return m ? m[1] : null;
}
function clearInviteFromUrl() {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}
// An invite link opened in a tab that already has Ledger loaded.
window.addEventListener("hashchange", () => {
  if (inviteTokenFromUrl()) window.location.reload();
});

async function showInvite(token) {
  $("authOverlay").classList.add("hidden");
  showState(`<div class="section-title"><span class="spinner"></span>Checking your link…</div>`);
  let info;
  try {
    info = await store.inspectInvite(token);
  } catch (e) {
    clearInviteFromUrl();
    showState(`<div class="section-title">This link can't be used</div>
      <p class="section-hint">${esc(e.message)}</p>
      <div class="btn-row"><button class="btn btn-primary" id="toLoginBtn" type="button">Go to sign in</button></div>`);
    $("toLoginBtn").addEventListener("click", () => boot());
    return;
  }
  const u = info.user;
  showState(`<form id="inviteForm" novalidate>
    <div class="section-title">${info.resetting ? "Choose a new password" : `Welcome to Ledger, ${esc(u.name)}`}</div>
    <p class="section-hint">${info.resetting ? "Your old password keeps working until you set a new one here." : "Choose a password to finish setting up your account."} At least 12 characters; a few random words (e.g. “mango-river-lamp-quiet”) work well.</p>
    <div class="field-grid">
      <div class="field full"><label for="inv-user">Your username</label><input type="text" id="inv-user" value="${esc(u.id)}" autocomplete="username" readonly></div>
      <div class="field"><label for="inv-pw">Password</label><input type="password" id="inv-pw" autocomplete="new-password"></div>
      <div class="field"><label for="inv-pw2">Repeat password</label><input type="password" id="inv-pw2" autocomplete="new-password"></div>
    </div>
    <label class="checkbox-row" for="inv-remember"><input type="checkbox" id="inv-remember"> Keep me signed in on this device (30 days)</label>
    <div class="btn-row"><button class="btn btn-primary" id="inviteAcceptBtn" type="submit">${info.resetting ? "Save password and sign in" : "Set password and sign in"}</button></div>
    <div class="inline-msg" id="inviteMsg" role="alert"></div>
  </form>`);
  $("inv-pw").focus();
  $("inviteForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("inviteMsg");
    const pw = $("inv-pw").value;
    msg.className = "inline-msg err";
    if (pw.length < 12) return (msg.textContent = "Use at least 12 characters.");
    if (pw !== $("inv-pw2").value) return (msg.textContent = "The two passwords don't match.");
    const btn = $("inviteAcceptBtn");
    setBusy(btn, true, "Setting up…");
    try {
      const remember = $("inv-remember").checked;
      const out = await store.acceptInvite(token, pw, remember);
      clearInviteFromUrl();
      if (out && out.mfaRequired) {
        // A reset link changes the password, not the second factor.
        showState(`<div class="section-title">Password saved</div><p class="section-hint">Finish signing in with your passkey or code.</p>`);
        showLogin();
        $("auth-username").value = store.user ? store.user.id : "";
        return showCodeStep(out, remember);
      }
      await afterSignIn();
    } catch (err) {
      msg.textContent = err.message || "That didn't work. Ask the admin for a new link.";
      setBusy(btn, false);
    }
  });
}

function showConnectionError(e) {
  const offline = e.code === "OFFLINE" || e.code === "TIMEOUT";
  showState(`<div class="section-title">${offline ? "Can't reach Ledger" : "Something went wrong"}</div>
    <p class="section-hint">${esc(e.message || "Unknown error")}${offline ? " Check your internet connection." : ""}</p>
    <div class="btn-row"><button class="btn btn-primary" id="retryBtn" type="button">Try again</button></div>`);
  $("retryBtn").addEventListener("click", () => boot());
}

async function loadData() {
  showState(`<div class="section-title"><span class="spinner"></span>Loading your data from GitHub…</div>`);
  try {
    const { empty } = await store.loadAll();
    if (empty) return showSetup();
    enterApp();
  } catch (e) {
    if (e.code === "AUTH_REQUIRED") return showLogin();
    if (e.code === "MFA_SETUP_REQUIRED") {
      await store.checkSession().catch(() => {});
      return showMfaSetup();
    }
    if (e.code === "INVALID_DATA") {
      showState(`<div class="section-title">A data file can't be read</div>
        <p class="section-hint">${esc(e.message)}</p>
        <p class="section-hint">Nothing has been changed. To fix it, open the data repository on GitHub, find the file's history, and restore the last good version (see “Backup and recovery” in the README). Then try again.</p>
        <div class="btn-row"><button class="btn btn-primary" id="retryBtn" type="button">Try again</button></div>`);
      $("retryBtn").addEventListener("click", () => loadData());
      return;
    }
    showConnectionError(e);
  }
}

// ---------------------------------------------------------------- second factors

// Admins must have a passkey or an Authenticator app before using Ledger.
function showMfaSetup() {
  const pk = passkeysSupported();
  showState(`<div class="section-title">Protect your admin account</div>
    <p class="section-hint">As an admin you can see and change everything, so Ledger needs a second way to confirm it's you. Choose one (you can add the other later in Settings):</p>
    <div class="btn-row">
      ${pk ? '<button class="btn btn-primary" id="setupPasskeyBtn" type="button">Add a passkey on this device</button>' : ""}
      <button class="btn ${pk ? "btn-ghost" : "btn-primary"}" id="setupTotpBtn" type="button">Use an Authenticator app</button>
      <button class="btn btn-text" id="setupLogoutBtn" type="button">Log out</button>
    </div>
    <p class="section-hint" style="margin-top:14px;">A passkey uses this device's fingerprint, face or screen lock. An Authenticator app (Google Authenticator or similar) shows a 6-digit code on your phone.</p>
    <div class="inline-msg" id="setupMfaMsg" role="alert"></div>`);
  const done = async (out) => {
    if (out && out.recoveryCodes) await showRecoveryCodes(out.recoveryCodes);
    await loadData();
  };
  const fail = (e) => {
    $("setupMfaMsg").className = "inline-msg err";
    $("setupMfaMsg").textContent = e.message;
  };
  if (pk) $("setupPasskeyBtn").addEventListener("click", () => exclusive("mfa-setup", () => addPasskeyFlow().then(done, fail)));
  $("setupTotpBtn").addEventListener("click", () => exclusive("mfa-setup", () => setupTotpFlow().then((out) => out && done(out), fail)));
  $("setupLogoutBtn").addEventListener("click", async () => {
    await store.logout();
    window.location.reload();
  });
}

function defaultPasskeyName() {
  const ua = navigator.userAgent || "";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iPhone/iPad" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "This device";
  return `${os} passkey`;
}

async function addPasskeyFlow() {
  const name = (await promptText("Name this passkey", "So you can tell your passkeys apart later.", defaultPasskeyName())) ?? null;
  if (name === null) return null;
  const out = await store.addPasskey(name || defaultPasskeyName());
  toast("Passkey added");
  return out;
}

async function promptText(title, hint, value = "") {
  const v = await dialog({
    title,
    bodyHtml: `<p class="section-hint">${esc(hint)}</p><div class="field"><input type="text" id="promptInput" value="${esc(value)}" maxlength="60" aria-label="${esc(title)}"></div>`,
    actions: [{ label: "Cancel", value: null }, { label: "Continue", kind: "primary", value: "ok" }],
  });
  return v === "ok" ? $("promptInput").value.trim() : null;
}

const groupKey = (s) => s.replace(/(.{4})/g, "$1 ").trim();

// Authenticator setup: QR code (or key), then a code to confirm it works.
async function setupTotpFlow() {
  const t = await store.startTotp();
  const qr = qrcode(0, "M");
  qr.addData(t.uri);
  qr.make();
  let result = null;
  const v = await dialog({
    title: "Set up an Authenticator app",
    bodyHtml: `<ol class="steps">
        <li>Open <b>Google Authenticator</b> (or any authenticator app) and add a code: <b>+</b> → <b>Scan a QR code</b>.</li>
        <li>Scan this code. On the phone with the app? <a href="${esc(t.uri)}">Open it in the app</a> instead.</li>
        <li>Type the 6-digit code the app shows for Ledger.</li>
      </ol>
      <div class="qr-box">${qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true, alt: "QR code for your Authenticator app" })}</div>
      <p class="section-hint">Can't scan? Enter this key in the app: <code class="secret-key">${esc(groupKey(t.secret))}</code></p>
      <div class="field"><label for="totpCode">6-digit code</label><input type="text" id="totpCode" inputmode="numeric" autocomplete="one-time-code" maxlength="7"></div>
      <div class="inline-msg" id="totpMsg" role="alert"></div>`,
    actions: [{ label: "Cancel", value: null }, { label: "Confirm", kind: "primary", value: "confirm" }],
    onAction: async () => {
      try {
        result = await store.confirmTotp($("totpCode").value.replace(/\s/g, ""));
        return true;
      } catch (e) {
        $("totpMsg").className = "inline-msg err";
        $("totpMsg").textContent = e.message;
        return false;
      }
    },
  });
  if (v !== "confirm" || !result) return null;
  toast("Authenticator app set up");
  return result;
}

async function showRecoveryCodes(codes) {
  const text = `Ledger recovery codes for ${store.user ? store.user.id : ""}\nEach code works once.\n\n${codes.join("\n")}\n`;
  const p = dialog({
    title: "Save your recovery codes",
    bodyHtml: `<p>If you lose your phone or passkeys, each of these codes lets you sign in <b>once</b> (with your password). Keep them somewhere safe, like a password manager or a printout. They won't be shown again.</p>
      <pre class="codes">${codes.map(esc).join("\n")}</pre>
      <div class="btn-row"><button class="btn btn-ghost" id="copyCodesBtn" type="button">Copy</button><button class="btn btn-ghost" id="downloadCodesBtn" type="button">Download .txt</button></div>`,
    actions: [{ label: "I've saved them", kind: "primary", value: true }],
  });
  $("copyCodesBtn").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast("Codes copied");
    } catch {
      toast("Select the codes and copy them");
    }
  });
  $("downloadCodesBtn").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "ledger-recovery-codes.txt";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });
  await p;
}

function showSetup() {
  if (!store.isAdmin()) {
    showState(`<div class="section-title">Ledger isn't set up yet</div>
      <p class="section-hint">The data repository is empty. Ask the admin to sign in and set it up, then try again.</p>
      <div class="btn-row"><button class="btn btn-primary" id="retryBtn" type="button">Try again</button></div>`);
    $("retryBtn").addEventListener("click", () => loadData());
    return;
  }
  showState(`<div class="section-title">Set up your data repository</div>
    <p class="section-hint">The GitHub data repository has no Ledger files yet. Ledger will create <code>data/settings.json</code> (and optionally the PREMNATH starter template) with a commit for each.</p>
    <p class="section-hint">Moving from the old app? Don't do this — import your old data with the migration tool instead (see the README).</p>
    <label class="checkbox-row" for="setupPremnath"><input type="checkbox" id="setupPremnath" checked> Add the PREMNATH starter template</label>
    <div class="btn-row"><button class="btn btn-primary" id="setupBtn" type="button">Set up data repository</button></div>
    <div class="inline-msg" id="setupMsg"></div>`);
  $("setupBtn").addEventListener("click", async () => {
    const btn = $("setupBtn");
    setBusy(btn, true, "Setting up…");
    try {
      await store.setupRepository({ starterTemplate: $("setupPremnath").checked ? premnathStarterTemplate(M.newId) : null });
      await loadData();
    } catch (e) {
      $("setupMsg").className = "inline-msg err";
      $("setupMsg").textContent = `${e.message} Nothing else was changed.`;
      setBusy(btn, false);
    }
  });
}

const accountLabel = () => (store.user ? `${store.user.name}${store.isAdmin() ? " · Admin" : ""}` : "");

async function enterApp() {
  ui.appEntered = true;
  ui.signedInAs = store.user ? store.user.id : null;
  $("stateScreen").classList.add("hidden");
  $("appRoot").classList.remove("hidden");
  $("accountName").textContent = accountLabel();
  $("historyOwner").classList.toggle("hidden", !store.isAdmin());
  populateStarterSelect();
  clearTemplateForm();
  clearCustomerForm();
  clearConnectionForm();
  refreshAll();
  offerDrafts();
  setPill("synced");
  if (store.isAdmin()) {
    await loadPeople();
    refreshAll();
  }
}

$("logoutBtn").addEventListener("click", async () => {
  const hasDraft = (ui.draft && ui.draft.dirty) || ui.templateDirty || loadLocalDraft("invoice") || loadLocalDraft("template");
  if (hasDraft && !(await confirmDialog("Log out?", "You have unsaved changes on this device. Logging out deletes them.", "Log out"))) return;
  clearLocalDraft("invoice");
  clearLocalDraft("template");
  await store.logout();
  window.location.reload();
});

// ================================================================ navigation + refresh

function switchView(view) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === view));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${view}`));
  if (view === "templates") renderTemplateList();
  if (view === "customers") renderCustomerList();
  if (view === "history") renderHistory();
  if (view === "invoice") refreshSelectionUI();
  if (view === "settings") renderSettings();
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => switchView(t.dataset.view)));

function refreshAll() {
  renderTemplateList();
  renderCustomerList();
  populateTemplatePicker();
  populateCustomerPicker();
  populateSendSelects();
  populateHistoryFilter();
  renderHistory();
  refreshSelectionUI();
  if ($("view-settings").classList.contains("active")) renderConnections();
}

let lastCheck = 0;
async function checkForChanges(force = false) {
  if (!ui.appEntered || !store.hasSession() || document.visibilityState !== "visible") return;
  if (!force && Date.now() - lastCheck < 20000) return;
  lastCheck = Date.now();
  try {
    await store.refreshIfChanged();
    if (navigator.onLine !== false && $("syncPill").classList.contains("st-offline")) setPill("synced");
  } catch (e) {
    if (e.code === "OFFLINE" || e.code === "TIMEOUT") setPill("offline", e.message);
  }
}
$("refreshBtn").addEventListener("click", async () => {
  setPill("loading");
  await checkForChanges(true);
  if ($("syncPill").classList.contains("st-loading")) setPill("synced");
});
document.addEventListener("visibilitychange", () => checkForChanges());
window.addEventListener("focus", () => checkForChanges());
setInterval(() => checkForChanges(), 120000);

store.on("data", ({ source }) => {
  refreshAll();
  if (source === "remote") noticeRemoteChanges();
});

// If the record open in an editor was changed by someone else, say so now
// (saving would also detect it).
function noticeRemoteChanges() {
  const box = $("globalNotice");
  const d = ui.draft;
  if (d && d.baseVersion != null) {
    const cur = store.invoice(d.id);
    if (!cur) {
      box.innerHTML = `<div class="notice err"><span><b>Invoice ${esc(d.number)} was permanently deleted by someone else.</b> Your copy is still open; saving will ask what to do.</span></div>`;
      return;
    }
    if (cur.version !== d.baseVersion) {
      box.innerHTML = `<div class="notice"><span><b>${esc(cur.updatedBy)} changed invoice ${esc(cur.number)} at ${esc(fmtWhen(cur.updatedAt))}.</b> Your edits are kept; when you save you'll be able to compare and choose.</span></div>`;
      return;
    }
  }
  box.innerHTML = "";
  toast("Updated with the latest changes from GitHub");
}

// ================================================================ save errors + conflicts

function describeError(e) {
  switch (e.code) {
    case "OFFLINE":
    case "TIMEOUT":
      return "You're offline or the server didn't answer — nothing was saved. Your changes are still here.";
    case "AUTH_REQUIRED":
      return "Your session expired — sign in again, then press Save. Your changes are still here.";
    case "RATE_LIMITED":
    case "GITHUB_RATE_LIMITED":
      return `GitHub is rate-limiting requests — nothing was saved. Try again in ${Math.ceil((e.details.retryAfter || 60) / 60)} minute(s).`;
    case "GITHUB_UNAVAILABLE":
      return "GitHub isn't responding right now — nothing was saved. Try again shortly.";
    case "GITHUB_TOKEN_INVALID":
    case "GITHUB_FORBIDDEN":
    case "GITHUB_NOT_FOUND":
    case "DATA_REPO_PUBLIC":
    case "CONFIG_ERROR":
    case "FORBIDDEN":
    case "TEMPLATE_MISSING":
      return `${e.message} Nothing was saved.`;
    case "UNCERTAIN":
    case "FY_CHANGE":
    case "VALIDATION":
    case "TEMPLATE_MISSING":
    case "BUSY":
    case "SMTP_AUTH":
    case "SMTP_RECIPIENT":
    case "SMTP_FAILED":
    case "SMTP_UNREACHABLE":
    case "SMTP_TIMEOUT":
    case "NO_PASSWORD":
    case "BAD_ADDRESS":
    case "SEND_LIMIT":
    case "NOT_FOUND":
    case "PDF_FAILED":
    case "TOO_LARGE":
      return e.message;
    default:
      return `Save failed: ${e.message || "unknown error"}. Nothing was saved.`;
  }
}

// fields: [label, getter, optional summarize(a, b) → [mineText, theirsText]]
function diffRows(fields, mine, theirs) {
  const rows = fields
    .map(([label, get, summarize]) => {
      const a = String(get(mine) ?? "");
      const b = String(get(theirs) ?? "");
      if (a === b) return "";
      const [x, y] = summarize ? summarize(a, b) : [a, b];
      return `<tr><td>${esc(label)}</td><td>${esc(x) || "<i>empty</i>"}</td><td>${esc(y) || "<i>empty</i>"}</td></tr>`;
    })
    .join("");
  return rows ? `<table class="diff-table"><thead><tr><th>Field</th><th>Your version</th><th>Their version</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No visible differences in the main fields.</p>";
}

// Shows a conflict and returns "mine" | "theirs" | null (keep editing).
async function resolveConflict(e, entityLabel, fields, mine) {
  const cur = e.details.current;
  if (!cur) {
    const v = await dialog({
      title: `This ${entityLabel} was deleted`,
      bodyHtml: `<p>Someone else deleted it while you were editing. Your changes are still here.</p>`,
      actions: [{ label: "Keep editing", value: null }, { label: "Save my version as new", kind: "primary", value: "recreate" }],
    });
    return v;
  }
  const who = cur.updatedBy ? personName(cur.updatedBy) : "someone else";
  return dialog({
    title: "Conflict detected",
    wide: true,
    bodyHtml: `<p><b>${esc(who)}</b> changed this ${esc(entityLabel)} at ${esc(fmtWhen(cur.updatedAt))} while you were editing. Nothing was saved yet. Choose what to keep:</p>${diffRows(fields, mine, cur)}
      <p class="section-hint">Whichever you choose, the other version stays in the GitHub history.</p>`,
    actions: [
      { label: "Keep editing", kind: "text", value: null },
      { label: "Discard mine — load theirs", value: "theirs" },
      { label: "Save mine over theirs", kind: "primary", value: "mine" },
    ],
  });
}

// ================================================================ TEMPLATES

const designPreview = createPreview($("designPreview"));
const TEMPLATE_INPUTS = ["t-label", "t-bizname", "t-address", "t-phone", "t-email", "t-taxid", "t-currency", "t-prefix", "t-taxrate", "t-termdays", "t-bank", "t-terms", "t-layout", "t-send-email-conn", "t-send-subject", "t-send-body", "t-send-wa-conn", "t-send-wa-msg"];
const TEMPLATE_FIELDS = [
  ["Label", (r) => r.label],
  ["Business name", (r) => r.business?.name],
  ["Address", (r) => r.business?.address],
  ["Phone", (r) => r.business?.phone],
  ["Email", (r) => r.business?.email],
  ["Tax / GSTIN", (r) => r.business?.taxid],
  ["Currency", (r) => r.currency],
  ["Number prefix", (r) => r.numbering?.prefix],
  ["Default tax %", (r) => r.defaultTaxRate],
  ["Payment due days", (r) => r.paymentTermsDays],
  ["Bank / payment details", (r) => r.bank],
  ["Terms", (r) => r.terms],
  ["Custom fields", (r) => (r.customFields || []).map((f) => `${f.label}: ${f.scope === "template" ? f.value || "—" : "per invoice"}`).join("\n")],
  ["Sending", (r) => { const s = r.send || {}; return [s.emailConnectionId && `Email via ${(store.connection(s.emailConnectionId) || {}).name || s.emailConnectionId}`, s.emailSubject && `Subject: ${s.emailSubject}`, s.emailBody && "Custom email message", s.whatsappConnectionId && "WhatsApp connection set", s.whatsappMessage && "Custom WhatsApp message"].filter(Boolean).join("\n"); }],
  ["Invoice design", (r) => r.layout, () => ["Your edited design", "Their edited design"]],
];

// Connection pickers (template Sending section); keeps the current choice.
function populateConnectionSelect(sel, type, value) {
  const want = value !== undefined ? value : sel.value;
  const list = store.connections().filter((c) => c.type === type);
  const known = list.some((c) => c.id === want);
  sel.innerHTML = `<option value="">${type === "email" ? "Choose when sending" : "None (just the message)"}</option>${list.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}${c.type === "email" && c.email ? ` (${esc(c.email.address)})` : ""}</option>`).join("")}${want && !known ? `<option value="${esc(want)}">A connection you can't use</option>` : ""}`;
  sel.value = want || "";
}
function populateSendSelects() {
  populateConnectionSelect($("t-send-email-conn"), "email");
  populateConnectionSelect($("t-send-wa-conn"), "whatsapp");
}

function populateStarterSelect() {
  $("t-starter").innerHTML = STARTER_DESIGNS.map((d) => `<option value="${esc(d.id)}">${esc(d.label)}</option>`).join("");
}

function clearTemplateForm() {
  for (const id of ["t-label", "t-bizname", "t-address", "t-phone", "t-email", "t-taxid", "t-bank", "t-terms", "t-send-subject", "t-send-body", "t-send-wa-msg"]) $(id).value = "";
  $("t-send-subject").placeholder = M.DEFAULT_SEND.emailSubject;
  $("t-send-body").placeholder = M.DEFAULT_SEND.emailBody;
  $("t-send-wa-msg").placeholder = M.DEFAULT_SEND.whatsappMessage;
  populateConnectionSelect($("t-send-email-conn"), "email", "");
  populateConnectionSelect($("t-send-wa-conn"), "whatsapp", "");
  $("t-currency").value = "₹";
  $("t-prefix").value = "INV-";
  $("t-taxrate").value = 0;
  $("t-termdays").value = 15;
  $("t-layout").value = DEFAULT_LAYOUT;
  ui.editingTemplate = null;
  ui.newTemplateId = M.newId("tpl");
  ui.formCustomFields = [];
  ui.templateDirty = false;
  $("templateFormTitle").textContent = "Add a business template";
  $("cancelTemplateEdit").classList.add("hidden");
  $("customFieldEditor").classList.add("hidden");
  setTemplateReadOnly(false);
  renderCustomFieldList();
  renderDesignPreview();
}

// Shared templates (use only) open read-only.
function setTemplateReadOnly(ro) {
  ui.templateReadOnly = ro;
  $("templateReadOnly").classList.toggle("hidden", !ro);
  for (const id of [...TEMPLATE_INPUTS, "t-starter"]) $(id).disabled = ro;
  for (const id of ["applyStarterBtn", "addCustomFieldBtn", "saveTemplateBtn"]) $(id).classList.toggle("hidden", ro);
  if (ro) $("customFieldEditor").classList.add("hidden");
}

function fillTemplateForm(t, { fromDraft = false } = {}) {
  $("t-label").value = t.label || "";
  $("t-bizname").value = t.business?.name || "";
  $("t-address").value = t.business?.address || "";
  $("t-phone").value = t.business?.phone || "";
  $("t-email").value = t.business?.email || "";
  $("t-taxid").value = t.business?.taxid || "";
  $("t-currency").value = t.currency ?? "₹";
  $("t-prefix").value = t.numbering?.prefix ?? "";
  $("t-taxrate").value = t.defaultTaxRate ?? 0;
  $("t-termdays").value = t.paymentTermsDays ?? 0;
  $("t-bank").value = t.bank || "";
  $("t-terms").value = t.terms || "";
  $("t-layout").value = t.layout || DEFAULT_LAYOUT;
  const send = t.send || {};
  populateConnectionSelect($("t-send-email-conn"), "email", send.emailConnectionId || "");
  populateConnectionSelect($("t-send-wa-conn"), "whatsapp", send.whatsappConnectionId || "");
  $("t-send-subject").value = send.emailSubject || "";
  $("t-send-body").value = send.emailBody || "";
  $("t-send-wa-msg").value = send.whatsappMessage || "";
  ui.formCustomFields = structuredClone(t.customFields || []);
  ui.templateDirty = fromDraft;
  if (!fromDraft) ui.editingTemplate = t.version ? { id: t.id, baseVersion: t.version } : null;
  if (!ui.editingTemplate) ui.newTemplateId = t.id || M.newId("tpl");
  const ro = !!t.version && !fromDraft && !store.canEdit(t);
  $("templateFormTitle").textContent = ui.editingTemplate ? `${ro ? "View" : "Edit"} template — ${t.label}` : "Add a business template";
  $("cancelTemplateEdit").textContent = ro ? "Close" : "Cancel edit";
  $("cancelTemplateEdit").classList.toggle("hidden", !ui.editingTemplate && !fromDraft);
  setStatus($("templateSaveStatus"), "");
  setTemplateReadOnly(ro);
  renderCustomFieldList();
  renderDesignPreview();
}

function readTemplateRecord() {
  return {
    id: ui.editingTemplate ? ui.editingTemplate.id : ui.newTemplateId,
    label: $("t-label").value.trim(),
    business: {
      name: $("t-bizname").value.trim(),
      address: $("t-address").value.trim(),
      phone: $("t-phone").value.trim(),
      email: $("t-email").value.trim(),
      taxid: $("t-taxid").value.trim(),
    },
    currency: $("t-currency").value.trim() || "₹",
    numbering: { prefix: $("t-prefix").value.trim() },
    defaultTaxRate: parseFloat($("t-taxrate").value) || 0,
    paymentTermsDays: parseInt($("t-termdays").value, 10) || 0,
    bank: $("t-bank").value.trim(),
    terms: $("t-terms").value.trim(),
    customFields: structuredClone(ui.formCustomFields),
    layout: $("t-layout").value,
    send: {
      emailConnectionId: $("t-send-email-conn").value,
      emailSubject: $("t-send-subject").value.trim(),
      emailBody: $("t-send-body").value.trim(),
      whatsappConnectionId: $("t-send-wa-conn").value,
      whatsappMessage: $("t-send-wa-msg").value.trim(),
    },
  };
}

const saveTemplateDraft = debounce(() => {
  if (ui.templateDirty) saveLocalDraft("template", { editing: ui.editingTemplate, record: readTemplateRecord() });
}, 500);
function templateChanged() {
  ui.templateDirty = true;
  $("cancelTemplateEdit").classList.remove("hidden");
  saveTemplateDraft();
  scheduleDesignPreview();
}
TEMPLATE_INPUTS.forEach((id) => $(id).addEventListener("input", templateChanged));

let designSeq = 0;
async function renderDesignPreview() {
  const my = ++designSeq;
  const settings = store.settings();
  const snap = M.snapshotContent(readTemplateRecord(), settings);
  const ctx = M.buildRenderContext(sampleInvoice(M.todayISO, M.addDaysISO, M.monthLabel), snap, { sampleMode: true });
  const res = await renderTemplate(snap.layout, ctx, M.renderOptions(snap, settings));
  if (my !== designSeq) return;
  designPreview.show(res.ok ? res.html : messageHtml(`Template error — ${res.error}`));
}
const scheduleDesignPreview = debounce(renderDesignPreview, 250);

$("applyStarterBtn").addEventListener("click", async () => {
  const d = STARTER_DESIGNS.find((x) => x.id === $("t-starter").value);
  if (!d) return;
  const current = $("t-layout").value.trim();
  if (current && current !== d.layout.trim() && !(await confirmDialog("Replace the design?", `The design markup will be replaced with “${d.label}”. Your current markup in this form will be lost (saved templates and invoices are not affected).`, "Replace"))) return;
  $("t-layout").value = d.layout;
  templateChanged();
});

// ---------- custom fields (per template)
function renderCustomFieldList() {
  const list = $("customFieldList");
  if (!ui.formCustomFields.length) {
    list.innerHTML = '<div class="empty-state" style="padding:24px 10px;">No custom fields yet.</div>';
    return;
  }
  list.innerHTML = ui.formCustomFields
    .map((f) => `<div class="list-row"><div><div class="list-title">${esc(f.label)}</div>
      <div class="list-sub">${f.scope === "template" ? `Fixed: ${esc(f.value || "—")}` : "Filled in per invoice"} · key: <code>${esc(f.key)}</code></div></div>
      <div class="list-actions${ui.templateReadOnly ? " hidden" : ""}"><button class="icon-btn" data-act="edit" data-id="${esc(f.id)}" type="button">Edit</button>
      <button class="icon-btn danger" data-act="del" data-id="${esc(f.id)}" type="button">Remove</button></div></div>`)
    .join("");
}
$("customFieldList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".icon-btn");
  if (!btn) return;
  const f = ui.formCustomFields.find((x) => x.id === btn.dataset.id);
  if (!f) return;
  if (btn.dataset.act === "edit") return openCustomFieldEditor(f);
  if (await confirmDialog("Remove custom field?", `“${f.label}” will be removed from this template. Designs referencing custom.${f.key} will show it blank. Existing invoices keep their own copy.`, "Remove")) {
    ui.formCustomFields = ui.formCustomFields.filter((x) => x.id !== f.id);
    renderCustomFieldList();
    templateChanged();
  }
});
function openCustomFieldEditor(f) {
  ui.editingCustomFieldId = f ? f.id : null;
  $("cf-label").value = f ? f.label : "";
  $("cf-scope").value = f ? f.scope : "template";
  $("cf-value").value = f ? f.value || "" : "";
  $("cf-value-wrap").classList.toggle("hidden", $("cf-scope").value !== "template");
  $("customFieldEditor").classList.remove("hidden");
  $("cf-label").focus();
}
$("addCustomFieldBtn").addEventListener("click", () => openCustomFieldEditor(null));
$("cancelCustomFieldBtn").addEventListener("click", () => $("customFieldEditor").classList.add("hidden"));
$("cf-scope").addEventListener("change", (e) => $("cf-value-wrap").classList.toggle("hidden", e.target.value !== "template"));
$("saveCustomFieldBtn").addEventListener("click", () => {
  const label = $("cf-label").value.trim();
  if (!label) return toast("Give the field a label");
  const scope = $("cf-scope").value;
  const value = scope === "template" ? $("cf-value").value.trim() : "";
  if (ui.editingCustomFieldId) {
    Object.assign(ui.formCustomFields.find((x) => x.id === ui.editingCustomFieldId), { label, scope, value });
  } else {
    // Key derived from the label once and never changed, so designs keep working after a rename.
    const used = ui.formCustomFields.map((x) => x.key);
    let base = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "field";
    if (/^\d/.test(base)) base = `f_${base}`;
    let key = base;
    for (let n = 2; used.includes(key); n++) key = `${base}_${n}`;
    ui.formCustomFields.push({ id: M.newId("cf"), key, label, scope, value });
  }
  $("customFieldEditor").classList.add("hidden");
  renderCustomFieldList();
  templateChanged();
});

// ---------- save / list / delete
$("saveTemplateBtn").addEventListener("click", () => exclusive("template", () => saveTemplate(readTemplateRecord(), ui.editingTemplate ? ui.editingTemplate.baseVersion : null)));
$("cancelTemplateEdit").addEventListener("click", async () => {
  if (ui.templateDirty && !ui.templateReadOnly && !(await confirmDialog("Discard changes?", "Your unsaved changes to this template will be lost.", "Discard"))) return;
  clearLocalDraft("template");
  clearTemplateForm();
});

async function saveTemplate(record, baseVersion) {
  if (!record.label) return toast("Give this template a label");
  const btn = $("saveTemplateBtn");
  const status = $("templateSaveStatus");
  setBusy(btn, true);
  setStatus(status, "Saving to GitHub…");
  try {
    const res = await store.saveTemplate(record, baseVersion);
    clearLocalDraft("template");
    clearTemplateForm();
    setStatus(status, `${esc(record.label)} — ${commitHtml(res.commit)}`, "ok");
    toast("Template saved");
  } catch (e) {
    if (e.code === "CONFLICT") {
      setStatus(status, "Conflict — nothing was saved.", "err");
      const choice = await resolveConflict(e, "template", TEMPLATE_FIELDS, record);
      setBusy(btn, false);
      if (choice === "mine") return saveTemplate(record, e.details.current.version);
      if (choice === "recreate") return saveTemplate(record, null);
      if (choice === "theirs") {
        clearLocalDraft("template");
        fillTemplateForm(e.details.current);
        setStatus(status, "Loaded their version.");
      }
      return;
    }
    setStatus(status, esc(describeError(e)), "err");
  } finally {
    setBusy(btn, false);
  }
}

function renderTemplateList() {
  const list = $("templateList");
  const templates = store.templates();
  if (!templates.length) {
    list.innerHTML = '<div class="empty-state">No templates yet — add your first business identity above.</div>';
    return;
  }
  const counts = {};
  for (const i of store.invoices()) counts[i.templateId] = (counts[i.templateId] || 0) + 1;
  list.innerHTML = templates
    .map((t) => {
      const acts = store.canEdit(t) ? [["edit", "Edit"], ["del", "Delete", true]] : [["edit", "View"]];
      if (store.isAdmin()) acts.splice(1, 0, ["share", "Share…"]);
      return `<div class="list-row"><div><div class="list-title">${esc(t.label)}${ownershipHtml(t)}</div>
      <div class="list-sub">${esc(t.business?.name || "—")} · ${counts[t.id] || 0} invoice(s) · next number ${esc(store.suggestInvoiceNumber(t.id))}</div>
      <div class="list-meta">Updated ${esc(fmtWhen(t.updatedAt))} by ${esc(personName(t.updatedBy) || "—")}</div></div>
      <div class="list-actions">${acts.map(([a, label, danger]) => `<button class="icon-btn${danger ? " danger" : ""}" data-act="${a}" data-id="${esc(t.id)}" type="button">${label}</button>`).join("")}</div></div>`;
    })
    .join("");
}
$("templateList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".icon-btn");
  if (!btn) return;
  const t = store.template(btn.dataset.id);
  if (!t) return;
  if (btn.dataset.act === "share") return exclusive(`share-${t.id}`, () => shareDialog("template", t, `the ${t.label} template`));
  if (btn.dataset.act === "edit") {
    if (ui.templateDirty && !(await confirmDialog("Discard changes?", "You have unsaved changes in the template form.", "Discard"))) return;
    clearLocalDraft("template");
    fillTemplateForm(t);
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  if (!(await confirmDialog("Delete this template?", `Template “${t.label}” will be removed. Past invoices keep their own frozen copy of it, but you won't be able to pick it for new invoices.`))) return;
  await exclusive(`del-${t.id}`, async () => {
    try {
      await store.deleteTemplate(t.id, t.version);
      if (ui.editingTemplate && ui.editingTemplate.id === t.id) clearTemplateForm();
      toast("Template deleted");
    } catch (err) {
      toast(err.code === "CONFLICT" ? "Someone else changed this template — review it before deleting." : describeError(err));
    }
  });
});

// ================================================================ CUSTOMERS

const CUSTOMER_FIELDS = [["Name", (r) => r.name], ["Address", (r) => r.address], ["Email", (r) => r.email], ["Tax ID", (r) => r.taxid], ["Send invoices to", (r) => r.sendTo], ["CC", (r) => r.sendCc], ["WhatsApp", (r) => r.whatsapp]];
const CUSTOMER_INPUTS = ["cu-name", "cu-address", "cu-email", "cu-taxid", "cu-sendto", "cu-sendcc", "cu-whatsapp"];

function clearCustomerForm() {
  for (const id of CUSTOMER_INPUTS) $(id).value = "";
  ui.editingCustomer = null;
  ui.newCustomerId = M.newId("cus");
  $("customerFormTitle").textContent = "Add a customer";
  $("cancelCustomerEdit").classList.add("hidden");
  setCustomerReadOnly(false);
}
function setCustomerReadOnly(ro) {
  $("customerReadOnly").classList.toggle("hidden", !ro);
  for (const id of CUSTOMER_INPUTS) $(id).disabled = ro;
  $("saveCustomerBtn").classList.toggle("hidden", ro);
  $("cancelCustomerEdit").textContent = ro ? "Close" : "Cancel edit";
}
function fillCustomerForm(c) {
  $("cu-name").value = c.name || "";
  $("cu-address").value = c.address || "";
  $("cu-email").value = c.email || "";
  $("cu-taxid").value = c.taxid || "";
  $("cu-sendto").value = c.sendTo || "";
  $("cu-sendcc").value = c.sendCc || "";
  $("cu-whatsapp").value = c.whatsapp || "";
  ui.editingCustomer = { id: c.id, baseVersion: c.version };
  const ro = !store.canEdit(c);
  $("customerFormTitle").textContent = `${ro ? "View" : "Edit"} customer — ${c.name}`;
  $("cancelCustomerEdit").classList.remove("hidden");
  setCustomerReadOnly(ro);
  setStatus($("customerSaveStatus"), "");
}
$("cancelCustomerEdit").addEventListener("click", clearCustomerForm);
$("saveCustomerBtn").addEventListener("click", () =>
  exclusive("customer", () =>
    saveCustomer(
      {
        id: ui.editingCustomer ? ui.editingCustomer.id : ui.newCustomerId,
        name: $("cu-name").value.trim(),
        address: $("cu-address").value.trim(),
        email: $("cu-email").value.trim(),
        taxid: $("cu-taxid").value.trim(),
        sendTo: $("cu-sendto").value.trim(),
        sendCc: $("cu-sendcc").value.trim(),
        whatsapp: $("cu-whatsapp").value.trim(),
      },
      ui.editingCustomer ? ui.editingCustomer.baseVersion : null,
    ),
  ),
);

async function saveCustomer(record, baseVersion) {
  if (!record.name) return toast("Give the customer a name");
  const btn = $("saveCustomerBtn");
  const status = $("customerSaveStatus");
  setBusy(btn, true);
  setStatus(status, "Saving to GitHub…");
  try {
    const res = await store.saveCustomer(record, baseVersion);
    clearCustomerForm();
    setStatus(status, `${esc(record.name)} — ${commitHtml(res.commit)}`, "ok");
    toast("Customer saved");
  } catch (e) {
    if (e.code === "CONFLICT") {
      setStatus(status, "Conflict — nothing was saved.", "err");
      const choice = await resolveConflict(e, "customer", CUSTOMER_FIELDS, record);
      setBusy(btn, false);
      if (choice === "mine") return saveCustomer(record, e.details.current.version);
      if (choice === "recreate") return saveCustomer(record, null);
      if (choice === "theirs") fillCustomerForm(e.details.current);
      return;
    }
    setStatus(status, esc(describeError(e)), "err");
  } finally {
    setBusy(btn, false);
  }
}

function renderCustomerList() {
  const list = $("customerList");
  const customers = store.customers();
  if (!customers.length) {
    list.innerHTML = '<div class="empty-state">No customers yet — add one above, or save one from a one-off invoice.</div>';
    return;
  }
  const counts = {};
  for (const i of store.invoices()) if (i.customerId) counts[i.customerId] = (counts[i.customerId] || 0) + 1;
  list.innerHTML = customers
    .map((c) => {
      const acts = store.canEdit(c) ? [["edit", "Edit"], ["del", "Delete", true]] : [["edit", "View"]];
      if (store.isAdmin()) acts.splice(1, 0, ["share", "Share…"]);
      return `<div class="list-row"><div><div class="list-title">${esc(c.name)}${ownershipHtml(c)}</div>
      <div class="list-sub">${esc(c.taxid ? `GSTIN ${c.taxid}` : c.email || c.address || "—")} · ${counts[c.id] || 0} invoice(s)</div></div>
      <div class="list-actions">${acts.map(([a, label, danger]) => `<button class="icon-btn${danger ? " danger" : ""}" data-act="${a}" data-id="${esc(c.id)}" type="button">${label}</button>`).join("")}</div></div>`;
    })
    .join("");
}
$("customerList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".icon-btn");
  if (!btn) return;
  const c = store.customer(btn.dataset.id);
  if (!c) return;
  if (btn.dataset.act === "share") return exclusive(`share-${c.id}`, () => shareDialog("customer", c, c.name));
  if (btn.dataset.act === "edit") {
    fillCustomerForm(c);
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  if (!(await confirmDialog("Delete this customer?", `Customer “${c.name}” will be removed. Past invoices keep their own copy of the customer's details.`))) return;
  await exclusive(`del-${c.id}`, async () => {
    try {
      await store.deleteCustomer(c.id, c.version);
      if (ui.editingCustomer && ui.editingCustomer.id === c.id) clearCustomerForm();
      toast("Customer deleted");
    } catch (err) {
      toast(err.code === "CONFLICT" ? "Someone else changed this customer — review it before deleting." : describeError(err));
    }
  });
});

// ================================================================ NEW INVOICE — selection

const invoicePreview = createPreview($("invoicePreview"));
const INVOICE_FIELDS = [
  ["Number", (r) => r.number],
  ["Date", (r) => r.date],
  ["Billing period", (r) => r.period],
  ["Due date", (r) => r.duedate],
  ["Client", (r) => r.client?.name],
  ["Client address", (r) => r.client?.address],
  ["Client GSTIN", (r) => r.client?.taxid],
  ["Items", (r) => (r.items || []).map((i) => `${i.code ? `${i.code} ` : ""}${i.name} × ${i.qty} @ ${i.rate}${i.tax ? ` +${i.tax}%` : ""}`).join("\n")],
  ["Per-invoice fields", (r) => Object.entries(r.customValues || {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join("\n")],
  ["Notes", (r) => r.notes],
  ["Status", (r) => (r.deletedAt ? "Deleted" : "")],
];

function populateTemplatePicker() {
  const sel = $("pick-template");
  const prev = sel.value || ui.selection.templateId;
  const ts = store.templates();
  sel.innerHTML = ts.length ? ts.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join("") : '<option value="">No templates yet — add one in the Templates tab</option>';
  if (prev && ts.some((t) => t.id === prev)) sel.value = prev;
  ui.selection.templateId = sel.value || null;
}
function populateCustomerPicker() {
  const sel = $("pick-customer");
  const prev = sel.value || ui.selection.customerId;
  const cs = store.customers();
  sel.innerHTML = cs.length ? cs.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("") : '<option value="">No saved customers yet</option>';
  if (prev && cs.some((c) => c.id === prev)) sel.value = prev;
  ui.selection.customerId = sel.value || null;
  updateNextMonthAvailability();
}
$("pick-template").addEventListener("change", (e) => {
  ui.selection.templateId = e.target.value || null;
  updateNextMonthAvailability();
});
$("pick-customer").addEventListener("change", (e) => {
  ui.selection.customerId = e.target.value || null;
  updateNextMonthAvailability();
});
document.querySelectorAll(".mode-btn").forEach((btn) =>
  btn.addEventListener("click", () => {
    document.querySelectorAll(".mode-btn").forEach((b) => b.classList.toggle("active", b === btn));
    ui.selection.mode = btn.dataset.mode;
    $("existingCustomerBlock").classList.toggle("hidden", ui.selection.mode !== "existing");
    $("oneoffCustomerBlock").classList.toggle("hidden", ui.selection.mode !== "oneoff");
  }),
);

function findLastInvoice(templateId, customerId) {
  return store
    .invoices()
    .filter((i) => i.templateId === templateId && i.customerId === customerId)
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || "").localeCompare(a.createdAt || ""))[0] || null;
}
function updateNextMonthAvailability() {
  const btn = $("genNextMonthBtn");
  const note = $("nextMonthNote");
  const { templateId, customerId } = ui.selection;
  const last = templateId && customerId ? findLastInvoice(templateId, customerId) : null;
  btn.disabled = !last;
  note.classList.toggle("hidden", !!last);
  note.textContent = !templateId || !customerId ? "Pick a template and a customer first." : "No previous invoice for this customer under this template yet — create an ad hoc invoice first.";
}

const newItem = (tax) => ({ _key: `it${++itemKey}`, code: "", name: "", qty: 1, rate: 0, tax: tax || 0 });

function newDraft(tpl, client, customerId, date = M.todayISO()) {
  return {
    id: M.newId("inv"),
    baseVersion: null,
    originalNumber: null,
    templateId: tpl.id,
    customerId,
    saveCustomer: false,
    number: store.suggestInvoiceNumber(tpl.id),
    autoNumber: true, // the proposed number, not typed: the server may move it on
    date,
    period: M.monthLabel(date),
    duedate: M.addDaysISO(date, tpl.paymentTermsDays || 0),
    client,
    items: [newItem(tpl.defaultTaxRate)],
    customValues: {},
    notes: "",
    snapshotId: null,
    useCurrentTemplate: true,
    dirty: false,
  };
}
const clientOf = (c) => ({ name: c.name || "", address: c.address || "", email: c.email || "", taxid: c.taxid || "" });

async function startDraft(draft, label) {
  if (ui.draft && ui.draft.dirty && !(await confirmDialog("Replace the open invoice?", "The invoice you're editing has unsaved changes. Starting another one discards them.", "Discard and continue"))) return;
  ui.draft = draft;
  ui.draft.label = label;
  clearLocalDraft("invoice");
  switchView("invoice");
  openEditor();
  refineDraftNumber();
}

// The browser only sees some invoices, so the Worker (which sees the whole
// bill book) proposes the number; the local guess shows meanwhile.
async function refineDraftNumber() {
  const d = ui.draft;
  if (!d || !d.autoNumber || d.baseVersion != null || !M.isISODate(d.date)) return;
  try {
    const n = await store.nextInvoiceNumber(d.templateId, d.date);
    if (ui.draft === d && d.autoNumber && n && n !== d.number) {
      d.number = n;
      $("i-number").value = n;
      scheduleInvoicePreview();
    }
  } catch {
    /* keep the local guess; the number is checked again when saving */
  }
}

$("genAdhocBtn").addEventListener("click", () => {
  const tpl = store.template(ui.selection.templateId);
  const cust = store.customer(ui.selection.customerId);
  if (!tpl) return toast("Pick a template first");
  if (!cust) return toast("Pick a customer first");
  startDraft(newDraft(tpl, clientOf(cust), cust.id), `Ad hoc invoice for ${cust.name} — ${tpl.label}`);
});
$("genNextMonthBtn").addEventListener("click", () => {
  const tpl = store.template(ui.selection.templateId);
  const cust = store.customer(ui.selection.customerId);
  const last = tpl && cust ? findLastInvoice(tpl.id, cust.id) : null;
  if (!last) return;
  const date = M.addMonthISO(last.date);
  const d = newDraft(tpl, clientOf(cust), cust.id, date);
  d.items = structuredClone(last.items).map((it) => ({ ...it, _key: `it${++itemKey}` }));
  d.customValues = structuredClone(last.customValues || {});
  startDraft(d, `Next month for ${cust.name} — ${tpl.label} (${M.monthLabel(date)})`);
});
$("startOneoffBtn").addEventListener("click", () => {
  const tpl = store.template(ui.selection.templateId);
  if (!tpl) return toast("Pick a template first");
  const name = $("oo-name").value.trim();
  if (!name) return toast("Enter the customer's name");
  const d = newDraft(tpl, { name, address: $("oo-address").value.trim(), email: $("oo-email").value.trim(), taxid: $("oo-taxid").value.trim() }, null);
  d.saveCustomer = $("oo-save").checked;
  startDraft(d, `One-off invoice for ${name} — ${tpl.label}`);
});
$("changeSelectionBtn").addEventListener("click", async () => {
  if (ui.draft && ui.draft.dirty && !(await confirmDialog("Close this invoice?", "Your unsaved changes to this invoice will be discarded.", "Discard changes"))) return;
  ui.draft = null;
  clearLocalDraft("invoice");
  $("globalNotice").innerHTML = "";
  refreshSelectionUI();
});

function refreshSelectionUI() {
  populateTemplatePicker();
  populateCustomerPicker();
  const open = !!ui.draft;
  $("selectionCard").classList.toggle("hidden", open);
  $("contextBanner").classList.toggle("hidden", !open);
  $("editorSection").classList.toggle("hidden", !open);
  if (open) {
    $("contextLabel").textContent = ui.draft.label || "";
    renderSnapshotNote();
  }
  applyMobilePreview();
}

// ================================================================ NEW INVOICE — editor

function openEditor() {
  setStatus($("invoiceSaveStatus"), "");
  refreshSelectionUI();
  renderInvoiceForm();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// The template state this invoice renders with: its frozen snapshot, or the
// live template for new invoices / after "Update to current template".
function draftSnapshot() {
  const d = ui.draft;
  if (!d.useCurrentTemplate && d.snapshotId) {
    const s = store.snapshotOf({ id: d.id, snapshotId: d.snapshotId });
    if (s) return s;
  }
  const t = store.template(d.templateId);
  return t ? M.snapshotContent(t, store.settings()) : null;
}

function renderInvoiceForm() {
  const d = ui.draft;
  $("i-number").value = d.number;
  $("i-date").value = d.date;
  $("i-period").value = d.period;
  $("i-duedate").value = d.duedate;
  $("c-name").value = d.client.name;
  $("c-address").value = d.client.address;
  $("c-email").value = d.client.email;
  $("c-taxid").value = d.client.taxid;
  $("i-notes").value = d.notes;
  renderInvoiceCustomFields();
  renderItemRows();
  renderSnapshotNote();
  renderInvoicePreview();
  applyEditorReadOnly();
}

// Invoices shared with you are view-only (print, download, duplicate).
function applyEditorReadOnly() {
  const ro = !!(ui.draft && ui.draft.readOnly);
  document.querySelectorAll("#editorSection .form-col input, #editorSection .form-col textarea").forEach((el) => (el.disabled = ro));
  document.querySelectorAll("#editorSection .del-row").forEach((b) => b.classList.toggle("hidden", ro));
  $("addItem").classList.toggle("hidden", ro);
  $("saveInvoice").classList.toggle("hidden", ro);
  $("duplicateOpenInvoice").classList.toggle("hidden", !ro);
}
$("duplicateOpenInvoice").addEventListener("click", () => {
  const rec = ui.draft && store.invoice(ui.draft.id);
  if (rec) duplicateInvoice(rec);
});

function renderInvoiceCustomFields() {
  const snap = draftSnapshot();
  const fields = ((snap && snap.customFields) || []).filter((f) => f.scope === "invoice");
  const grid = $("invoiceCustomFieldsGrid");
  $("invoiceCustomFieldsCard").classList.toggle("hidden", !fields.length);
  grid.innerHTML = fields
    .map((f) => `<div class="field full"><label>${esc(f.label)}</label><input type="text" class="cf-input" data-key="${esc(f.key)}" value="${esc(ui.draft.customValues[f.key] || "")}"></div>`)
    .join("");
}
$("invoiceCustomFieldsGrid").addEventListener("input", (e) => {
  if (!e.target.classList.contains("cf-input")) return;
  ui.draft.customValues[e.target.dataset.key] = e.target.value;
  draftChanged();
});

function renderSnapshotNote() {
  const d = ui.draft;
  const box = $("snapshotNote");
  if (!d) return (box.innerHTML = "");
  if (d.readOnly) {
    box.innerHTML = "Shared with you: you can view, print and download it, or duplicate it to make your own invoice.";
    return;
  }
  const t = store.template(d.templateId);
  if (d.baseVersion == null || !d.snapshotId) {
    box.innerHTML = t ? `When you save, ${esc(t.label)}'s current details and design are frozen into this invoice, so later template changes won't alter it.` : "This invoice's template no longer exists.";
    return;
  }
  const snap = store.snapshotOf({ id: d.id, snapshotId: d.snapshotId });
  if (d.useCurrentTemplate) {
    box.innerHTML = `Will switch to ${esc(t ? t.label : "the template")}'s current details and design when you save. <button class="btn-text" id="undoSnapshotBtn" type="button">Undo</button>`;
    $("undoSnapshotBtn").addEventListener("click", () => {
      d.useCurrentTemplate = false;
      renderInvoiceCustomFields();
      renderSnapshotNote();
      draftChanged();
    });
    return;
  }
  const label = snap ? snap.label : "its template";
  const when = snap && snap.capturedAt ? ` as it was on ${esc(fmtDate(snap.capturedAt.slice(0, 10)))}` : "";
  let html = `Uses ${esc(label)}${when}.`;
  if (!t) html += " That template has since been deleted; this invoice keeps its frozen copy.";
  else if (snap) {
    const { capturedAt, ...frozen } = snap;
    if (M.canonicalJSON(frozen) !== M.canonicalJSON(M.snapshotContent(t, store.settings()))) {
      html += ` The template has changed since. <button class="btn-text" id="useCurrentBtn" type="button">Update to current template</button>`;
    }
  }
  box.innerHTML = html;
  const btn = $("useCurrentBtn");
  if (btn) {
    btn.addEventListener("click", () => {
      d.useCurrentTemplate = true;
      renderInvoiceCustomFields();
      renderSnapshotNote();
      draftChanged();
    });
  }
}

function renderItemRows() {
  const body = $("itemsBody");
  body.innerHTML = "";
  const snap = draftSnapshot();
  for (const item of ui.draft.items) {
    if (!item._key) item._key = `it${++itemKey}`;
    const tr = document.createElement("tr");
    tr.dataset.key = item._key;
    tr.innerHTML = `<td class="col-code"><input type="text" class="f-code" placeholder="Code" aria-label="Code" value="${esc(item.code || "")}"></td>
      <td><input type="text" class="f-name" placeholder="Item or service" aria-label="Description" value="${esc(item.name || "")}"></td>
      <td class="col-qty"><input type="number" class="f-qty num" min="0" step="any" aria-label="Quantity" value="${esc(item.qty)}"></td>
      <td class="col-rate"><input type="number" class="f-rate num" min="0" step="0.01" aria-label="Price" value="${esc(item.rate)}"></td>
      <td class="col-tax"><input type="number" class="f-tax num" min="0" step="0.5" aria-label="Tax percent" value="${esc(item.tax)}"></td>
      <td class="col-amt"><span class="row-amt num">${esc(money((Number(item.qty) || 0) * (Number(item.rate) || 0), snap ? snap.currency : "₹"))}</span></td>
      <td class="col-del"><button class="del-row${ui.draft.readOnly ? " hidden" : ""}" type="button" title="Remove item" aria-label="Remove item">&times;</button></td>`;
    body.appendChild(tr);
  }
}
$("itemsBody").addEventListener("input", (e) => {
  const tr = e.target.closest("tr");
  const item = tr && ui.draft.items.find((i) => i._key === tr.dataset.key);
  if (!item) return;
  const cls = e.target.className;
  if (cls.includes("f-code")) item.code = e.target.value;
  else if (cls.includes("f-name")) item.name = e.target.value;
  else if (cls.includes("f-qty")) item.qty = parseFloat(e.target.value) || 0;
  else if (cls.includes("f-rate")) item.rate = parseFloat(e.target.value) || 0;
  else if (cls.includes("f-tax")) item.tax = parseFloat(e.target.value) || 0;
  const snap = draftSnapshot();
  tr.querySelector(".row-amt").textContent = money((item.qty || 0) * (item.rate || 0), snap ? snap.currency : "₹");
  draftChanged();
});
$("itemsBody").addEventListener("click", (e) => {
  if (!e.target.closest(".del-row")) return;
  const key = e.target.closest("tr").dataset.key;
  ui.draft.items = ui.draft.items.filter((i) => i._key !== key);
  const tpl = store.template(ui.draft.templateId);
  if (!ui.draft.items.length) ui.draft.items.push(newItem(tpl ? tpl.defaultTaxRate : 0));
  renderItemRows();
  draftChanged();
});
$("addItem").addEventListener("click", () => {
  const tpl = store.template(ui.draft.templateId);
  ui.draft.items.push(newItem(tpl ? tpl.defaultTaxRate : 0));
  renderItemRows();
  draftChanged();
  const rows = $("itemsBody").querySelectorAll(".f-name");
  rows[rows.length - 1].focus();
});

for (const [id, key] of [["i-number", "number"], ["i-period", "period"], ["i-duedate", "duedate"], ["i-notes", "notes"]]) {
  $(id).addEventListener("input", (e) => {
    ui.draft[key] = e.target.value;
    if (id === "i-number") ui.draft.autoNumber = false; // typed by the user: never changed silently
    draftChanged();
  });
}
for (const id of ["c-name", "c-address", "c-email", "c-taxid"]) {
  $(id).addEventListener("input", (e) => {
    ui.draft.client[id.slice(2)] = e.target.value;
    draftChanged();
  });
}
$("i-date").addEventListener("input", (e) => {
  ui.draft.date = e.target.value;
  if (M.isISODate(e.target.value)) {
    const tpl = store.template(ui.draft.templateId);
    ui.draft.duedate = M.addDaysISO(e.target.value, tpl ? tpl.paymentTermsDays : 0);
    $("i-duedate").value = ui.draft.duedate;
    refineDraftNumber();
  }
  draftChanged();
});

const persistInvoiceDraft = debounce(() => {
  if (ui.draft && ui.draft.dirty) saveLocalDraft("invoice", ui.draft);
}, 400);
function draftChanged() {
  ui.draft.dirty = true;
  setStatus($("invoiceSaveStatus"), "Unsaved changes — a draft is kept on this device until you save.");
  persistInvoiceDraft();
  scheduleInvoicePreview();
}

let previewSeq = 0;
async function renderInvoiceHtml() {
  const d = ui.draft;
  const snap = draftSnapshot();
  if (!snap) return { ok: false, error: "This invoice's template no longer exists." };
  const ctx = M.buildRenderContext(d, snap);
  return renderTemplate(snap.layout, ctx, M.renderOptions(snap, store.settings()));
}
async function renderInvoicePreview() {
  if (!ui.draft) return;
  const my = ++previewSeq;
  const res = await renderInvoiceHtml();
  if (my !== previewSeq) return;
  ui.lastInvoiceHtml = res.ok ? res.html : null;
  invoicePreview.show(res.ok ? res.html : messageHtml(`Template error — ${res.error}`));
}
const scheduleInvoicePreview = debounce(renderInvoicePreview, 200);

function draftRecord() {
  const d = ui.draft;
  return {
    id: d.id,
    number: d.number.trim(),
    templateId: d.templateId,
    snapshotId: d.snapshotId || undefined,
    customerId: d.customerId || null,
    date: d.date,
    period: d.period,
    duedate: d.duedate,
    client: { ...d.client },
    items: d.items.map(({ _key, ...it }) => it),
    customValues: { ...d.customValues },
    notes: d.notes,
  };
}

$("saveInvoice").addEventListener("click", () => exclusive("invoice", saveInvoiceFlow));

async function saveInvoiceFlow() {
  const d = ui.draft;
  if (!d) return;
  const status = $("invoiceSaveStatus");
  if (!d.client.name.trim() || !d.items.some((it) => String(it.name || "").trim())) return setStatus(status, "Add a client name and at least one item first.", "err");
  if (!d.number.trim()) return setStatus(status, "Enter an invoice number.", "err");
  if (!M.isISODate(d.date)) return setStatus(status, "Enter a valid invoice date.", "err");
  const record = draftRecord();
  const numberChanged = d.baseVersion == null || M.normalizeNumber(d.number) !== M.normalizeNumber(d.originalNumber);
  if (numberChanged) {
    const other = store.numberClashElsewhere(record);
    if (other && !(await confirmDialog("Invoice number already used", `Number ${record.number} was already used on ${fmtDate(other.date)} for ${other.client?.name || "another customer"} (${templateLabelOf(other)}, in another financial year). Save anyway?`, "Save anyway"))) return;
  }
  const btn = $("saveInvoice");
  setBusy(btn, true);
  setStatus(status, "Saving to GitHub…");
  try {
    if (d.saveCustomer && !d.customerId) {
      d.pendingCustomerId = d.pendingCustomerId || M.newId("cus");
      await store.saveCustomer({ id: d.pendingCustomerId, ...clientOf(d.client) }, null);
      d.customerId = d.pendingCustomerId;
      d.saveCustomer = false;
      record.customerId = d.customerId;
    }
    const res = await store.saveInvoice({ record, baseVersion: d.baseVersion, useCurrentTemplate: d.useCurrentTemplate || d.baseVersion == null, autoNumber: d.autoNumber });
    Object.assign(d, { baseVersion: res.record.version, originalNumber: res.record.number, number: res.record.number, snapshotId: res.record.snapshotId, useCurrentTemplate: false, autoNumber: false, dirty: false });
    clearLocalDraft("invoice");
    $("globalNotice").innerHTML = "";
    d.label = `Invoice ${res.record.number} — ${res.record.client.name}`;
    refreshSelectionUI();
    $("i-number").value = res.record.number;
    const moved = res.renumbered ? ` Number ${esc(res.renumbered.from)} was taken a moment ago, so it was saved as <b>${esc(res.renumbered.to)}</b>.` : "";
    setStatus(status, `Invoice ${esc(res.record.number)} — ${commitHtml(res.commit)}${moved}`, "ok");
    toast(res.renumbered ? `Saved as ${res.record.number} (${res.renumbered.from} was just taken)` : `Invoice ${res.record.number} saved`);
    if (res.renumbered) renderInvoicePreview();
  } catch (e) {
    if (e.code === "NUMBER_TAKEN") {
      const clash = e.details.clash || {};
      const next = e.details.next || store.suggestInvoiceNumber(d.templateId);
      setStatus(status, "That number is taken — nothing was saved.", "err");
      const usedBy = clash.hidden || !clash.id
        ? "another invoice in this bill book"
        : `the ${esc(templateLabelOf(clash))} invoice for <b>${esc(clash.client?.name || "another customer")}</b> dated ${esc(fmtDate(clash.date))}${clash.createdBy ? ` (saved by ${esc(personName(clash.createdBy))})` : ""}`;
      const v = await dialog({
        title: "Invoice number already used",
        bodyHtml: `<p>Number <b>${esc(record.number)}</b> is already used by ${usedBy}. Nothing was saved and your invoice is still open.</p>`,
        actions: next ? [{ label: "Edit number", value: "edit" }, { label: `Use ${next}`, kind: "primary", value: "next" }] : [{ label: "Edit number", kind: "primary", value: "edit" }],
      });
      if (v === "next") {
        d.number = next;
        $("i-number").value = next;
        draftChanged();
        setBusy(btn, false);
        return await saveInvoiceFlow();
      }
      $("i-number").focus();
      return;
    }
    if (e.code === "CONFLICT") {
      setStatus(status, "Conflict — nothing was saved.", "err");
      const choice = await resolveConflict(e, "invoice", INVOICE_FIELDS, record);
      setBusy(btn, false);
      if (choice === "mine" || choice === "recreate") {
        d.baseVersion = choice === "mine" ? e.details.current.version : null;
        if (choice === "recreate") d.useCurrentTemplate = true;
        return await saveInvoiceFlow();
      }
      if (choice === "theirs") {
        loadInvoiceIntoEditor(e.details.current);
        setStatus(status, "Loaded their version.");
      }
      return;
    }
    setStatus(status, esc(describeError(e)), "err");
  } finally {
    setBusy(btn, false);
  }
}

function loadInvoiceIntoEditor(rec, label) {
  const d = structuredClone(rec);
  ui.draft = {
    ...d,
    baseVersion: rec.version,
    originalNumber: rec.number,
    items: (d.items || []).map((it) => ({ ...it, _key: `it${++itemKey}` })),
    customValues: d.customValues || {},
    client: { name: "", address: "", email: "", taxid: "", ...d.client },
    useCurrentTemplate: false,
    autoNumber: false,
    readOnly: !store.canEdit(rec),
    saveCustomer: false,
    dirty: false,
    label: label || `Invoice ${rec.number} — ${rec.client?.name || ""}${store.canEdit(rec) ? "" : " (shared with you)"}`,
  };
  clearLocalDraft("invoice");
  $("globalNotice").innerHTML = "";
  switchView("invoice");
  openEditor();
}

// ---------- PDF / print (generated on this device; never uploaded)
async function exportHtml() {
  const res = await renderInvoiceHtml();
  if (!res.ok) {
    toast("Fix the template error before exporting");
    return null;
  }
  return res.html;
}
$("downloadPdf").addEventListener("click", () =>
  exclusive("pdf", async () => {
    const btn = $("downloadPdf");
    const html = await exportHtml();
    if (!html) return;
    setBusy(btn, true, "Preparing…");
    try {
      await downloadPdf(html, ui.draft.number || "invoice");
      toast("PDF downloaded");
    } catch (e) {
      console.error(e);
      toast("Could not generate the PDF — use Print → Save as PDF instead");
    } finally {
      setBusy(btn, false);
    }
  }),
);
$("printInvoice").addEventListener("click", () =>
  exclusive("print", async () => {
    const html = await exportHtml();
    if (!html) return;
    try {
      await printInvoice(html);
    } catch (e) {
      console.error(e);
      toast("Printing failed — try Download PDF instead");
    }
  }),
);

// ---------- mobile preview toggle
function applyMobilePreview() {
  const isMobile = window.innerWidth < 900;
  const open = !!ui.draft;
  $("mobilePreviewToggle").classList.toggle("hidden", !(isMobile && open));
  $("previewCol").classList.toggle("hidden", isMobile && !ui.previewVisible);
  if (!isMobile || ui.previewVisible) invoicePreview.refit();
}
$("mobilePreviewToggle").addEventListener("click", () => {
  ui.previewVisible = !ui.previewVisible;
  $("mobilePreviewToggle").textContent = ui.previewVisible ? "Hide preview" : "Show preview";
  applyMobilePreview();
});
window.addEventListener("resize", debounce(applyMobilePreview, 150));

// ================================================================ HISTORY

function populateHistoryFilter() {
  const sel = $("historyTemplate");
  const prev = sel.value;
  const labels = new Map(store.templates().map((t) => [t.id, t.label]));
  for (const inv of store.invoices({ all: true })) {
    if (!labels.has(inv.templateId)) labels.set(inv.templateId, (store.snapshotOf(inv) || {}).label || "Deleted template");
  }
  sel.innerHTML = `<option value="">All templates</option>${[...labels].map(([id, l]) => `<option value="${esc(id)}">${esc(l)}</option>`).join("")}`;
  if ([...labels.keys()].includes(prev)) sel.value = prev;
  if (store.isAdmin()) {
    const own = $("historyOwner");
    const was = own.value;
    const people = new Map(ui.users.map((u) => [u.id, u.name]));
    for (const inv of store.invoices({ all: true })) {
      const o = store.ownerOf(inv);
      if (o && !people.has(o)) people.set(o, o);
    }
    own.innerHTML = `<option value="">Everyone's invoices</option>${[...people].map(([id, n]) => `<option value="${esc(id)}">${esc(id === store.user.id ? "My invoices" : n)}</option>`).join("")}`;
    if (people.has(was)) own.value = was;
  }
}
for (const id of ["historySearch", "historyTemplate", "historyOwner", "historySort", "historyPeriod", "historyFrom", "historyTo", "historyMin", "historyMax"]) {
  $(id).addEventListener("input", () => renderHistory());
}
$("historyClear").addEventListener("click", () => {
  for (const id of ["historySearch", "historyTemplate", "historyOwner", "historyFrom", "historyTo", "historyMin", "historyMax"]) $(id).value = "";
  $("historyPeriod").value = "all";
  renderHistory();
});

const currencyOfInvoice = (inv) => (store.snapshotOf(inv) || {}).currency ?? "₹";
const grandOf = (r) => (r.totals ? r.totals.grand : M.computeTotals(M.cleanItems(r.items)).grand);

function historyFilter() {
  const period = $("historyPeriod").value;
  const custom = period === "custom";
  $("historyFrom").classList.toggle("hidden", !custom);
  $("historyTo").classList.toggle("hidden", !custom);
  const range = custom ? { from: $("historyFrom").value, to: $("historyTo").value } : M.periodRange(period, M.todayISO(), store.settings().fiscalYearStartMonth) || {};
  return {
    query: $("historySearch").value,
    templateId: $("historyTemplate").value,
    from: range.from || "",
    to: range.to || "",
    minAmount: $("historyMin").value,
    maxAmount: $("historyMax").value,
  };
}

function invoiceRow(r, actions) {
  const snap = store.snapshotOf(r) || {};
  const tplLabel = (store.template(r.templateId) || {}).label || snap.label || "Deleted template";
  const deleted = r.deletedAt ? ` · deleted ${esc(fmtDate(r.deletedAt.slice(0, 10)))} by ${esc(personName(r.deletedBy) || "—")}` : "";
  return `<div class="list-row"><div><div class="list-title">${esc(r.client?.name || "—")}${ownershipHtml(r)}</div>
    <div class="list-sub">${esc(r.number)} · ${esc(tplLabel)} · ${esc(fmtDate(r.date))} · ${esc(money(r.totals ? r.totals.grand : 0, snap.currency))}${deleted}${r.deletedAt ? "" : sentHtml(r)}</div>
    <div class="list-meta">Saved ${esc(fmtWhen(r.updatedAt))} by ${esc(personName(r.updatedBy) || "—")}</div></div>
    <div class="list-actions">${actions.map(([act, label, danger]) => `<button class="icon-btn${danger ? " danger" : ""}" data-act="${act}" data-id="${esc(r.id)}" type="button">${label}</button>`).join("")}</div></div>`;
}

function rowActions(r, deleted) {
  if (!store.canEdit(r)) return [["open", "View"], ["send", "Send…"], ["dup", "Duplicate"]];
  const acts = deleted ? [["restore", "Restore"], ["purge", "Delete forever", true]] : [["open", "Open"], ["send", "Send…"], ["dup", "Duplicate"], ["del", "Delete", true]];
  if (store.isAdmin() && !deleted) acts.splice(3, 0, ["share", "Share…"]);
  return acts;
}

function sentHtml(r) {
  const sends = r.sends || [];
  const s = sends.at(-1);
  if (!s) return "";
  const how = s.channel === "email" ? "emailed" : "sent on WhatsApp";
  const more = sends.length > 1 ? ` (sent ${sends.length}× in all)` : "";
  const list = sends
    .slice(-10)
    .map((x) => `${fmtWhen(x.at)} · ${x.channel === "email" ? `email to ${(x.to || []).join(", ")}` : `WhatsApp${(x.to || []).length ? ` to ${x.to[0]}` : ""}`} · by ${personName(x.by)}`)
    .join("\n");
  return ` · <span class="badge ok" title="${esc(list)}">${how} ${esc(fmtDate(String(s.at).slice(0, 10)))}${more}</span>`;
}

function renderHistory() {
  const filter = historyFilter();
  const sort = $("historySort").value;
  const num = (s) => parseInt(String(s).replace(/\D+/g, ""), 10) || 0;
  const sorters = {
    date: (a, b) => (b.date || "").localeCompare(a.date || "") || num(b.number) - num(a.number),
    number: (a, b) => num(b.number) - num(a.number) || (b.date || "").localeCompare(a.date || ""),
    amount: (a, b) => grandOf(b) - grandOf(a) || (b.date || "").localeCompare(a.date || ""),
    updated: (a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""),
  };
  const owner = $("historyOwner").value;
  const mine = (r) => !owner || store.ownerOf(r) === owner;
  const active = M.filterInvoices(store.invoices().filter(mine), filter).sort(sorters[sort] || sorters.date);
  ui.history = { filter, summary: M.summarizeInvoices(active, currencyOfInvoice) };
  renderHistorySummary();
  $("historyList").innerHTML = active.length
    ? active.map((r) => invoiceRow(r, rowActions(r, false))).join("")
    : `<div class="empty-state">${store.invoices().length ? "No invoices match." : "No invoices saved yet."}</div>`;
  const deleted = store.invoices({ deleted: true }).filter((r) => mine(r) && store.canEdit(r)).sort((a, b) => (b.deletedAt || "").localeCompare(a.deletedAt || ""));
  $("deletedCard").classList.toggle("hidden", !deleted.length);
  $("deletedList").innerHTML = deleted.map((r) => invoiceRow(r, rowActions(r, true))).join("");
}

// Totals line, monthly/rate summary and CSV exports for the invoices shown.
function renderHistorySummary() {
  const s = ui.history.summary;
  const box = $("historySummary");
  const report = $("historyReport");
  if (!s.count) {
    box.innerHTML = "";
    report.classList.add("hidden");
    return;
  }
  const mixed = s.currencies.length > 1;
  const cur = mixed ? "" : s.currencies[0];
  const m = (v) => esc(money(v, cur));
  box.innerHTML = `<div class="history-totals"><b>${s.count} invoice${s.count === 1 ? "" : "s"}</b> · Taxable ${m(s.subtotal)} · Tax ${m(s.tax)} · <b>Total ${m(s.grand)}</b>${
    mixed ? ` <span class="badge">mixed currencies, filter by template</span>` : ""
  }</div>
    <div class="list-actions">
      <button class="icon-btn" data-report="toggle" type="button" aria-expanded="${ui.reportOpen ? "true" : "false"}">${ui.reportOpen ? "Hide summary" : "Monthly summary"}</button>
      <button class="icon-btn" data-report="csv-invoices" type="button">Invoices CSV</button>
      <button class="icon-btn" data-report="csv-months" type="button">Monthly CSV</button>
    </div>`;
  report.classList.toggle("hidden", !ui.reportOpen);
  if (!ui.reportOpen) return;
  const row = (cells, cls = "") => `<tr${cls ? ` class="${cls}"` : ""}>${cells.map((c, i) => `<td${i ? ' class="num"' : ""}>${c}</td>`).join("")}</tr>`;
  report.innerHTML = `<table class="report-table">
      <thead><tr><th>Month</th><th class="num">Invoices</th><th class="num">Taxable</th><th class="num">Tax</th><th class="num">Total</th></tr></thead>
      <tbody>${s.months.map((mo) => row([esc(mo.label), mo.count, m(mo.subtotal), m(mo.tax), m(mo.grand)])).join("")}
      ${row(["Total", s.count, m(s.subtotal), m(s.tax), m(s.grand)], "total")}</tbody>
    </table>
    <table class="report-table">
      <thead><tr><th>Tax rate</th><th class="num">Taxable</th><th class="num">Tax</th></tr></thead>
      <tbody>${s.rates.map((r) => row([`${esc(String(r.rate))}%`, m(r.taxable), m(r.tax)])).join("")}</tbody>
    </table>
    <p class="section-hint">Tax is the tax entered on the items (not split into CGST/SGST/IGST). Deleted invoices aren't included.</p>`;
}

function downloadCsv(filename, csv) {
  // The byte-order mark lets Excel open ₹ and non-English names correctly.
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

$("historySummary").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-report]");
  if (!btn || !ui.history) return;
  const { filter, summary } = ui.history;
  const span = filter.from || filter.to ? `${filter.from || "start"}_to_${filter.to || M.todayISO()}` : "all-dates";
  if (btn.dataset.report === "toggle") {
    ui.reportOpen = !ui.reportOpen;
    renderHistorySummary();
  } else if (btn.dataset.report === "csv-invoices") {
    downloadCsv(`ledger-invoices_${span}.csv`, M.invoicesCsv(summary, { templateLabelOf, dateFormat: store.settings().dateFormat }));
  } else if (btn.dataset.report === "csv-months") {
    downloadCsv(`ledger-monthly_${span}.csv`, M.monthlyCsv(summary));
  }
});

// A new invoice of your own, copied from an existing one.
async function duplicateInvoice(rec) {
  const tpl = store.template(rec.templateId);
  if (!tpl) return toast("That invoice's template isn't available — can't duplicate it");
  // Only link the customer if this person can use it.
  const customerId = rec.customerId && store.customer(rec.customerId) ? rec.customerId : null;
  const d = newDraft(tpl, { name: "", address: "", email: "", taxid: "", ...structuredClone(rec.client) }, customerId, rec.date);
  Object.assign(d, { period: rec.period, duedate: rec.duedate, notes: rec.notes || "", customValues: structuredClone(rec.customValues || {}) });
  d.items = structuredClone(rec.items).map((it) => ({ ...it, _key: `it${++itemKey}` }));
  d.dirty = true;
  await startDraft(d, `${tpl.label} → ${rec.client?.name || ""} (duplicate of ${rec.number})`);
  toast(`Duplicated as ${d.number} — remember to save it`);
}

async function historyAction(act, id) {
  const rec = store.invoice(id);
  if (!rec) return;
  if (act === "open") {
    if (ui.draft && ui.draft.dirty && !(await confirmDialog("Replace the open invoice?", "The invoice you're editing has unsaved changes. Opening another one discards them.", "Discard and open"))) return;
    loadInvoiceIntoEditor(rec);
    return;
  }
  if (act === "dup") return duplicateInvoice(rec);
  if (act === "share") return shareDialog("invoice", rec, `invoice ${rec.number}`);
  if (act === "send") return openSendDialog(rec);
  const verbs = {
    del: ["Move to Recently deleted?", `Invoice ${rec.number} for ${rec.client?.name} will be moved to “Recently deleted”. You can restore it any time.`, "Delete"],
    purge: ["Delete permanently?", `Invoice ${rec.number} will be removed from the app. It stays recoverable from the GitHub history, but its number can then be reused.`, "Delete forever"],
  };
  if (verbs[act] && !(await confirmDialog(...verbs[act]))) return;
  const run = { del: store.deleteInvoice, restore: store.restoreInvoice, purge: store.purgeInvoice }[act];
  setPill("saving");
  try {
    await run(id, rec.version);
    toast({ del: "Moved to Recently deleted", restore: `Restored ${rec.number}`, purge: "Permanently deleted" }[act]);
    if (act !== "restore" && ui.draft && ui.draft.id === id) {
      ui.draft = null;
      refreshSelectionUI();
    }
  } catch (e) {
    toast(e.code === "CONFLICT" ? `${(e.details.current || {}).updatedBy || "Someone"} changed this invoice just now — the list is refreshed, check it and try again.` : describeError(e));
  }
}
for (const listId of ["historyList", "deletedList"]) {
  $(listId).addEventListener("click", (e) => {
    const btn = e.target.closest(".icon-btn");
    if (btn) exclusive(`hist-${btn.dataset.id}`, () => historyAction(btn.dataset.act, btn.dataset.id));
  });
}

// ================================================================ SETTINGS: account + people

function renderSettings() {
  const u = store.user;
  if (!u) return;
  $("accountInfo").innerHTML = `Signed in as <b>${esc(u.name)}</b> (username <code>${esc(u.id)}</code>)${store.isAdmin() ? " · <b>Admin</b>" : ""}.`;
  $("pw-username").value = u.id;
  $("passwordBlock").classList.toggle("hidden", store.bootstrap);
  $("passwordManaged").classList.toggle("hidden", !store.bootstrap);
  $("usersCard").classList.toggle("hidden", !store.isAdmin());
  renderSecurity();
  renderConnections();
  if (store.isAdmin()) renderUserList();
}

// ---------------------------------------------------------------- connections

function connectionSub(c) {
  if (c.type === "whatsapp") return `WhatsApp${c.whatsapp && c.whatsapp.note ? ` · ${esc(c.whatsapp.note)}` : ""}`;
  const pw = c.secretSet ? "app password saved" : '<span class="badge danger">no app password yet</span>';
  return `Email · ${esc((c.email || {}).address || "")}${c.email && c.email.fromName ? ` as “${esc(c.email.fromName)}”` : ""} · ${pw}`;
}

function renderConnections() {
  const list = store.connections();
  $("connectionList").innerHTML = list.length
    ? list
        .map((c) => {
          const acts = [];
          if (store.canEdit(c)) acts.push(["edit", "Edit"]);
          if (c.type === "email") acts.push(["test", "Send test email"]);
          if (store.isAdmin()) acts.push(["share", "Share…"]);
          if (store.canEdit(c)) acts.push(["del", "Delete", true]);
          return `<div class="list-row"><div><div class="list-title">${esc(c.name)}${ownershipHtml(c)}</div><div class="list-sub">${connectionSub(c)}</div></div>
            <div class="list-actions">${acts.map(([a, label, danger]) => `<button class="icon-btn${danger ? " danger" : ""}" data-act="${a}" data-id="${esc(c.id)}" type="button">${label}</button>`).join("")}</div></div>`;
        })
        .join("")
    : '<p class="section-hint">No connections yet.</p>';
}

function connTypeChanged() {
  const email = $("cn-type").value === "email";
  document.querySelectorAll("#connectionsCard .cn-email").forEach((el) => el.classList.toggle("hidden", !email));
  document.querySelectorAll("#connectionsCard .cn-whatsapp").forEach((el) => el.classList.toggle("hidden", email));
}
$("cn-type").addEventListener("change", connTypeChanged);

function clearConnectionForm() {
  ui.editingConnection = null;
  for (const id of ["cn-name", "cn-address", "cn-fromname", "cn-replyto", "cn-secret", "cn-note"]) $(id).value = "";
  $("cn-type").value = "email";
  $("cn-type").disabled = false;
  $("cn-secret").placeholder = "16 letters from Google";
  $("connFormTitle").textContent = "Add a connection";
  $("cancelConnBtn").classList.add("hidden");
  connTypeChanged();
}

function fillConnectionForm(c) {
  ui.editingConnection = { id: c.id, baseVersion: c.version };
  $("cn-type").value = c.type;
  $("cn-type").disabled = true;
  $("cn-name").value = c.name || "";
  $("cn-address").value = (c.email || {}).address || "";
  $("cn-fromname").value = (c.email || {}).fromName || "";
  $("cn-replyto").value = (c.email || {}).replyTo || "";
  $("cn-note").value = (c.whatsapp || {}).note || "";
  $("cn-secret").value = "";
  $("cn-secret").placeholder = c.secretSet ? "Saved. Leave empty to keep it" : "16 letters from Google";
  $("connFormTitle").textContent = `Edit connection — ${c.name}`;
  $("cancelConnBtn").classList.remove("hidden");
  connTypeChanged();
  $("cn-name").focus();
}
$("cancelConnBtn").addEventListener("click", clearConnectionForm);

$("saveConnBtn").addEventListener("click", () =>
  exclusive("connection", async () => {
    const status = $("connStatus");
    const type = $("cn-type").value;
    const record = {
      id: ui.editingConnection ? ui.editingConnection.id : M.newId("con"),
      type,
      name: $("cn-name").value.trim(),
      ...(type === "email"
        ? { email: { address: $("cn-address").value.trim().toLowerCase(), fromName: $("cn-fromname").value.trim(), replyTo: $("cn-replyto").value.trim().toLowerCase() } }
        : { whatsapp: { note: $("cn-note").value.trim() } }),
    };
    const problems = M.validateConnection(record);
    if (problems.length) return setStatus(status, esc(`Can't save: ${problems.join("; ")}.`), "err");
    const secret = $("cn-secret").value;
    if (type === "email" && !ui.editingConnection && !secret.trim()) return setStatus(status, "Paste the Gmail app password too.", "err");
    const btn = $("saveConnBtn");
    setBusy(btn, true);
    try {
      const res = await store.saveConnection(record, ui.editingConnection ? ui.editingConnection.baseVersion : null);
      if (type === "email" && secret.trim()) await store.setConnectionSecret(record.id, secret);
      clearConnectionForm();
      renderConnections();
      setStatus(status, `${esc(record.name)} — ${commitHtml(res.commit)}${type === "email" && secret.trim() ? " App password stored (encrypted)." : ""}`, "ok");
    } catch (e) {
      setStatus(status, esc(e.code === "CONFLICT" ? "Someone else changed this connection. It's been reloaded; check it and save again." : describeError(e)), "err");
      if (e.code === "CONFLICT") clearConnectionForm();
    } finally {
      setBusy(btn, false);
    }
  }),
);

$("connectionList").addEventListener("click", (e) => {
  const btn = e.target.closest(".icon-btn");
  if (!btn) return;
  const c = store.connection(btn.dataset.id);
  if (!c) return;
  const act = btn.dataset.act;
  if (act === "edit") return fillConnectionForm(c);
  if (act === "share") return exclusive(`share-${c.id}`, () => shareDialog("connection", c, `the ${c.name} connection`));
  exclusive(`conn-${c.id}`, async () => {
    try {
      if (act === "test") {
        const to = await promptText(`Send a test email through ${c.name}`, "Who should receive it?", (store.user && store.user.email) || (c.email || {}).address || "");
        if (!to) return;
        setBusy(btn, true, "Sending…");
        const out = await store.testConnection(c.id, to);
        toast(`Test email sent to ${out.to.join(", ")}`);
      } else if (act === "del") {
        if (!(await confirmDialog(`Delete ${c.name}?`, "Templates that use it will ask which connection to use when sending. Its stored app password is deleted too.", "Delete"))) return;
        await store.deleteConnection(c.id, c.version);
        if (ui.editingConnection && ui.editingConnection.id === c.id) clearConnectionForm();
        toast("Connection deleted");
      }
    } catch (err) {
      toast(describeError(err));
    } finally {
      setBusy(btn, false);
    }
  });
});

function renderSecurity() {
  const m = store.mfa || { passkeys: [], totp: false, recoveryLeft: 0 };
  const has = m.passkeys.length > 0 || m.totp;
  $("securityHint").textContent = store.isAdmin()
    ? "Admins must keep at least one passkey or Authenticator app."
    : has
      ? "Signing in with a password also asks for your passkey or Authenticator code."
      : "Optional: add a passkey or an Authenticator app so a password alone isn't enough to sign in.";
  $("passkeyList").innerHTML = m.passkeys.length
    ? m.passkeys
        .map((p) => `<div class="list-row"><div><div class="list-title">${esc(p.name)}${p.synced ? ' <span class="badge">synced</span>' : ""}</div>
          <div class="list-meta">Added ${esc(fmtWhen(p.createdAt))} · ${p.lastUsedAt ? `last used ${esc(fmtWhen(p.lastUsedAt))}` : "not used yet"}</div></div>
          <div class="list-actions"><button class="icon-btn danger" data-act="remove-passkey" data-id="${esc(p.id)}" type="button">Remove</button></div></div>`)
        .join("")
    : '<p class="section-hint">No passkeys yet.</p>';
  $("addPasskeyBtn").classList.toggle("hidden", !passkeysSupported());
  $("totpStatus").textContent = m.totp ? "On: signing in with your password asks for a code from the app." : "Off.";
  $("totpBtn").textContent = m.totp ? "Remove the Authenticator app" : "Set up an Authenticator app";
  $("recoveryStatus").textContent = has ? `${m.recoveryLeft} unused recovery code${m.recoveryLeft === 1 ? "" : "s"} left. Each works once if you lose your phone or passkeys.` : "You get recovery codes when you add a passkey or Authenticator app.";
  $("recoveryBtn").classList.toggle("hidden", !has);
}

$("passkeyList").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act='remove-passkey']");
  if (!btn) return;
  exclusive("passkey-remove", async () => {
    if (!(await confirmDialog("Remove this passkey?", "You won't be able to sign in with it any more. Also remove it from your phone's or computer's password manager if you no longer need it.", "Remove"))) return;
    try {
      await store.removePasskey(btn.dataset.id);
      renderSecurity();
      toast("Passkey removed");
    } catch (err) {
      toast(err.message);
    }
  });
});
$("addPasskeyBtn").addEventListener("click", () =>
  exclusive("passkey-add", async () => {
    try {
      const out = await addPasskeyFlow();
      if (out && out.recoveryCodes) await showRecoveryCodes(out.recoveryCodes);
      renderSecurity();
    } catch (e) {
      toast(e.message);
    }
  }),
);
$("totpBtn").addEventListener("click", () =>
  exclusive("totp", async () => {
    try {
      if (store.mfa && store.mfa.totp) {
        if (!(await confirmDialog("Remove the Authenticator app?", "Signing in will no longer ask for its codes.", "Remove"))) return;
        await store.removeTotp();
        toast("Authenticator app removed");
      } else {
        const out = await setupTotpFlow();
        if (out && out.recoveryCodes) await showRecoveryCodes(out.recoveryCodes);
      }
      renderSecurity();
    } catch (e) {
      toast(e.message);
    }
  }),
);
$("recoveryBtn").addEventListener("click", () =>
  exclusive("recovery", async () => {
    if (!(await confirmDialog("Make new recovery codes?", "Your old recovery codes stop working.", "Make new codes"))) return;
    try {
      const out = await store.newRecoveryCodes();
      await showRecoveryCodes(out.recoveryCodes);
      renderSecurity();
    } catch (e) {
      toast(e.message);
    }
  }),
);

$("changePasswordBtn").addEventListener("click", () =>
  exclusive("password", async () => {
    const status = $("passwordStatus");
    const current = $("pw-current").value;
    const next = $("pw-new").value;
    if (next.length < 12) return setStatus(status, "Use at least 12 characters.", "err");
    const btn = $("changePasswordBtn");
    setBusy(btn, true);
    try {
      await store.changePassword(current, next);
      $("pw-current").value = "";
      $("pw-new").value = "";
      setStatus(status, "Password changed. Other devices are signed out.", "ok");
    } catch (e) {
      setStatus(status, esc(e.message), "err");
    } finally {
      setBusy(btn, false);
    }
  }),
);

$("signOutAllBtn").addEventListener("click", async () => {
  if (!(await confirmDialog("Sign out on all devices?", "Every device signed in to your account, including this one, will need to sign in again.", "Sign out everywhere"))) return;
  try {
    await store.signOutEverywhere();
  } catch (e) {
    return toast(describeError(e));
  }
  clearLocalDraft("invoice");
  clearLocalDraft("template");
  await store.logout();
  window.location.reload();
});

const inviteUrl = (token) => `${window.location.origin}${window.location.pathname}#invite=${token}`;

async function showLinkDialog(user, invite, resetting) {
  const url = inviteUrl(invite.token);
  const p = dialog({
    title: resetting ? `New sign-in link for ${user.name}` : `Invite link for ${user.name}`,
    bodyHtml: `<p>Send this link to ${esc(user.name)}${resetting ? " to set a new password (the old one keeps working until then)" : ""}. It works once and expires on ${esc(fmtDate(invite.expiresAt.slice(0, 10)))}. Anyone with the link can set the password, so send it privately.</p>
      <div class="link-box"><input type="text" id="inviteLinkField" readonly value="${esc(url)}" aria-label="Invite link"><button class="btn btn-ghost" id="copyInviteLink" type="button">Copy</button></div>
      <p class="section-hint">Their username is <b>${esc(user.id)}</b>.</p>`,
    actions: [{ label: "Done", kind: "primary", value: true }],
  });
  $("copyInviteLink").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast("Link copied");
    } catch {
      $("inviteLinkField").select();
      toast("Press Ctrl+C (or ⌘C) to copy");
    }
  });
  await p;
}

function renderUserList() {
  const me = store.user.id;
  const rows = ui.users.map((u) => {
    const status = u.status === "invited" ? `<span class="badge">invite not used yet</span>` : u.status === "disabled" ? `<span class="badge danger">disabled</span>` : "";
    const role = u.bootstrap ? "Emergency admin (USERS secret)" : u.role === "admin" ? "Admin" : "User";
    const last = u.lastLoginAt ? `last signed in ${esc(fmtWhen(u.lastLoginAt))}` : "never signed in";
    const factors = [u.mfa.passkeys ? `${u.mfa.passkeys} passkey${u.mfa.passkeys === 1 ? "" : "s"}` : "", u.mfa.totp ? "Authenticator" : ""].filter(Boolean).join(" + ");
    const second = factors ? ` · 2-step: ${esc(factors)}` : u.role === "admin" ? " · 2-step: not set up yet" : "";
    const acts = [];
    if (u.id !== me && factors) acts.push(["reset-mfa", "Reset 2-step"]);
    if (!u.bootstrap) {
      acts.push(["link", u.status === "invited" ? "New invite link" : "Password reset link"]);
      if (u.id !== me) {
        acts.push(["role", u.role === "admin" ? "Make user" : "Make admin"]);
        acts.push(u.status === "disabled" ? ["enable", "Enable"] : ["disable", "Disable", true]);
        acts.push(["remove", "Remove", true]);
      }
    }
    return `<div class="list-row"><div><div class="list-title">${esc(u.name)} <span class="muted">${esc(u.id)}</span>${u.id === me ? ' <span class="badge">you</span>' : ""} ${status}</div>
      <div class="list-sub">${esc(role)}${u.email ? ` · ${esc(u.email)}` : ""}</div>
      <div class="list-meta">${last}${second}</div></div>
      <div class="list-actions">${acts.map(([a, label, danger]) => `<button class="icon-btn${danger ? " danger" : ""}" data-act="${a}" data-id="${esc(u.id)}" type="button">${label}</button>`).join("")}</div></div>`;
  });
  $("userList").innerHTML = rows.join("") || '<div class="empty-state">No one yet.</div>';
}

$("userList").addEventListener("click", (e) => {
  const btn = e.target.closest(".icon-btn");
  if (!btn) return;
  const u = ui.users.find((x) => x.id === btn.dataset.id);
  if (!u) return;
  exclusive(`user-${u.id}`, async () => {
    try {
      const act = btn.dataset.act;
      if (act === "link") {
        const out = await store.resetUser(u.id);
        await showLinkDialog(u, out.invite, u.status !== "invited");
      } else if (act === "role") {
        const role = u.role === "admin" ? "user" : "admin";
        const body = role === "admin" ? `${u.name} will see and be able to change everything, and manage people.` : `${u.name} will only see their own data and what's shared with them.`;
        if (!(await confirmDialog(role === "admin" ? `Make ${u.name} an admin?` : `Make ${u.name} a user?`, body, role === "admin" ? "Make admin" : "Make user"))) return;
        await store.updateUser({ id: u.id, role });
      } else if (act === "disable") {
        if (!(await confirmDialog(`Disable ${u.name}?`, `${u.name} is signed out everywhere and can't sign in until you enable them again. Their data stays.`, "Disable"))) return;
        await store.updateUser({ id: u.id, status: "disabled" });
      } else if (act === "enable") {
        await store.updateUser({ id: u.id, status: "active" });
      } else if (act === "reset-mfa") {
        if (!(await confirmDialog(`Reset ${u.name}'s 2-step sign-in?`, `Their passkeys, Authenticator app and recovery codes are removed and they're signed out everywhere. Use this if they lost their phone.${u.role === "admin" ? " As an admin they'll have to set one up again when they next sign in." : ""}`, "Reset"))) return;
        await store.resetUserMfa(u.id);
        toast(`${u.name} can sign in with their password again`);
      } else if (act === "remove") {
        if (!(await confirmDialog(`Remove ${u.name}?`, `${u.name} can no longer sign in. Everything they created stays in Ledger (you can still see it and share it with others).`, "Remove"))) return;
        await store.deleteUser(u.id);
      }
      await loadPeople();
      renderUserList();
      refreshAll();
    } catch (err) {
      toast(describeError(err));
    }
  });
});

$("inviteBtn").addEventListener("click", () =>
  exclusive("invite", async () => {
    const status = $("inviteStatus");
    const id = $("nu-id").value.trim().toLowerCase();
    const name = $("nu-name").value.trim();
    if (!/^[a-z0-9._-]{1,64}$/.test(id)) return setStatus(status, "Username: letters, digits, dot, dash or underscore.", "err");
    const btn = $("inviteBtn");
    setBusy(btn, true, "Creating…");
    try {
      const out = await store.createUser({ id, name: name || id, email: $("nu-email").value.trim(), role: $("nu-role").value });
      for (const f of ["nu-id", "nu-name", "nu-email"]) $(f).value = "";
      $("nu-role").value = "user";
      setStatus(status, "");
      await loadPeople();
      renderUserList();
      await showLinkDialog(out.user, out.invite, false);
    } catch (e) {
      setStatus(status, esc(e.message), "err");
    } finally {
      setBusy(btn, false);
    }
  }),
);

// ================================================================ SENDING

async function invoiceHtmlFor(rec) {
  const snap = store.snapshotOf(rec);
  if (!snap) return { ok: false, error: "This invoice's frozen template copy is missing." };
  return renderTemplate(snap.layout, M.buildRenderContext(rec, snap), M.renderOptions(snap, store.settings()));
}

// Subject/message texts use the same {{ }} fields as the design (plain text).
async function renderSendText(text, rec) {
  const snap = store.snapshotOf(rec) || {};
  const res = await renderTemplate(text, M.buildRenderContext(rec, snap), M.renderOptions(snap, store.settings()), { text: true });
  return res.ok ? res.html.trim() : text;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function openSendDialog(rec) {
  const tpl = store.template(rec.templateId);
  const cust = rec.customerId ? store.customer(rec.customerId) : null;
  const d = M.sendDefaults(tpl, cust, rec);
  const emailConns = store.connections().filter((c) => c.type === "email");
  const waConns = store.connections().filter((c) => c.type === "whatsapp");
  const pickEmail = emailConns.some((c) => c.id === d.emailConnectionId) ? d.emailConnectionId : (emailConns[0] || {}).id || "";
  const pickWa = waConns.some((c) => c.id === d.whatsappConnectionId) ? d.whatsappConnectionId : "";
  const [subject, body, waText] = await Promise.all([renderSendText(d.emailSubject, rec), renderSendText(d.emailBody, rec), renderSendText(d.whatsappMessage, rec)]);
  const fileName = safeName(`Invoice-${rec.number}`);
  const sends = (rec.sends || []).slice(-5).reverse();
  const opt = (c, sel) => `<option value="${esc(c.id)}"${c.id === sel ? " selected" : ""}>${esc(c.name)}${c.email ? ` (${esc(c.email.address)})` : ""}${c.type === "email" && !c.secretSet ? " — no app password" : ""}</option>`;
  const p = dialog({
    title: `Send invoice ${rec.number}`,
    wide: true,
    bodyHtml: `<div class="mode-toggle send-tabs"><button class="mode-btn active" data-tab="email" type="button">Email</button><button class="mode-btn" data-tab="whatsapp" type="button">WhatsApp</button></div>
      <div id="sdEmail">${
        emailConns.length
          ? `<div class="field-grid">
          <div class="field full"><label for="sd-conn">From</label><select id="sd-conn">${emailConns.map((c) => opt(c, pickEmail)).join("")}</select></div>
          <div class="field full"><label for="sd-to">To</label><input type="text" id="sd-to" value="${esc(d.emailTo.join(", "))}" placeholder="name@company.com, other@company.com"></div>
          <div class="field full"><label for="sd-cc">CC</label><input type="text" id="sd-cc" value="${esc(d.emailCc.join(", "))}"></div>
          <div class="field full"><label for="sd-subject">Subject</label><input type="text" id="sd-subject" value="${esc(subject)}"></div>
          <div class="field full"><label for="sd-body">Message</label><textarea id="sd-body" rows="7">${esc(body)}</textarea></div>
        </div>
        <p class="section-hint">The invoice is attached as ${esc(fileName)}.pdf. Changes here apply to this email only.</p>
        <div class="btn-row"><button class="btn btn-primary" id="sd-send" type="button">Send email</button><span class="save-status" id="sd-email-status" aria-live="polite"></span></div>`
          : `<p class="section-hint">No email connection yet. Add one in <b>Settings → Connections</b> (a Gmail address and its app password).</p>`
      }</div>
      <div id="sdWhatsApp" class="hidden">
        <div class="field-grid">
          ${waConns.length ? `<div class="field full"><label for="sd-wa-conn">Connection</label><select id="sd-wa-conn"><option value="">None</option>${waConns.map((c) => opt(c, pickWa)).join("")}</select></div>` : ""}
          <div class="field full"><label for="sd-wa-to">WhatsApp number</label><input type="tel" id="sd-wa-to" value="${esc(d.whatsappTo)}" placeholder="+91 98765 43210"></div>
          <div class="field full"><label for="sd-wa-msg">Message</label><textarea id="sd-wa-msg" rows="3">${esc(waText)}</textarea></div>
        </div>
        <p class="section-hint">WhatsApp sends from your phone or computer. <b>Share PDF</b> opens the share sheet with the PDF and message: choose WhatsApp, then the chat. <b>Open chat</b> opens the customer's chat with the message and downloads the PDF for you to attach.</p>
        <div class="btn-row">
          <button class="btn btn-primary" id="sd-wa-share" type="button">Share PDF…</button>
          <button class="btn btn-ghost" id="sd-wa-open" type="button">Open chat</button>
          <button class="btn btn-text hidden" id="sd-wa-done" type="button">Mark as sent</button>
          <span class="save-status" id="sd-wa-status" aria-live="polite"></span>
        </div>
      </div>
      ${sends.length ? `<div class="sub-title">Sent before</div><ul class="send-log">${sends.map((s) => `<li>${esc(fmtWhen(s.at))} · ${s.channel === "email" ? `email to ${esc((s.to || []).join(", "))}` : `WhatsApp${(s.to || []).length ? ` to ${esc(s.to[0])}` : ""}`} · by ${esc(personName(s.by))}</li>`).join("")}</ul>` : ""}
      <p class="section-hint" id="sd-pdf">Preparing the PDF…</p>`,
    actions: [{ label: "Close", value: null }],
  });

  // The PDF is made up front: a phone's share sheet must open right after the tap.
  let pdf = null;
  const pdfReady = (async () => {
    const res = await invoiceHtmlFor(rec);
    if (!res.ok) throw new Error(`Template error — ${res.error}`);
    pdf = await makePdf(res.html);
    return pdf;
  })();
  const shareFile = () => new File([pdf], `${fileName}.pdf`, { type: "application/pdf" });
  pdfReady.then(
    () => {
      if (!$("sd-pdf")) return;
      $("sd-pdf").textContent = `PDF ready (${Math.max(1, Math.round(pdf.size / 1024))} KB). It's made on this device and never stored.`;
      const canShare = typeof navigator.canShare === "function" && navigator.canShare({ files: [shareFile()] });
      if (!canShare && $("sd-wa-share")) $("sd-wa-share").classList.add("hidden");
    },
    (e) => {
      if (!$("sd-pdf")) return;
      $("sd-pdf").textContent = `Couldn't make the PDF: ${e.message}`;
      $("sd-pdf").className = "section-hint err-text";
    },
  );

  document.querySelectorAll(".send-tabs .mode-btn").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".send-tabs .mode-btn").forEach((x) => x.classList.toggle("active", x === b));
      $("sdEmail").classList.toggle("hidden", b.dataset.tab !== "email");
      $("sdWhatsApp").classList.toggle("hidden", b.dataset.tab !== "whatsapp");
    }),
  );

  if ($("sd-send")) {
    $("sd-send").addEventListener("click", () =>
      exclusive("send-email", async () => {
        const status = $("sd-email-status");
        const to = M.parseEmailList($("sd-to").value);
        const cc = M.parseEmailList($("sd-cc").value);
        const bad = [...to.bad, ...cc.bad];
        if (bad.length) return setStatus(status, `“${esc(bad[0])}” isn't a valid email address.`, "err");
        if (!to.ok.length) return setStatus(status, "Add at least one recipient.", "err");
        const btn = $("sd-send");
        setBusy(btn, true, "Sending…");
        setStatus(status, pdf ? "Sending…" : "Preparing the PDF…");
        try {
          const file = pdf || (await pdfReady);
          setStatus(status, "Sending…");
          const out = await store.sendEmail({ invoiceId: rec.id, connectionId: $("sd-conn").value, to: to.ok, cc: cc.ok, subject: $("sd-subject").value, text: $("sd-body").value, pdf: file, fileName });
          setStatus(status, `Sent to ${esc(to.ok.join(", "))}. ${out.logged ? `Recorded on the invoice · ${commitHtml(out.commit)}` : esc(out.warning || "")}`, "ok");
          toast(`Invoice ${rec.number} emailed`);
        } catch (e) {
          setStatus(status, esc(describeError(e)), "err");
        } finally {
          setBusy(btn, false);
        }
      }),
    );
  }

  const waLog = async () => {
    const status = $("sd-wa-status");
    try {
      const out = await store.logWhatsApp({ invoiceId: rec.id, connectionId: $("sd-wa-conn") ? $("sd-wa-conn").value : "", to: $("sd-wa-to").value });
      setStatus(status, `Recorded on the invoice · ${commitHtml(out.commit)}`, "ok");
      $("sd-wa-done").classList.add("hidden");
    } catch (e) {
      setStatus(status, esc(describeError(e)), "err");
    }
  };
  $("sd-wa-share").addEventListener("click", async () => {
    const status = $("sd-wa-status");
    if (!pdf) return setStatus(status, "The PDF is still being prepared; try again in a moment.", "err");
    try {
      await navigator.share({ files: [shareFile()], text: $("sd-wa-msg").value });
      setStatus(status, "Shared.");
      await waLog();
    } catch (e) {
      if (e && e.name === "AbortError") return setStatus(status, "Sharing cancelled.");
      setStatus(status, `Sharing didn't work here (${esc(e.message || e)}). Use Open chat instead.`, "err");
    }
  });
  $("sd-wa-open").addEventListener("click", async () => {
    const status = $("sd-wa-status");
    const phone = M.normalizePhone($("sd-wa-to").value);
    if (!phone) return setStatus(status, "Enter the WhatsApp number with country code, e.g. +91 98765 43210.", "err");
    // Open the chat first (a popup must follow the click), then download the PDF.
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent($("sd-wa-msg").value)}`, "_blank", "noopener");
    try {
      saveBlob(pdf || (await pdfReady), `${fileName}.pdf`);
      setStatus(status, "Chat opened and the PDF downloaded: attach it in WhatsApp, send, then click Mark as sent.");
      $("sd-wa-done").classList.remove("hidden");
    } catch (e) {
      setStatus(status, `Couldn't make the PDF: ${esc(e.message)}`, "err");
    }
  });
  $("sd-wa-done").addEventListener("click", () => exclusive("wa-log", waLog));
  await p;
}

const safeName = (s) =>
  String(s || "invoice")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/[-.]*-[-.]*/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "") || "invoice";

$("sendInvoiceBtn").addEventListener("click", () => {
  const d = ui.draft;
  if (!d || d.baseVersion == null) return toast("Save the invoice first — the PDF that's sent is made from the saved invoice.");
  if (d.dirty) return toast("Save your changes first — the PDF that's sent is made from the saved invoice.");
  const rec = store.invoice(d.id);
  if (rec) exclusive("send-dialog", () => openSendDialog(rec));
});

// ================================================================ drafts on start

function offerDrafts() {
  const inv = loadLocalDraft("invoice");
  const box = $("invoiceDraftNotice");
  box.innerHTML = "";
  if (inv && inv.data && !ui.draft) {
    const d = inv.data;
    box.innerHTML = `<div class="notice"><span><b>Unsaved invoice on this device</b> — ${esc(d.number || "")} for ${esc(d.client?.name || "—")}, last edited ${esc(fmtWhen(inv.savedAt))}. It has not been saved to GitHub.</span>
      <span class="btn-row"><button class="btn btn-primary" id="resumeInvoiceDraft" type="button">Resume</button><button class="btn btn-text" id="discardInvoiceDraft" type="button">Discard</button></span></div>`;
    $("resumeInvoiceDraft").addEventListener("click", () => {
      box.innerHTML = "";
      ui.draft = { ...d, dirty: true };
      switchView("invoice");
      openEditor();
      setStatus($("invoiceSaveStatus"), "Draft restored — not yet saved to GitHub.");
      if (d.baseVersion != null) noticeRemoteChanges();
    });
    $("discardInvoiceDraft").addEventListener("click", () => {
      clearLocalDraft("invoice");
      box.innerHTML = "";
    });
  }
  const tpl = loadLocalDraft("template");
  const tbox = $("templateDraftNotice");
  tbox.innerHTML = "";
  if (tpl && tpl.data) {
    tbox.innerHTML = `<div class="notice"><span><b>Unsaved template changes on this device</b> — ${esc(tpl.data.record?.label || "untitled")}, last edited ${esc(fmtWhen(tpl.savedAt))}.</span>
      <span class="btn-row"><button class="btn btn-primary" id="resumeTemplateDraft" type="button">Resume</button><button class="btn btn-text" id="discardTemplateDraft" type="button">Discard</button></span></div>`;
    $("resumeTemplateDraft").addEventListener("click", () => {
      tbox.innerHTML = "";
      ui.editingTemplate = tpl.data.editing || null;
      fillTemplateForm(tpl.data.record, { fromDraft: true });
      switchView("templates");
    });
    $("discardTemplateDraft").addEventListener("click", () => {
      clearLocalDraft("template");
      tbox.innerHTML = "";
    });
  }
}

window.addEventListener("beforeunload", (e) => {
  if (ui.busy.has("invoice") || ui.busy.has("template") || ui.busy.has("customer")) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// Write pending drafts immediately on refresh/close/tab switch so an
// accidental reload never loses the last keystrokes.
function flushDrafts() {
  persistInvoiceDraft.flush();
  saveTemplateDraft.flush();
}
window.addEventListener("pagehide", flushDrafts);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushDrafts();
});

boot();
