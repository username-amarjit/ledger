// Ledger data-access layer. The UI talks only to this module; it never builds
// HTTP requests itself. Storage is GitHub, behind the Ledger Worker; a future
// migration only needs a different implementation of this file.
//
// WHAT THE BROWSER HOLDS
//  - Per data file: the records this user may see (filtered by the Worker) and
//    the file's version (git blob SHA), used to notice changes cheaply.
//
// CONCURRENCY MODEL
//  - A save sends one operation (e.g. "save invoice X based on version 3") to
//    the Worker, which applies it to the latest file on GitHub and commits it
//    only if nobody changed the file in between (retrying on a newer file).
//    Record versions turn a real clash into CONFLICT — never a silent overwrite.
//  - Writes from this browser are serialized (one at a time).
//  - If a save's answer is lost (network), the file is re-read to find out
//    whether the save landed before anything is reported.
import * as M from "./model.js";

const SESSION_KEY = "ledger.session.v1";
const REQUEST_TIMEOUT_MS = 30000;
export const API_VERSION = 2;

export function createStore({ apiBase, fetchImpl = (...a) => globalThis.fetch(...a), storage = defaultStorage() } = {}) {
  const base = String(apiBase || "").replace(/\/+$/, "");
  const listeners = { status: new Set(), data: new Set(), auth: new Set() };
  const files = new Map(); // path -> { sha, doc }
  let invoiceLoc = new Map(); // invoice id -> path
  let session = readSession();
  let queue = Promise.resolve();

  // ------------------------------------------------------------ events

  function on(event, fn) {
    listeners[event].add(fn);
    return () => listeners[event].delete(fn);
  }
  function emit(event, payload) {
    for (const fn of listeners[event]) {
      try {
        fn(payload);
      } catch (e) {
        console.error(e);
      }
    }
  }
  const status = (state, extra = {}) => emit("status", { state, ...extra });

  // ------------------------------------------------------------ session storage

  function readSession() {
    for (const s of [storage.session, storage.local]) {
      try {
        const v = s && JSON.parse(s.getItem(SESSION_KEY) || "null");
        if (v && v.token && v.user && Date.parse(v.expiresAt) > Date.now()) return { ...v, remember: s === storage.local };
      } catch {
        /* ignore */
      }
    }
    return null;
  }
  function writeSession(v, remember) {
    clearSession();
    const target = remember ? storage.local : storage.session;
    const { remember: _r, ...stored } = v || {};
    if (v && target) target.setItem(SESSION_KEY, JSON.stringify(stored));
    session = v ? { ...v, remember: !!remember } : null;
  }
  function clearSession() {
    for (const s of [storage.session, storage.local]) {
      try {
        s && s.removeItem(SESSION_KEY);
      } catch {
        /* ignore */
      }
    }
    session = null;
  }

  // ------------------------------------------------------------ HTTP

  async function request(method, path, { body, auth = true } = {}) {
    const h = {};
    if (auth && session) h.Authorization = `Bearer ${session.token}`;
    if (body !== undefined) {
      h["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: h, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      const offline = globalThis.navigator && globalThis.navigator.onLine === false;
      if (e && e.name === "TimeoutError") throw new M.LedgerError("TIMEOUT", "The server took too long to respond.");
      throw new M.LedgerError("OFFLINE", offline ? "You're offline." : "Can't reach the Ledger server.");
    }
    if (res.ok) return res.json();
    let info = {};
    try {
      info = await res.json();
    } catch {
      /* non-JSON error */
    }
    if (res.status === 401 && auth && session) {
      clearSession();
      emit("auth", { reason: info.message });
    }
    const { error, message, ...details } = info;
    const code = error || (res.status >= 500 ? "SERVER_ERROR" : "HTTP_ERROR");
    throw new M.LedgerError(code, message || `Request failed (${res.status}).`, { ...details, status: res.status });
  }

  // ------------------------------------------------------------ auth + account

  async function startSession(out, remember) {
    writeSession({ token: out.token, user: out.user, expiresAt: out.expiresAt }, remember);
    return checkSession();
  }
  // Returns the user, or {mfaRequired, mfaToken, methods} when a second step is needed.
  async function login(username, password, remember) {
    const out = await request("POST", "/api/login", { body: { username, password, remember: !!remember }, auth: false });
    return out.mfaRequired ? out : startSession(out, remember);
  }
  async function loginWithCode(mfaToken, code, remember) {
    return startSession(await request("POST", "/api/login/code", { body: { mfaToken, code }, auth: false }), remember);
  }
  async function loginWithPasskey(remember) {
    const opts = await request("POST", "/api/passkey/options", { body: {}, auth: false });
    const cred = await webauthn("get", opts.publicKey);
    return startSession(await request("POST", "/api/passkey/login", { body: { challengeId: opts.challengeId, credential: cred, remember: !!remember }, auth: false }), remember);
  }
  async function logout() {
    const had = session;
    try {
      if (had) await request("POST", "/api/logout", {});
    } catch {
      /* best effort — the local token is discarded regardless */
    }
    clearSession();
    files.clear();
    invoiceLoc = new Map();
  }
  async function checkSession() {
    if (!session) throw new M.LedgerError("AUTH_REQUIRED", "Sign in required.");
    const out = await request("GET", "/api/session");
    if ((out.api || 1) < API_VERSION) throw new M.LedgerError("SERVER_OUTDATED", "The Ledger server (Cloudflare Worker) is older than this app. Ask the admin to run `npx wrangler deploy` in the worker folder.");
    session = { ...session, user: out.user, expiresAt: out.expiresAt, legacyOwner: out.legacyOwner, bootstrap: !!out.bootstrap, mfa: out.mfa || null };
    return out.user;
  }
  const inspectInvite = (token) => request("POST", "/api/invite/inspect", { body: { token }, auth: false });
  async function acceptInvite(token, password, remember) {
    const out = await request("POST", "/api/invite/accept", { body: { token, password, remember: !!remember }, auth: false });
    return out.mfaRequired ? out : startSession(out, remember);
  }

  // ---- your own second factors
  const setMfa = (out) => {
    if (session && out && out.mfa) session = { ...session, mfa: { ...(session.mfa || {}), ...out.mfa, setupRequired: false } };
    return out;
  };
  async function addPasskey(name) {
    const opts = await request("POST", "/api/me/passkeys/options", { body: {} });
    const cred = await webauthn("create", opts.publicKey);
    return setMfa(await request("POST", "/api/me/passkeys/register", { body: { challengeId: opts.challengeId, credential: cred, name } }));
  }
  const removePasskey = async (id) => setMfa(await request("POST", "/api/me/passkeys/remove", { body: { id } }));
  const startTotp = () => request("POST", "/api/me/totp/setup", { body: {} });
  const confirmTotp = async (code) => setMfa(await request("POST", "/api/me/totp/confirm", { body: { code } }));
  const removeTotp = async () => setMfa(await request("POST", "/api/me/totp/remove", { body: {} }));
  const newRecoveryCodes = async () => setMfa(await request("POST", "/api/me/recovery", { body: {} }));
  const resetUserMfa = (id) => request("POST", "/api/users/reset-mfa", { body: { id } });
  async function changePassword(current, password) {
    const out = await request("POST", "/api/me/password", { body: { current, password, remember: !!(session && session.remember) } });
    return startSession(out, session && session.remember);
  }
  const signOutEverywhere = () => request("POST", "/api/me/signout-all", {});

  // ---- user admin (the Worker refuses these for non-admins)
  const listUsers = async () => (await request("GET", "/api/users")).users;
  const createUser = (profile) => request("POST", "/api/users/create", { body: profile });
  const updateUser = (changes) => request("POST", "/api/users/update", { body: changes });
  const resetUser = (id) => request("POST", "/api/users/reset", { body: { id } });
  const deleteUser = (id) => request("POST", "/api/users/delete", { body: { id } });

  // ------------------------------------------------------------ reading

  async function listFiles() {
    const out = await request("GET", "/api/files");
    return (out.files || []).filter((f) => M.isDataPath(f.path));
  }

  async function fetchFile(path) {
    const out = await request("GET", `/api/doc?path=${encodeURIComponent(path)}`);
    const problems = M.validateDoc(path, out.doc);
    if (problems.length) throw new M.LedgerError("INVALID_DATA", `${path} has an unexpected structure: ${problems.slice(0, 3).join("; ")}`, { path });
    files.set(path, { sha: out.sha, doc: out.doc });
  }

  function reindex() {
    const loc = new Map();
    for (const [path, f] of files) {
      if (M.docKind(path) === "invoices") for (const inv of f.doc.invoices) loc.set(inv.id, path);
    }
    invoiceLoc = loc;
  }

  async function loadAll() {
    status("loading");
    try {
      const list = await listFiles();
      files.clear();
      await Promise.all(list.map((f) => fetchFile(f.path)));
      reindex();
      status("synced");
      return { empty: list.length === 0 };
    } catch (e) {
      reportError(e);
      throw e;
    }
  }

  // Cheap change detection: one listing call; only changed files are fetched.
  async function refreshIfChanged() {
    const list = await listFiles();
    const changed = [];
    const seen = new Set();
    for (const f of list) {
      seen.add(f.path);
      if (!files.has(f.path) || files.get(f.path).sha !== f.sha) {
        await fetchFile(f.path);
        changed.push(f.path);
      }
    }
    for (const p of [...files.keys()]) {
      if (!seen.has(p)) {
        files.delete(p);
        changed.push(p);
      }
    }
    if (changed.length) {
      reindex();
      emit("data", { paths: changed, source: "remote" });
    }
    return changed;
  }

  async function reloadFile(path, force = false) {
    const entry = (await listFiles()).find((f) => f.path === path);
    if (!entry) files.delete(path);
    else if (force || !files.has(path) || files.get(path).sha !== entry.sha) await fetchFile(path);
    reindex();
  }

  // ------------------------------------------------------------ writing

  function reportError(e) {
    const code = e && e.code;
    const cause = e && e.details && e.details.cause;
    if (code === "OFFLINE" || code === "TIMEOUT" || (code === "UNCERTAIN" && (cause === "OFFLINE" || cause === "TIMEOUT"))) status("offline", { message: e.message });
    else if (code === "AUTH_REQUIRED") status("auth", { message: e.message });
    else if (code === "CONFLICT" || code === "NUMBER_TAKEN") status("conflict", { message: e.message });
    else status("error", { message: e ? e.message : "Unknown error" });
  }

  // Did a write whose answer we never received actually land?
  function landed(path, op) {
    const f = files.get(path);
    if (!f) return false;
    const me = session ? session.user.id : null;
    const next = op.baseVersion == null ? 1 : op.baseVersion + 1;
    if (op.type === "settings.save") return f.doc.version === next && f.doc.updatedBy === me;
    const list = f.doc.templates || f.doc.customers || f.doc.invoices || [];
    const cur = list.find((x) => x.id === (op.record ? op.record.id : op.id));
    if (["template.delete", "customer.delete", "invoice.purge"].includes(op.type)) return !cur;
    if (!cur) return false;
    if (op.type === "share") return M.canonicalJSON([...(cur.sharedWith || [])].sort()) === M.canonicalJSON([...op.sharedWith].sort());
    if (op.type === "invoice.delete" || op.type === "invoice.restore") return cur.version === next && !!cur.deletedAt === (op.type === "invoice.delete");
    const record = op.autoNumber ? { ...op.record, number: cur.number } : op.record;
    return cur.version === next && cur.updatedBy === me && M.sameContent({ ...cur, snapshotId: undefined }, { ...record, snapshotId: undefined });
  }

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  // Ask the Worker to apply `op` to `path` and commit it.
  function mutate(path, op) {
    return enqueue(async () => {
      status("saving");
      try {
        let out;
        try {
          out = await request("POST", "/api/op", { body: { path, op } });
        } catch (e) {
          if (["OFFLINE", "TIMEOUT", "SERVER_ERROR", "GITHUB_UNAVAILABLE"].includes(e.code)) {
            // The request may have reached GitHub even though we got no answer.
            try {
              await reloadFile(path);
            } catch {
              throw new M.LedgerError("UNCERTAIN", "Couldn't confirm whether the save reached GitHub. Your changes are still here — check again when you're back online.", { cause: e.code });
            }
            if (landed(path, op)) {
              emit("data", { paths: [path], source: "local" });
              status("saved", { commit: null });
              const list = files.get(path).doc.templates || files.get(path).doc.customers || files.get(path).doc.invoices || [];
              return { record: list.find((x) => x.id === (op.record ? op.record.id : op.id)) || null, commit: null };
            }
          }
          if (e.code === "CONFLICT" || e.code === "NUMBER_TAKEN") {
            // Show the latest version before the user decides what to do.
            try {
              await reloadFile(path);
              emit("data", { paths: [path], source: "remote" });
            } catch {
              /* the error below still explains what happened */
            }
          }
          throw e;
        }
        const remoteChanges = !!files.get(out.path) && files.get(out.path).sha !== out.prevSha;
        files.set(out.path, { sha: out.sha, doc: out.doc });
        reindex();
        emit("data", { paths: [out.path], source: remoteChanges ? "remote" : "local" });
        status("saved", { commit: out.commit });
        return { record: out.record, commit: out.commit, renumbered: out.renumbered || null, alreadySaved: !!out.alreadySaved };
      } catch (e) {
        reportError(e);
        throw e;
      }
    });
  }

  // ------------------------------------------------------------ queries

  const byText = (key) => (a, b) => String(a[key] || "").localeCompare(String(b[key] || ""), undefined, { sensitivity: "base" });

  function settings() {
    const f = files.get(M.PATHS.settings);
    return { ...M.DEFAULT_SETTINGS, version: 0, ...(f ? f.doc : {}) };
  }
  const templates = () => [...((files.get(M.PATHS.templates) || {}).doc?.templates || [])].sort(byText("label"));
  const template = (id) => templates().find((t) => t.id === id) || null;
  const customers = () => [...((files.get(M.PATHS.customers) || {}).doc?.customers || [])].sort(byText("name"));
  const customer = (id) => customers().find((c) => c.id === id) || null;
  const connections = () => [...((files.get(M.PATHS.connections) || {}).doc?.connections || [])].sort(byText("name"));
  const connection = (id) => connections().find((c) => c.id === id) || null;

  function invoices({ deleted = false, all = false } = {}) {
    const out = [];
    for (const [path, f] of files) {
      if (M.docKind(path) !== "invoices") continue;
      for (const inv of f.doc.invoices) if (all || !!inv.deletedAt === deleted) out.push(inv);
    }
    return out;
  }
  const invoice = (id) => {
    const p = invoiceLoc.get(id);
    return p ? files.get(p).doc.invoices.find((i) => i.id === id) || null : null;
  };
  function snapshotOf(inv) {
    const p = inv && invoiceLoc.get(inv.id);
    return p ? files.get(p).doc.snapshots[inv.snapshotId] || null : null;
  }
  const isEmpty = () => files.size === 0;

  // ---- permissions (display only; the Worker enforces them)
  const me = () => (session ? session.user : null);
  const legacyOwner = () => (session && session.legacyOwner) || null;
  const isAdmin = () => M.isAdmin(me());
  const canEdit = (rec) => M.canEdit(me(), rec, legacyOwner());
  const ownerOf = (rec) => M.ownerOf(rec, legacyOwner());

  async function currentSnapshot(templateId) {
    const t = template(templateId);
    return t ? M.makeSnapshot(t, settings()) : null;
  }

  // Best local guess (from the invoices this user can see); the Worker has the
  // final say — see nextInvoiceNumber and the autoNumber save option.
  function suggestInvoiceNumber(templateId) {
    const t = template(templateId);
    if (!t) return "";
    const tById = new Map(templates().map((x) => [x.id, x]));
    const book = ownerOf(t);
    return M.suggestInvoiceNumber(t, invoices({ all: true }).filter((i) => M.bookOf(i, tById, legacyOwner()) === book));
  }
  async function nextInvoiceNumber(templateId, date) {
    return (await request("POST", "/api/next-number", { body: { templateId, date } })).number;
  }

  // Numbers are enforced atomically within a financial-year file and bill
  // book; numbering is continuous, so the UI also warns about a clash in
  // another year (among the invoices this user can see).
  function numberClashElsewhere(record) {
    const target = M.invoicePath(M.fiscalYearOf(record.date, settings().fiscalYearStartMonth));
    const tById = new Map(templates().map((x) => [x.id, x]));
    const t = template(record.templateId);
    const book = t ? ownerOf(t) : null;
    return M.findNumberClash(invoices({ all: true }).filter((i) => invoiceLoc.get(i.id) !== target && (!book || M.bookOf(i, tById, legacyOwner()) === book)), record);
  }

  // ------------------------------------------------------------ commands

  const saveTemplate = (record, baseVersion) => mutate(M.PATHS.templates, { type: "template.save", record, baseVersion });
  const deleteTemplate = (id, baseVersion) => mutate(M.PATHS.templates, { type: "template.delete", id, baseVersion });
  const saveCustomer = (record, baseVersion) => mutate(M.PATHS.customers, { type: "customer.save", record, baseVersion });
  const deleteCustomer = (id, baseVersion) => mutate(M.PATHS.customers, { type: "customer.delete", id, baseVersion });
  const saveSettings = (record, baseVersion) => mutate(M.PATHS.settings, { type: "settings.save", record, baseVersion });

  // useCurrentTemplate: freeze the template as it is now (new invoices, or an
  // explicit "Update to current template"); otherwise keep the invoice's frozen
  // copy. autoNumber: the number is the proposed one (not typed), so the
  // Worker may move it on if someone takes it first.
  async function saveInvoice({ record, baseVersion, useCurrentTemplate, autoNumber }) {
    const path = M.invoicePath(M.fiscalYearOf(record.date, settings().fiscalYearStartMonth));
    if (baseVersion != null) {
      const currentPath = invoiceLoc.get(record.id);
      if (currentPath && currentPath !== path) {
        throw new M.LedgerError("FY_CHANGE", "An invoice can't be moved to a different financial year by changing its date. Duplicate it with the new date instead, then delete this one.");
      }
    }
    return mutate(path, { type: "invoice.save", record, baseVersion, useCurrentTemplate: !!useCurrentTemplate, autoNumber: !!autoNumber && baseVersion == null });
  }

  function invoiceCommand(type) {
    return (id, baseVersion) => {
      const path = invoiceLoc.get(id);
      if (!path || !invoice(id)) return Promise.reject(new M.LedgerError("CONFLICT", "This invoice no longer exists.", { kind: "deleted", current: null, entity: "invoice" }));
      return mutate(path, { type, id, baseVersion });
    };
  }

  // Admin: who else may see (and use) a record.
  function share(kind, id, sharedWith) {
    const fixed = { template: M.PATHS.templates, customer: M.PATHS.customers, connection: M.PATHS.connections };
    const path = fixed[kind] || invoiceLoc.get(id);
    if (!path) return Promise.reject(new M.LedgerError("CONFLICT", "This record no longer exists.", { kind: "deleted", current: null, entity: kind }));
    return mutate(path, { type: "share", kind, id, sharedWith: [...sharedWith] });
  }

  // ---- connections (where invoices are sent from)
  const saveConnection = (record, baseVersion) => mutate(M.PATHS.connections, { type: "connection.save", record, baseVersion });
  const deleteConnection = (id, baseVersion) => mutate(M.PATHS.connections, { type: "connection.delete", id, baseVersion });
  async function setConnectionSecret(id, secret) {
    await request("POST", "/api/connections/secret", { body: { id, secret } });
    await reloadFile(M.PATHS.connections, true);
    emit("data", { paths: [M.PATHS.connections], source: "local" });
  }
  const testConnection = (id, to) => request("POST", "/api/connections/test", { body: { id, to } });

  // ---- sending (the PDF passes through the Worker; it is never stored)
  async function sendEmail({ invoiceId, connectionId, to, cc, subject, text, pdf, fileName }) {
    const path = invoiceLoc.get(invoiceId);
    if (!path) throw new M.LedgerError("CONFLICT", "This invoice no longer exists.");
    status("saving");
    try {
      const out = await request("POST", "/api/send/email", { body: { path, invoiceId, connectionId, to, cc, subject, text, pdf: await blobToBase64(pdf), fileName } });
      await afterSend(path, out);
      return out;
    } catch (e) {
      reportError(e);
      throw e;
    }
  }
  async function logWhatsApp({ invoiceId, connectionId, to }) {
    const path = invoiceLoc.get(invoiceId);
    if (!path) throw new M.LedgerError("CONFLICT", "This invoice no longer exists.");
    const out = await request("POST", "/api/send/log", { body: { path, invoiceId, connectionId, to, channel: "whatsapp" } });
    await afterSend(path, out);
    return out;
  }
  async function afterSend(path, out) {
    try {
      await reloadFile(path);
      emit("data", { paths: [path], source: "local" });
    } catch {
      /* the next refresh picks it up */
    }
    status("saved", { commit: out.commit || null });
  }

  // First run on an empty data repository (admin).
  async function setupRepository({ starterTemplate } = {}) {
    await saveSettings({ ...M.DEFAULT_SETTINGS }, 0);
    if (starterTemplate) await saveTemplate(starterTemplate, null);
  }

  return {
    on,
    get user() {
      return me();
    },
    get bootstrap() {
      return !!(session && session.bootstrap);
    },
    get mfa() {
      return (session && session.mfa) || null;
    },
    hasSession: () => !!session,
    login,
    loginWithCode,
    loginWithPasskey,
    logout,
    checkSession,
    inspectInvite,
    acceptInvite,
    addPasskey,
    removePasskey,
    startTotp,
    confirmTotp,
    removeTotp,
    newRecoveryCodes,
    resetUserMfa,
    changePassword,
    signOutEverywhere,
    listUsers,
    createUser,
    updateUser,
    resetUser,
    deleteUser,
    loadAll,
    refreshIfChanged,
    isEmpty,
    settings,
    templates,
    template,
    customers,
    customer,
    connections,
    connection,
    invoices,
    invoice,
    snapshotOf,
    isAdmin,
    canEdit,
    ownerOf,
    legacyOwner,
    currentSnapshot,
    suggestInvoiceNumber,
    nextInvoiceNumber,
    numberClashElsewhere,
    saveTemplate,
    deleteTemplate,
    saveCustomer,
    deleteCustomer,
    saveSettings,
    saveInvoice,
    deleteInvoice: invoiceCommand("invoice.delete"),
    restoreInvoice: invoiceCommand("invoice.restore"),
    purgeInvoice: invoiceCommand("invoice.purge"),
    share,
    saveConnection,
    deleteConnection,
    setConnectionSecret,
    testConnection,
    sendEmail,
    logWhatsApp,
    setupRepository,
  };
}

// Blob → base64 (no "data:" prefix), for the email attachment.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new M.LedgerError("PDF_FAILED", "Couldn't read the PDF."));
    r.readAsDataURL(blob);
  });
}

// ---------------------------------------------------------------- passkeys (browser side)
// The Worker sends WebAuthn options with base64url strings; the browser API
// wants binary. The response goes back as base64url for the Worker to verify.

const toBuf = (s) => {
  const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};
const toB64url = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const passkeysSupported = () => typeof globalThis.PublicKeyCredential === "function" && !!(globalThis.navigator && navigator.credentials);

async function webauthn(kind, pk) {
  if (!passkeysSupported()) throw new M.LedgerError("PASSKEY_UNSUPPORTED", "This browser doesn't support passkeys.");
  const publicKey = { ...pk, challenge: toBuf(pk.challenge) };
  if (pk.user) publicKey.user = { ...pk.user, id: toBuf(pk.user.id) };
  for (const key of ["excludeCredentials", "allowCredentials"]) if (pk[key]) publicKey[key] = pk[key].map((c) => ({ ...c, id: toBuf(c.id) }));
  let cred;
  try {
    cred = kind === "create" ? await navigator.credentials.create({ publicKey }) : await navigator.credentials.get({ publicKey });
  } catch (e) {
    if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) throw new M.LedgerError("PASSKEY_CANCELLED", "The passkey request was cancelled or timed out.");
    if (e && e.name === "InvalidStateError") throw new M.LedgerError("PASSKEY_EXISTS", "This device already has a passkey for your Ledger account.");
    throw new M.LedgerError("PASSKEY_FAILED", `The passkey didn't work: ${e && e.message ? e.message : e}`);
  }
  if (!cred) throw new M.LedgerError("PASSKEY_CANCELLED", "The passkey request was cancelled.");
  const r = cred.response;
  const response = { clientDataJSON: toB64url(r.clientDataJSON) };
  if (kind === "create") {
    response.attestationObject = toB64url(r.attestationObject);
    response.transports = typeof r.getTransports === "function" ? r.getTransports() : [];
  } else {
    response.authenticatorData = toB64url(r.authenticatorData);
    response.signature = toB64url(r.signature);
    response.userHandle = r.userHandle ? toB64url(r.userHandle) : "";
  }
  return { id: cred.id, rawId: toB64url(cred.rawId), type: cred.type, response };
}

function defaultStorage() {
  const safe = (name) => {
    try {
      const s = globalThis[name];
      const k = "__ledger_probe__";
      s.setItem(k, "1");
      s.removeItem(k);
      return s;
    } catch {
      return null;
    }
  };
  return { session: safe("sessionStorage"), local: safe("localStorage") };
}
