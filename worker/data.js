// Ledger data API: per-user filtered reads and server-side operations.
//
// SECURITY: the browser never sends or receives whole data files any more. It
// receives only the records the signed-in user may see, and it sends
// operations ("save invoice X based on version 3"). This module applies them
// to the latest file with the same pure functions the app uses
// (js/model.js), after checking permissions, and commits the result.
//
// CONCURRENCY: unchanged in principle. Each operation is applied to the file
// as it is on GitHub now and written only if GitHub still has that exact
// version (blob SHA). If someone else committed in between, the operation is
// re-applied to the newer file; record versions turn a real clash into a
// CONFLICT instead of a silent overwrite.
import * as M from "../js/model.js";
import { HttpError, str, requireKV } from "./common.js";
import { listFiles, getBlobText, putFile } from "./github.js";
import { legacyOwner, getUser, requireAdmin } from "./auth.js";

const MAX_ATTEMPTS = 4;
const CACHE_LIMIT = 24;

// Parsed files by blob SHA (immutable), kept per Worker instance to save CPU
// and GitHub calls. Cached documents are never mutated.
const parsed = new Map();
function cachePut(key, doc) {
  parsed.delete(key);
  parsed.set(key, doc);
  while (parsed.size > CACHE_LIMIT) parsed.delete(parsed.keys().next().value);
}

const ERROR_STATUS = {
  CONFLICT: 409,
  NUMBER_TAKEN: 409,
  SNAPSHOT_MISSING: 409,
  INVALID_DATA: 422,
  VALIDATION: 400,
  FY_CHANGE: 400,
  TEMPLATE_MISSING: 400,
  INVALID_OP: 400,
  INVALID_DATE: 400,
  INVALID_PATH: 400,
};

// LedgerError → HttpError, without details the user isn't allowed to see.
function toHttp(e, user, owner) {
  if (!(e instanceof M.LedgerError)) return e;
  const d = e.details || {};
  const extra = {};
  if (e.code === "CONFLICT") {
    extra.kind = d.kind;
    extra.entity = d.entity;
    if (d.current && M.canSee(user, d.current, owner)) extra.current = d.current;
  } else if (e.code === "NUMBER_TAKEN") {
    extra.next = d.next || null;
    extra.clash = d.clash && M.canSee(user, d.clash, owner) ? d.clash : d.clash ? { number: d.clash.number, hidden: true } : null;
  } else if (e.code === "INVALID_DATA") {
    extra.path = d.path;
  }
  return new HttpError(ERROR_STATUS[e.code] || 400, e.code, e.message, extra);
}

const forbidden = (msg = "You can't change that.") => new HttpError(403, "FORBIDDEN", msg);

async function readDoc(env, files, path) {
  const f = files.find((x) => x.path === path);
  if (!f) return { sha: null, doc: M.emptyDoc(path) };
  const key = `${path}@${f.sha}`;
  let doc = parsed.get(key);
  if (!doc) {
    doc = M.parseDoc(path, await getBlobText(env, f.sha));
    cachePut(key, doc);
  }
  return { sha: f.sha, doc };
}

const settingsOf = async (env, files) => ({ ...M.DEFAULT_SETTINGS, ...(await readDoc(env, files, M.PATHS.settings)).doc });

// Only what this user may see. Admins see everything.
export function visibleDoc(path, doc, user, owner) {
  if (M.isAdmin(user)) return doc;
  const see = (r) => M.canSee(user, r, owner);
  switch (M.docKind(path)) {
    case "templates":
      return { ...doc, templates: doc.templates.filter(see) };
    case "customers":
      return { ...doc, customers: doc.customers.filter(see) };
    case "connections":
      return { ...doc, connections: doc.connections.filter(see) };
    case "invoices": {
      const invoices = doc.invoices.filter(see);
      const snapshots = {};
      for (const inv of invoices) if (doc.snapshots[inv.snapshotId]) snapshots[inv.snapshotId] = doc.snapshots[inv.snapshotId];
      return { ...doc, invoices, snapshots };
    }
    default:
      return doc;
  }
}

// ------------------------------------------------------------ reads

export async function handleFiles(env) {
  return { files: (await listFiles(env)).map(({ path, sha }) => ({ path, sha })) };
}

// Connections as shown to users: plus whether a mailbox password is stored
// (never the password itself).
async function withSecretFlags(env, path, doc) {
  if (path !== M.PATHS.connections) return doc;
  const kv = requireKV(env);
  const connections = await Promise.all(doc.connections.map(async (c) => ({ ...c, secretSet: c.type === "email" ? !!(await kv.get(`conn-secret:${c.id}`)) : false })));
  return { ...doc, connections };
}

export async function handleDoc(env, user, url) {
  const path = url.searchParams.get("path") || "";
  if (!M.isDataPath(path)) throw new HttpError(400, "INVALID_PATH", "Unknown data file.");
  const owner = legacyOwner(env);
  try {
    const files = await listFiles(env);
    const { sha, doc } = await readDoc(env, files, path);
    return { path, sha, doc: await withSecretFlags(env, path, visibleDoc(path, doc, user, owner)) };
  } catch (e) {
    throw toHttp(e, user, owner);
  }
}

// For send.js: the current version of a file, as the server sees it (unfiltered).
export async function loadDoc(env, path) {
  const files = await listFiles(env);
  return { files, ...(await readDoc(env, files, path)) };
}

// Appends to an invoice's send log and commits it. The log is server-managed
// and doesn't change the invoice's version, so nobody editing it gets a conflict.
export async function recordSend(env, user, path, invoiceId, entry, message) {
  const owner = legacyOwner(env);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { sha, doc: current } = await loadDoc(env, path);
    const doc = structuredClone(current);
    const idx = doc.invoices.findIndex((i) => i.id === invoiceId);
    if (idx < 0) throw new HttpError(409, "CONFLICT", "The invoice was deleted meanwhile; the send couldn't be recorded.");
    const inv = doc.invoices[idx];
    if (!M.canSee(user, inv, owner)) throw forbidden();
    doc.invoices[idx] = { ...inv, sends: [...(Array.isArray(inv.sends) ? inv.sends : []), entry].slice(-50) };
    try {
      const written = await putFile(env, user, path, M.serializeDoc(doc), sha, message);
      cachePut(`${path}@${written.sha}`, doc);
      return { path, sha: written.sha, prevSha: sha, commit: written.commit, record: doc.invoices[idx] };
    } catch (e) {
      if (e.code === "STALE") continue;
      throw e;
    }
  }
  throw new HttpError(409, "BUSY", "The data kept changing; the send couldn't be recorded.");
}

// ------------------------------------------------------------ numbering

const templatesMap = (doc) => new Map(doc.templates.map((t) => [t.id, t]));

// Next number in the template owner's bill book: this financial year and the
// one before (numbering continues across years).
async function suggestNumber(env, files, tpl, book, fy, fyDoc, tById, owner) {
  const prevFy = M.previousFiscalYear(fy);
  const prev = prevFy ? (await readDoc(env, files, M.invoicePath(prevFy))).doc.invoices : [];
  const inBook = [...fyDoc.invoices, ...prev].filter((i) => M.bookOf(i, tById, owner) === book);
  return M.suggestInvoiceNumber(tpl, inBook);
}

export async function handleNextNumber(env, user, body) {
  const owner = legacyOwner(env);
  try {
    const files = await listFiles(env);
    const settings = await settingsOf(env, files);
    const tById = templatesMap((await readDoc(env, files, M.PATHS.templates)).doc);
    const tpl = tById.get(str(body.templateId, 100));
    if (!tpl || !M.canSee(user, tpl, owner)) throw new HttpError(404, "TEMPLATE_MISSING", "That template isn't available.");
    const date = M.isISODate(body.date) ? body.date : M.todayISO();
    const fy = M.fiscalYearOf(date, settings.fiscalYearStartMonth);
    const fyDoc = (await readDoc(env, files, M.invoicePath(fy))).doc;
    return { number: await suggestNumber(env, files, tpl, M.ownerOf(tpl, owner), fy, fyDoc, tById, owner) };
  } catch (e) {
    throw toHttp(e, user, owner);
  }
}

// ------------------------------------------------------------ operations

const SAVE_LIST = { "template.save": "templates", "customer.save": "customers", "connection.save": "connections" };
const DELETE_LIST = { "template.delete": "templates", "customer.delete": "customers", "connection.delete": "connections" };
const INVOICE_COMMANDS = new Set(["invoice.delete", "invoice.restore", "invoice.purge"]);
const SHARE_KINDS = { template: ["templates", M.PATHS.templates], customer: ["customers", M.PATHS.customers], connection: ["connections", M.PATHS.connections], invoice: ["invoices", null] };

// The client's record minus server-managed fields, plus the server's values.
function withManaged(record, existing, user, owner, extra = {}) {
  const out = {};
  for (const [k, v] of Object.entries(record || {})) if (!M.MANAGED_FIELDS.includes(k)) out[k] = v;
  if (existing) {
    for (const k of M.MANAGED_FIELDS) if (existing[k] !== undefined) out[k] = existing[k];
    out.ownerId = M.ownerOf(existing, owner);
    if (!Array.isArray(out.sharedWith)) out.sharedWith = [];
  } else {
    out.ownerId = user.id;
    out.sharedWith = [];
  }
  return { ...out, ...extra };
}

function guardExisting(list, id, user, owner) {
  const existing = list.find((r) => r.id === id) || null;
  if (existing && !M.canEdit(user, existing, owner)) {
    throw forbidden(M.canSee(user, existing, owner) ? "This was shared with you to use only; ask the admin to change it." : undefined);
  }
  return existing;
}

function invoicePathFor(record, settings) {
  return M.invoicePath(M.fiscalYearOf(record.date, settings.fiscalYearStartMonth));
}

// Works out which file an operation changes (before reading it).
async function targetPath(env, files, body, op) {
  if (op.type === "settings.save") return M.PATHS.settings;
  if (SAVE_LIST[op.type]) return M.PATHS[SAVE_LIST[op.type]];
  if (DELETE_LIST[op.type]) return M.PATHS[DELETE_LIST[op.type]];
  const given = str(body.path, 100);
  const invoiceFile = (p) => {
    if (!M.INVOICE_PATH_RE.test(p)) throw new HttpError(400, "INVALID_PATH", "Unknown invoice file.");
    return p;
  };
  if (op.type === "invoice.save") {
    if (op.baseVersion == null) return invoicePathFor(op.record || {}, await settingsOf(env, files));
    return invoiceFile(given);
  }
  if (INVOICE_COMMANDS.has(op.type)) return invoiceFile(given);
  if (op.type === "share") {
    const kind = SHARE_KINDS[op.kind];
    if (!kind) throw new HttpError(400, "INVALID_OP", "Unknown kind of record.");
    return kind[1] || invoiceFile(given);
  }
  throw new HttpError(400, "INVALID_OP", "Unknown operation.");
}

function invoiceInfo(snap, settings) {
  return { templateLabel: snap ? snap.label : "", currency: snap ? snap.currency : "₹", locale: settings.locale, dateFormat: settings.dateFormat };
}

const recordLabel = (kind, r) =>
  kind === "invoice" ? `invoice ${r.number}` : kind === "template" ? `${r.label} template` : kind === "connection" ? `connection ${r.name}` : `customer ${r.name}`;

async function applyShare(env, user, doc, op, owner) {
  requireAdmin(user);
  const [listKey] = SHARE_KINDS[op.kind];
  const idx = doc[listKey].findIndex((r) => r.id === op.id);
  if (idx < 0) throw new HttpError(404, "NOT_FOUND", "That record no longer exists.");
  const rec = doc[listKey][idx];
  const recOwner = M.ownerOf(rec, owner);
  const wanted = [...new Set((Array.isArray(op.sharedWith) ? op.sharedWith : []).map((u) => str(u, 64).toLowerCase()))].filter((u) => u && u !== recOwner);
  const users = await Promise.all(wanted.map((id) => getUser(env, id)));
  const missing = wanted.filter((_, i) => !users[i]);
  if (missing.length) throw new HttpError(400, "VALIDATION", `Unknown user(s): ${missing.join(", ")}.`);
  const before = Array.isArray(rec.sharedWith) ? rec.sharedWith : [];
  const after = wanted.sort();
  // Sharing changes who may see a record, not its content: no version bump,
  // so nobody editing it gets a conflict.
  doc[listKey][idx] = { ...rec, ownerId: recOwner, sharedWith: after };
  const name = (id) => (users[wanted.indexOf(id)] || {}).name || id;
  const added = after.filter((u) => !before.includes(u));
  const removed = before.filter((u) => !after.includes(u));
  const label = recordLabel(op.kind, rec);
  let message;
  if (added.length && !removed.length) message = `Share ${label} with ${added.map(name).join(", ")}`;
  else if (removed.length && !added.length) message = `Stop sharing ${label} with ${removed.join(", ")}`;
  else message = `Change sharing of ${label}`;
  message += `\n\nShared with: ${after.length ? after.map(name).join(", ") : "nobody"}`;
  return { res: { doc, record: doc[listKey][idx] }, message, unchanged: !added.length && !removed.length };
}

// SECURITY: a connection record is public within Ledger and lands in Git, so
// only these fields are kept (never a password; that lives encrypted in KV).
function connectionFields(r = {}) {
  const e = r.email || {};
  const out = { id: str(r.id, 100), type: r.type === "whatsapp" ? "whatsapp" : "email", name: str(r.name, 80) };
  if (out.type === "email") out.email = { address: str(e.address, 200).toLowerCase(), fromName: str(e.fromName, 100), replyTo: str(e.replyTo, 200).toLowerCase() };
  else out.whatsapp = { note: str((r.whatsapp || {}).note, 200) };
  return out;
}

// Applies one operation to a fresh copy of the current file.
async function applyToDoc(env, user, files, path, doc, op, owner, ctx) {
  if (op.type === "share") return applyShare(env, user, doc, op, owner);
  if (op.type === "settings.save") {
    requireAdmin(user);
    const res = M.applyOp(doc, op, ctx);
    return { res, message: M.commitMessage(op, res) };
  }
  if (SAVE_LIST[op.type]) {
    const list = doc[SAVE_LIST[op.type]];
    const existing = guardExisting(list, op.record && op.record.id, user, owner);
    const record = op.type === "connection.save" ? connectionFields(op.record) : op.record;
    const next = { type: op.type, baseVersion: op.baseVersion, record: withManaged(record, existing, user, owner) };
    const res = M.applyOp(doc, next, ctx);
    return { res, message: M.commitMessage(next, res) };
  }
  if (DELETE_LIST[op.type]) {
    guardExisting(doc[DELETE_LIST[op.type]], op.id, user, owner);
    const res = M.applyOp(doc, { type: op.type, id: op.id, baseVersion: op.baseVersion }, ctx);
    return { res, message: M.commitMessage(op, res) };
  }
  const settings = await settingsOf(env, files);
  if (INVOICE_COMMANDS.has(op.type)) {
    guardExisting(doc.invoices, op.id, user, owner);
    const before = doc.invoices.find((i) => i.id === op.id);
    const info = invoiceInfo(before && doc.snapshots[before.snapshotId], settings);
    const res = M.applyOp(doc, { type: op.type, id: op.id, baseVersion: op.baseVersion }, ctx);
    return { res, message: M.commitMessage(op, res, info) };
  }

  // invoice.save
  const rec = op.record || {};
  const existing = guardExisting(doc.invoices, rec.id, user, owner);
  if (!existing && op.baseVersion != null) throw new M.LedgerError("CONFLICT", "This invoice was deleted by someone else since you opened it.", { kind: "deleted", current: null, entity: "invoice" });
  if (!M.isISODate(rec.date)) throw new M.LedgerError("VALIDATION", "Can't save: needs a valid date.");
  if (existing && invoicePathFor(rec, settings) !== path) {
    throw new M.LedgerError("FY_CHANGE", "An invoice can't be moved to a different financial year by changing its date. Duplicate it with the new date instead, then delete this one.");
  }
  const tById = templatesMap((await readDoc(env, files, M.PATHS.templates)).doc);
  const tpl = tById.get(rec.templateId) || null;
  const templateChanged = !!existing && existing.templateId !== rec.templateId;
  const needSnapshot = !existing || op.useCurrentTemplate === true || templateChanged;
  let snapshot = null;
  if (needSnapshot) {
    if (!tpl || !M.canSee(user, tpl, owner)) throw new M.LedgerError("TEMPLATE_MISSING", "This invoice's template no longer exists or isn't available to you.");
    snapshot = await M.makeSnapshot(tpl, settings);
  }
  if (rec.customerId && (!existing || existing.customerId !== rec.customerId)) {
    const cust = (await readDoc(env, files, M.PATHS.customers)).doc.customers.find((c) => c.id === rec.customerId);
    if (!cust || !M.canSee(user, cust, owner)) throw forbidden("That customer isn't available to you.");
  }
  const book = !existing || templateChanged ? M.ownerOf(tpl, owner) : M.bookOf(existing, tById, owner);
  const record = withManaged(rec, existing, user, owner, { book });
  // An invoice can only point at its own frozen template copy.
  if (!needSnapshot) record.snapshotId = existing.snapshotId;
  let renumbered = null;
  const bookChanged = !!existing && M.bookOf(existing, tById, owner) !== book;
  if (!existing || bookChanged || M.normalizeNumber(record.number) !== M.normalizeNumber(existing.number)) {
    const inBook = doc.invoices.filter((i) => M.bookOf(i, tById, owner) === book);
    const clash = M.findNumberClash(inBook, record);
    if (clash) {
      const fy = M.INVOICE_PATH_RE.exec(path)[1];
      const next = tpl ? await suggestNumber(env, files, tpl, book, fy, doc, tById, owner) : null;
      // CONCURRENCY: someone took the proposed number a moment ago; a number
      // the user didn't type is simply moved on to the next free one.
      if (op.autoNumber === true && !existing && next) {
        renumbered = { from: record.number, to: next };
        record.number = next;
      } else {
        throw new M.LedgerError("NUMBER_TAKEN", `Invoice number ${record.number} is already used.`, { clash, next });
      }
    }
  }
  const next = { type: "invoice.save", record, baseVersion: op.baseVersion, snapshot, checkNumber: false };
  const res = M.applyOp(doc, next, ctx);
  const info = invoiceInfo(snapshot ? snapshot.content : doc.snapshots[res.record.snapshotId], settings);
  return { res, message: M.commitMessage(next, res, info), renumbered };
}

export async function handleOp(env, user, body) {
  const op = body.op && typeof body.op === "object" ? body.op : {};
  const owner = legacyOwner(env);
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const files = await listFiles(env);
      const path = await targetPath(env, files, body, op);
      const cur = await readDoc(env, files, path);
      const ctx = { user: user.id, now: M.nowISO() };
      let out;
      try {
        out = await applyToDoc(env, user, files, path, structuredClone(cur.doc), op, owner, ctx);
      } catch (e) {
        // Idempotency: a retried save that already reached GitHub (e.g. after a
        // lost response) shows up as "changed by me" with identical content.
        const current = e.details && e.details.current;
        if (e.code === "CONFLICT" && current && current.updatedBy === user.id && op.record && M.sameContent(current, op.record)) {
          return { path, sha: cur.sha, prevSha: cur.sha, commit: null, alreadySaved: true, record: current, doc: await withSecretFlags(env, path, visibleDoc(path, cur.doc, user, owner)) };
        }
        throw e;
      }
      if (out.unchanged) return { path, sha: cur.sha, prevSha: cur.sha, commit: null, record: out.res.record, doc: await withSecretFlags(env, path, visibleDoc(path, cur.doc, user, owner)) };
      try {
        const text = M.serializeDoc(out.res.doc);
        const written = await putFile(env, user, path, text, cur.sha, out.message);
        cachePut(`${path}@${written.sha}`, out.res.doc);
        // A deleted connection's mailbox password goes too.
        if (op.type === "connection.delete") await requireKV(env).delete(`conn-secret:${op.id}`);
        return {
          path,
          sha: written.sha,
          prevSha: cur.sha,
          commit: written.commit,
          record: out.res.record && M.canSee(user, out.res.record, owner) ? out.res.record : null,
          renumbered: out.renumbered || null,
          doc: await withSecretFlags(env, path, visibleDoc(path, out.res.doc, user, owner)),
        };
      } catch (e) {
        if (e.code === "STALE") continue; // someone else committed; re-apply to the newer file
        throw e;
      }
    }
    throw new HttpError(409, "BUSY", "The data kept changing while saving. Please try again.");
  } catch (e) {
    throw toHttp(e, user, owner);
  }
}
