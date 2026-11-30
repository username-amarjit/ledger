// Ledger data-access layer. The UI talks only to this module; it never builds
// HTTP requests itself. Storage today is GitHub (via the Ledger Worker); a
// future migration only needs a different implementation of this file.
//
// CONCURRENCY MODEL
//  - Every data file is held in memory together with the git blob SHA of the
//    exact bytes it was parsed from.
//  - A save applies one operation (model.applyOp) to the cached file and asks
//    the Worker to write it *only if* GitHub still has that blob SHA.
//  - If GitHub has a newer version (STALE), the latest file is fetched and the
//    same operation is re-applied. applyOp checks the version of the record
//    being changed, so this succeeds only when nobody else touched that record
//    (others' changes to other records are kept). Otherwise CONFLICT is thrown
//    and the caller shows the conflict dialog — never a silent overwrite.
//  - Writes from this browser are serialized (one at a time).
import * as M from "./model.js";

const SESSION_KEY = "ledger.session.v1";
const REQUEST_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 4;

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
        if (v && v.token && v.user && Date.parse(v.expiresAt) > Date.now()) return v;
      } catch {
        /* ignore */
      }
    }
    return null;
  }
  function writeSession(v, remember) {
    clearSession();
    const target = remember ? storage.local : storage.session;
    if (v && target) target.setItem(SESSION_KEY, JSON.stringify(v));
    session = v;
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

  async function request(method, path, { body, headers = {}, raw = false, auth = true } = {}) {
    const h = { ...headers };
    if (auth && session) h.Authorization = `Bearer ${session.token}`;
    if (body !== undefined && typeof body !== "string") {
      h["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    } else if (typeof body === "string" && !h["Content-Type"]) {
      h["Content-Type"] = "application/json; charset=utf-8";
    }
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: h, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      const offline = globalThis.navigator && globalThis.navigator.onLine === false;
      if (e && e.name === "TimeoutError") throw new M.LedgerError("TIMEOUT", "The server took too long to respond.");
      throw new M.LedgerError("OFFLINE", offline ? "You're offline." : "Can't reach the Ledger server.");
    }
    if (res.ok) return raw ? new Uint8Array(await res.arrayBuffer()) : res.json();
    let info = {};
    try {
      info = await res.json();
    } catch {
      /* non-JSON error */
    }
    if (res.status === 401 && auth) {
      clearSession();
      emit("auth", { reason: info.message });
    }
    const code = info.error || (res.status >= 500 ? "SERVER_ERROR" : "HTTP_ERROR");
    throw new M.LedgerError(code, info.message || `Request failed (${res.status}).`, { status: res.status, retryAfter: info.retryAfter });
  }

  // ------------------------------------------------------------ auth

  async function login(username, password, remember) {
    const out = await request("POST", "/api/login", { body: { username, password, remember: !!remember }, auth: false });
    writeSession(out, remember);
    return out.user;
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
    session = { ...session, user: out.user, expiresAt: out.expiresAt };
    return out.user;
  }

  // ------------------------------------------------------------ reading

  async function listFiles() {
    const out = await request("GET", "/api/files");
    return (out.files || []).filter((f) => M.isDataPath(f.path));
  }

  async function fetchFile(path, sha) {
    const bytes = await request("GET", `/api/blob/${sha}`, { raw: true });
    // Integrity: the bytes must hash to the blob SHA we asked for. That SHA is
    // also the precondition for the next write of this file.
    const actual = await M.gitBlobSha(bytes);
    if (actual !== sha) throw new M.LedgerError("INVALID_DATA", `Download of ${path} was corrupted. Please refresh.`, { path });
    const doc = M.parseDoc(path, new TextDecoder().decode(bytes));
    files.set(path, { sha, doc });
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
      await Promise.all(list.map((f) => fetchFile(f.path, f.sha)));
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
        await fetchFile(f.path, f.sha);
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

  async function reloadFile(path) {
    const entry = (await listFiles()).find((f) => f.path === path);
    if (!entry) files.delete(path);
    else if (!files.has(path) || files.get(path).sha !== entry.sha) await fetchFile(path, entry.sha);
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

  const stripMeta = (r) => {
    if (!r) return r;
    const { version, createdAt, createdBy, updatedAt, updatedBy, deletedAt, deletedBy, totals, ...rest } = r;
    return rest;
  };
  const sameContent = (a, b) => M.canonicalJSON(stripMeta(a)) === M.canonicalJSON(stripMeta(b));

  // Did a write whose response we never received actually land?
  function landed(path, op, res) {
    const f = files.get(path);
    if (!f) return false;
    const r = res.record;
    if (op.type === "settings.save") return f.doc.version === r.version && f.doc.updatedAt === r.updatedAt;
    const list = f.doc.templates || f.doc.customers || f.doc.invoices || [];
    const cur = list.find((x) => x.id === (r && r.id));
    if (op.type.endsWith(".purge") || op.type === "template.delete" || op.type === "customer.delete") return !cur;
    return !!cur && cur.version === r.version && cur.updatedAt === r.updatedAt && cur.updatedBy === r.updatedBy;
  }

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  // Apply `op` to `path` and commit it. See CONCURRENCY MODEL at the top.
  function mutate(path, op, info = {}) {
    return enqueue(async () => {
      status("saving");
      try {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          const cached = files.get(path);
          const ctx = { user: session ? session.user.id : "unknown", now: M.nowISO() };
          let res;
          try {
            res = M.applyOp(cached ? structuredClone(cached.doc) : M.emptyDoc(path), op, ctx);
          } catch (e) {
            // Idempotency: a retried save that already reached GitHub (e.g.
            // after a lost response) shows up as "changed/exists by me" with
            // identical content — treat it as saved rather than a conflict.
            const cur = e.details && e.details.current;
            if (e.code === "CONFLICT" && cur && cur.updatedBy === ctx.user && op.record && sameContent(cur, op.record)) {
              status("saved", { commit: null });
              return { record: cur, commit: null, alreadySaved: true };
            }
            throw e;
          }
          const message = M.commitMessage(op, res, info);
          try {
            const out = await request("PUT", `/api/file?path=${encodeURIComponent(path)}&baseSha=${cached ? cached.sha : ""}`, {
              body: M.serializeDoc(res.doc),
              headers: { "X-Ledger-Message": encodeURIComponent(message) },
            });
            files.set(path, { sha: out.sha, doc: res.doc });
            reindex();
            emit("data", { paths: [path], source: "local" });
            status("saved", { commit: out.commit });
            return { record: res.record, commit: out.commit };
          } catch (e) {
            if (e.code === "STALE") {
              await reloadFile(path); // someone else committed; re-apply on the latest version
              emit("data", { paths: [path], source: "remote" });
              continue;
            }
            if (["OFFLINE", "TIMEOUT", "SERVER_ERROR", "GITHUB_UNAVAILABLE"].includes(e.code)) {
              // The request may have reached GitHub even though we got no answer.
              try {
                await reloadFile(path);
              } catch {
                throw new M.LedgerError("UNCERTAIN", "Couldn't confirm whether the save reached GitHub. Your changes are still here — check again when you're back online.", { cause: e.code });
              }
              if (landed(path, op, res)) {
                emit("data", { paths: [path], source: "local" });
                status("saved", { commit: null });
                return { record: res.record, commit: null };
              }
            }
            throw e;
          }
        }
        throw new M.LedgerError("BUSY", "The data kept changing while saving. Please try again.");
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

  async function currentSnapshot(templateId) {
    const t = template(templateId);
    return t ? M.makeSnapshot(t, settings()) : null;
  }

  function suggestInvoiceNumber(templateId) {
    const t = template(templateId);
    return t ? M.suggestInvoiceNumber(t, invoices({ all: true })) : "";
  }

  // Numbers are enforced atomically within a financial-year file; numbering is
  // continuous, so the UI also warns about a clash in another year.
  function numberClashElsewhere(record) {
    const target = M.invoicePath(M.fiscalYearOf(record.date, settings().fiscalYearStartMonth));
    return M.findNumberClash(invoices({ all: true }).filter((i) => invoiceLoc.get(i.id) !== target), record);
  }

  // ------------------------------------------------------------ commands

  const invoiceInfo = (snap) => {
    const s = settings();
    return { templateLabel: snap ? snap.label : "", currency: snap ? snap.currency : "₹", locale: s.locale, dateFormat: s.dateFormat };
  };

  const saveTemplate = (record, baseVersion) => mutate(M.PATHS.templates, { type: "template.save", record, baseVersion });
  const deleteTemplate = (id, baseVersion) => mutate(M.PATHS.templates, { type: "template.delete", id, baseVersion });
  const saveCustomer = (record, baseVersion) => mutate(M.PATHS.customers, { type: "customer.save", record, baseVersion });
  const deleteCustomer = (id, baseVersion) => mutate(M.PATHS.customers, { type: "customer.delete", id, baseVersion });
  const saveSettings = (record, baseVersion) => mutate(M.PATHS.settings, { type: "settings.save", record, baseVersion });

  // useCurrentTemplate: freeze the template as it is now (new invoices, or an
  // explicit "Update to current template"); otherwise keep the invoice's snapshot.
  async function saveInvoice({ record, baseVersion, useCurrentTemplate, originalNumber }) {
    const path = M.invoicePath(M.fiscalYearOf(record.date, settings().fiscalYearStartMonth));
    if (baseVersion != null) {
      const currentPath = invoiceLoc.get(record.id);
      if (currentPath && currentPath !== path) {
        throw new M.LedgerError("FY_CHANGE", "An invoice can't be moved to a different financial year by changing its date. Duplicate it with the new date instead, then delete this one.");
      }
    }
    let snapshot = null;
    let snapContent;
    if (useCurrentTemplate || baseVersion == null) {
      const t = template(record.templateId);
      if (!t) throw new M.LedgerError("TEMPLATE_MISSING", "This invoice's template no longer exists.");
      snapshot = await M.makeSnapshot(t, settings());
      snapContent = snapshot.content;
    } else {
      snapContent = snapshotOf(record);
    }
    const checkNumber = baseVersion == null || M.normalizeNumber(record.number) !== M.normalizeNumber(originalNumber);
    return mutate(path, { type: "invoice.save", record, baseVersion, snapshot, checkNumber }, invoiceInfo(snapContent));
  }

  function invoiceCommand(type) {
    return (id, baseVersion) => {
      const path = invoiceLoc.get(id);
      const inv = invoice(id);
      if (!path || !inv) return Promise.reject(new M.LedgerError("CONFLICT", "This invoice no longer exists.", { kind: "deleted", current: null, entity: "invoice" }));
      return mutate(path, { type, id, baseVersion }, invoiceInfo(snapshotOf(inv)));
    };
  }

  // First run on an empty data repository.
  async function setupRepository({ starterTemplate } = {}) {
    await saveSettings({ ...M.DEFAULT_SETTINGS }, 0);
    if (starterTemplate) await saveTemplate(starterTemplate, null);
  }

  return {
    on,
    get user() {
      return session ? session.user : null;
    },
    hasSession: () => !!session,
    login,
    logout,
    checkSession,
    loadAll,
    refreshIfChanged,
    isEmpty,
    settings,
    templates,
    template,
    customers,
    customer,
    invoices,
    invoice,
    snapshotOf,
    currentSnapshot,
    suggestInvoiceNumber,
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
    setupRepository,
  };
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
