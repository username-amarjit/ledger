// Ledger data model — pure functions only (no DOM, no network).
// Shared by the browser app, the migration tool and the Node tests.
import "./filters.js";

const F = globalThis.LedgerFilters;

export const SCHEMA_VERSION = 1;
export const PATHS = Object.freeze({
  settings: "data/settings.json",
  templates: "data/templates.json",
  customers: "data/customers.json",
  connections: "data/connections.json",
  invoicesDir: "data/invoices/",
});
export const INVOICE_PATH_RE = /^data\/invoices\/(\d{4}(?:-\d{2})?)\.json$/;

export const DEFAULT_SETTINGS = Object.freeze({
  locale: "en-IN",
  dateFormat: "DD/MM/YYYY",
  fiscalYearStartMonth: 4,
});

export class LedgerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- ids & time

const ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
export function newId(prefix) {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += ID_ALPHABET[b % 36];
  return `${prefix}_${s}`;
}

export function nowISO() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

const pad2 = (n) => String(n).padStart(2, "0");

// Local calendar date (the original app used UTC, which shows yesterday's
// date in India before 05:30).
export function toISODate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
export function todayISO() {
  return toISODate(new Date());
}
export function isISODate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = parseISODate(s);
  return !!d && toISODate(d) === s;
}
export function parseISODate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return isNaN(d) ? null : d;
}
export function addDaysISO(iso, days) {
  const d = parseISODate(iso) || new Date();
  d.setDate(d.getDate() + (parseInt(days, 10) || 0));
  return toISODate(d);
}
// Same day next month, clamped to the month's last day (as in the original app).
export function addMonthISO(iso) {
  const d = parseISODate(iso) || new Date();
  const day = d.getDate();
  const r = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  const last = new Date(r.getFullYear(), r.getMonth() + 1, 0).getDate();
  r.setDate(Math.min(day, last));
  return toISODate(r);
}
export function monthLabel(iso) {
  const d = parseISODate(iso) || new Date();
  return `${F.MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

// Financial year label for a date: "2026-27" (April start) or "2026" (January).
export function fiscalYearOf(iso, startMonth = DEFAULT_SETTINGS.fiscalYearStartMonth) {
  const d = parseISODate(iso);
  if (!d) throw new LedgerError("INVALID_DATE", `Invalid date: ${iso}`);
  const sm = Number(startMonth) || 1;
  if (sm === 1) return String(d.getFullYear());
  const start = d.getMonth() + 1 >= sm ? d.getFullYear() : d.getFullYear() - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}
export function invoicePath(fy) {
  return `${PATHS.invoicesDir}${fy}.json`;
}
export function isDataPath(path) {
  return path === PATHS.settings || path === PATHS.templates || path === PATHS.customers || path === PATHS.connections || INVOICE_PATH_RE.test(path);
}

// ---------------------------------------------------------------- money

export const round2 = F.round2;
export const formatMoney = F.formatMoney;
export const formatDate = F.formatDate;
export const escapeHtml = F.escapeHtml;

export function cleanItems(items) {
  return (items || [])
    .map((it) => ({
      code: String(it.code ?? "").trim(),
      name: String(it.name ?? ""),
      qty: F.toNumber(it.qty),
      rate: F.toNumber(it.rate),
      tax: F.toNumber(it.tax),
    }))
    .filter((it) => !(it.name.trim() === "" && it.code === "" && it.qty === 0 && it.rate === 0));
}

// Same arithmetic as the original app (line amount = qty × rate, tax per line),
// rounded to paise for storage/display.
export function computeTotals(items) {
  let subtotal = 0;
  let tax = 0;
  for (const it of items || []) {
    const amt = F.toNumber(it.qty) * F.toNumber(it.rate);
    subtotal += amt;
    tax += amt * (F.toNumber(it.tax) / 100);
  }
  return { subtotal: round2(subtotal), tax: round2(tax), grand: round2(subtotal + tax) };
}

// ---------------------------------------------------------------- hashing

export function canonicalJSON(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(",")}}`;
}

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(text) {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

// Git blob id of exact file bytes: sha1("blob <len>\0" + bytes). Used to verify
// downloaded content and as the precondition for the next write.
export async function gitBlobSha(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes));
  const header = new TextEncoder().encode(`blob ${data.length}\0`);
  const all = new Uint8Array(header.length + data.length);
  all.set(header, 0);
  all.set(data, header.length);
  return hex(await globalThis.crypto.subtle.digest("SHA-1", all));
}

// ---------------------------------------------------------------- documents

export function docKind(path) {
  if (path === PATHS.settings) return "settings";
  if (path === PATHS.templates) return "templates";
  if (path === PATHS.customers) return "customers";
  if (path === PATHS.connections) return "connections";
  if (INVOICE_PATH_RE.test(path)) return "invoices";
  throw new LedgerError("INVALID_PATH", `Not a Ledger data file: ${path}`);
}

export function emptyDoc(path) {
  const kind = docKind(path);
  if (kind === "settings") return { schemaVersion: SCHEMA_VERSION, version: 0, ...DEFAULT_SETTINGS };
  if (kind === "templates") return { schemaVersion: SCHEMA_VERSION, templates: [] };
  if (kind === "customers") return { schemaVersion: SCHEMA_VERSION, customers: [] };
  if (kind === "connections") return { schemaVersion: SCHEMA_VERSION, connections: [] };
  return { schemaVersion: SCHEMA_VERSION, fiscalYear: INVOICE_PATH_RE.exec(path)[1], snapshots: {}, invoices: [] };
}

export function serializeDoc(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

// Parses and structurally checks a data file. Throws INVALID_DATA with the
// path so the UI can say exactly which file is broken.
export function parseDoc(path, text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new LedgerError("INVALID_DATA", `${path} is not valid JSON (${e.message}).`, { path });
  }
  const problems = validateDoc(path, doc);
  if (problems.length) {
    throw new LedgerError("INVALID_DATA", `${path} has an unexpected structure: ${problems.slice(0, 3).join("; ")}`, { path, problems });
  }
  return doc;
}

export function validateDoc(path, doc) {
  const kind = docKind(path);
  const p = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["file must contain a JSON object"];
  if (typeof doc.schemaVersion !== "number") p.push("missing schemaVersion");
  else if (doc.schemaVersion > SCHEMA_VERSION) p.push(`schemaVersion ${doc.schemaVersion} is newer than this app supports`);
  const list = (key, check) => {
    if (!Array.isArray(doc[key])) return p.push(`"${key}" must be an array`);
    const ids = new Set();
    doc[key].forEach((r, i) => {
      if (!r || typeof r.id !== "string" || !r.id) p.push(`${key}[${i}] has no id`);
      else if (ids.has(r.id)) p.push(`duplicate id ${r.id}`);
      else ids.add(r.id);
      p.push(...check(r).map((m) => `${key}[${i}] ${m}`));
    });
  };
  if (kind === "templates") list("templates", validateTemplate);
  if (kind === "customers") list("customers", validateCustomer);
  if (kind === "connections") list("connections", validateConnection);
  if (kind === "invoices") {
    if (!doc.snapshots || typeof doc.snapshots !== "object" || Array.isArray(doc.snapshots)) p.push('"snapshots" must be an object');
    list("invoices", (r) => {
      const errs = validateInvoice(r);
      if (doc.snapshots && r.snapshotId && !doc.snapshots[r.snapshotId]) errs.push(`references missing snapshot ${r.snapshotId}`);
      return errs;
    });
  }
  if (kind === "settings") p.push(...validateSettings(doc));
  return p;
}

const isStr = (v) => typeof v === "string";
const isNum = (v) => typeof v === "number" && isFinite(v);

export function validateTemplate(t) {
  const e = [];
  if (!isStr(t.label) || !t.label.trim()) e.push("needs a label");
  if (!t.business || typeof t.business !== "object") e.push("needs business details");
  if (!isStr(t.layout)) e.push("needs a layout");
  if (!Array.isArray(t.customFields)) e.push("customFields must be an array");
  else {
    const keys = new Set();
    for (const f of t.customFields) {
      if (!isStr(f.key) || !/^[a-z0-9_]+$/.test(f.key)) e.push(`custom field key "${f.key}" is invalid`);
      else if (keys.has(f.key)) e.push(`duplicate custom field key "${f.key}"`);
      keys.add(f.key);
      if (f.scope !== "template" && f.scope !== "invoice") e.push(`custom field "${f.key}" has an invalid scope`);
    }
  }
  return e;
}

export function validateCustomer(c) {
  const e = isStr(c.name) && c.name.trim() ? [] : ["needs a name"];
  for (const [k, label] of [["sendTo", "invoice email"], ["sendCc", "CC email"]]) {
    if (c[k] && parseEmailList(c[k]).bad.length) e.push(`${label} "${parseEmailList(c[k]).bad[0]}" doesn't look right`);
  }
  if (c.whatsapp && !normalizePhone(c.whatsapp)) e.push("WhatsApp number should be like +91 98765 43210");
  return e;
}

// ---------------------------------------------------------------- connections + sending

export const EMAIL_RE = /^[^\s@"<>,;()\\[\]]+@[^\s@"<>,;()\\[\]]+\.[^\s@"<>,;()\\[\]]+$/;

// "a@x.com, b@y.com; c@z.com" → { ok: [...], bad: [...] }
export function parseEmailList(text) {
  const parts = String(text || "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  return { ok: parts.filter((p) => EMAIL_RE.test(p)), bad: parts.filter((p) => !EMAIL_RE.test(p)) };
}

// Digits with country code, for wa.me links: "+91 98765-43210" → "919876543210".
// A 10-digit number is taken as Indian (+91).
export function normalizePhone(text) {
  const digits = String(text || "").replace(/[^\d]/g, "");
  const full = digits.length === 10 ? `91${digits}` : digits.replace(/^0+/, "");
  return /^\d{11,15}$/.test(full) ? full : "";
}

export function validateConnection(c) {
  const e = [];
  if (!isStr(c.name) || !c.name.trim()) e.push("needs a name");
  if (c.type !== "email" && c.type !== "whatsapp") e.push("type must be email or whatsapp");
  if (c.type === "email") {
    if (!c.email || !EMAIL_RE.test(String(c.email.address || ""))) e.push("needs the Gmail address it sends from");
    if (c.email && c.email.replyTo && !EMAIL_RE.test(c.email.replyTo)) e.push("reply-to address doesn't look right");
  }
  return e;
}

// Default texts (templates can override them; every send can be edited).
export const DEFAULT_SEND = Object.freeze({
  emailSubject: "Invoice {{ invoice.number }} from {{ business.name }}",
  emailBody:
    "Dear {{ client.name }},\n\nPlease find attached invoice {{ invoice.number }} dated {{ invoice.date | date }} for {{ totals.grand | money }}.\n\nThank you,\n{{ business.name }}{% if business.phone %}\n{{ business.phone }}{% endif %}",
  whatsappMessage: "Invoice {{ invoice.number }} from {{ business.name }} for {{ totals.grand | money }}. The PDF is attached.",
});

// Where and how an invoice is sent by default: the template picks the
// connections and texts, the customer picks the recipients.
export function sendDefaults(template, customer, invoice) {
  const s = (template && template.send) || {};
  const c = customer || {};
  const to = parseEmailList(c.sendTo || c.email || (invoice && invoice.client && invoice.client.email) || "").ok;
  return {
    emailConnectionId: s.emailConnectionId || "",
    emailTo: to,
    emailCc: parseEmailList(c.sendCc || "").ok,
    emailSubject: s.emailSubject || DEFAULT_SEND.emailSubject,
    emailBody: s.emailBody || DEFAULT_SEND.emailBody,
    whatsappConnectionId: s.whatsappConnectionId || "",
    whatsappTo: c.whatsapp || "",
    whatsappMessage: s.whatsappMessage || DEFAULT_SEND.whatsappMessage,
  };
}

export function validateInvoice(inv) {
  const e = [];
  if (!isStr(inv.number) || !inv.number.trim()) e.push("needs an invoice number");
  if (!isISODate(inv.date)) e.push("needs a valid date");
  if (!isStr(inv.templateId)) e.push("needs a template");
  if (!isStr(inv.snapshotId)) e.push("needs a template snapshot");
  if (!inv.client || !isStr(inv.client.name) || !inv.client.name.trim()) e.push("needs a client name");
  if (!Array.isArray(inv.items)) e.push("items must be an array");
  else if (inv.items.some((it) => !isNum(it.qty) || !isNum(it.rate) || !isNum(it.tax))) e.push("items need numeric qty, rate and tax");
  return e;
}

export function validateSettings(s) {
  const e = [];
  if (!isStr(s.locale)) e.push("locale must be a string");
  if (!isStr(s.dateFormat)) e.push("dateFormat must be a string");
  if (![1, 4].includes(s.fiscalYearStartMonth) && !(s.fiscalYearStartMonth >= 1 && s.fiscalYearStartMonth <= 12)) e.push("fiscalYearStartMonth must be 1–12");
  return e;
}

// ---------------------------------------------------------------- snapshots
//
// HISTORICAL INTEGRITY: an invoice never renders from the live template. When
// it is first saved, everything render-relevant is frozen into a snapshot that
// lives in the same year file. Identical states share one snapshot (content
// hash), so a layout is stored once per file rather than once per invoice.

export function snapshotContent(template, settings = DEFAULT_SETTINGS) {
  const b = template.business || {};
  return {
    templateId: template.id,
    label: template.label || "",
    business: {
      name: b.name || "",
      address: b.address || "",
      phone: b.phone || "",
      email: b.email || "",
      taxid: b.taxid || "",
    },
    currency: template.currency ?? "₹",
    bank: template.bank || "",
    terms: template.terms || "",
    customFields: (template.customFields || []).map((f) => ({
      key: f.key,
      label: f.label || f.key,
      scope: f.scope === "invoice" ? "invoice" : "template",
      value: f.scope === "invoice" ? "" : f.value || "",
    })),
    layout: template.layout || "",
    locale: settings.locale || DEFAULT_SETTINGS.locale,
    dateFormat: settings.dateFormat || DEFAULT_SETTINGS.dateFormat,
  };
}

export async function snapshotIdOf(content) {
  return `snap_${(await sha256Hex(canonicalJSON(content))).slice(0, 16)}`;
}

// Returns {id, content} — content is what gets stored (plus capturedAt).
export async function makeSnapshot(template, settings) {
  const content = snapshotContent(template, settings);
  return { id: await snapshotIdOf(content), content: { ...content, capturedAt: nowISO() } };
}

export function pruneSnapshots(doc) {
  const used = new Set(doc.invoices.map((i) => i.snapshotId));
  for (const id of Object.keys(doc.snapshots)) if (!used.has(id)) delete doc.snapshots[id];
}

// ---------------------------------------------------------------- rendering

export function initials(name) {
  if (!name || !String(name).trim()) return "L";
  return String(name).trim().split(/\s+/).slice(0, 2).map((p) => p[0]).join("").toUpperCase();
}

// Same variables as the original app: business.*, client.*, invoice.*, items,
// totals.*, custom.*, currency, bank, terms, notes.
export function buildRenderContext(invoice, snap, { sampleMode = false } = {}) {
  const items = cleanItems(invoice.items);
  const custom = {};
  for (const f of snap.customFields || []) {
    const v = f.scope === "template" ? f.value || "" : (invoice.customValues || {})[f.key] || "";
    custom[f.key] = v || (sampleMode ? `Sample ${f.label}` : "");
  }
  const b = snap.business || {};
  const c = invoice.client || {};
  return {
    business: { name: b.name || "", address: b.address || "", phone: b.phone || "", email: b.email || "", taxid: b.taxid || "", initials: initials(b.name) },
    client: { name: c.name || "", address: c.address || "", email: c.email || "", taxid: c.taxid || "" },
    invoice: { number: invoice.number || "", date: invoice.date || "", period: invoice.period || "", duedate: invoice.duedate || "" },
    items,
    totals: computeTotals(items),
    custom,
    currency: snap.currency ?? "₹",
    bank: snap.bank || "",
    terms: snap.terms || "",
    notes: invoice.notes || "",
  };
}

export function renderOptions(snap, settings = DEFAULT_SETTINGS) {
  return {
    currency: snap.currency ?? "₹",
    locale: snap.locale || settings.locale || DEFAULT_SETTINGS.locale,
    dateFormat: snap.dateFormat || settings.dateFormat || DEFAULT_SETTINGS.dateFormat,
  };
}

// ---------------------------------------------------------------- history filters + reports

// Inclusive {from, to} ISO dates for a period preset; null means all time.
export function periodRange(preset, today = todayISO(), fyStartMonth = DEFAULT_SETTINGS.fiscalYearStartMonth) {
  const d = parseISODate(today) || new Date();
  const y = d.getFullYear();
  const m = d.getMonth(); // 0-based
  const range = (a, b) => ({ from: toISODate(a), to: toISODate(b) });
  const sm = (Number(fyStartMonth) || 1) - 1;
  const fyStart = m >= sm ? y : y - 1;
  switch (preset) {
    case "this-month":
      return range(new Date(y, m, 1), new Date(y, m + 1, 0));
    case "last-month":
      return range(new Date(y, m - 1, 1), new Date(y, m, 0));
    case "this-fy":
      return range(new Date(fyStart, sm, 1), new Date(fyStart + 1, sm, 0));
    case "last-fy":
      return range(new Date(fyStart - 1, sm, 1), new Date(fyStart, sm, 0));
    default:
      return null;
  }
}

export function invoiceSearchText(inv) {
  const c = inv.client || {};
  const items = (inv.items || []).map((it) => `${it.code || ""} ${it.name || ""}`).join(" ");
  return `${inv.number || ""} ${c.name || ""} ${c.taxid || ""} ${c.address || ""} ${items} ${inv.notes || ""} ${inv.period || ""}`.toLowerCase();
}

// filter: {query, templateId, from, to, minAmount, maxAmount}; every word of the
// query must appear somewhere (number, customer, GSTIN, address, items, notes).
export function filterInvoices(invoices, filter = {}) {
  const words = String(filter.query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const min = filter.minAmount === "" || filter.minAmount == null ? null : F.toNumber(filter.minAmount);
  const max = filter.maxAmount === "" || filter.maxAmount == null ? null : F.toNumber(filter.maxAmount);
  return (invoices || []).filter((inv) => {
    if (filter.templateId && inv.templateId !== filter.templateId) return false;
    if (filter.from && (inv.date || "") < filter.from) return false;
    if (filter.to && (inv.date || "") > filter.to) return false;
    if (min != null || max != null) {
      const grand = computeTotals(cleanItems(inv.items)).grand;
      if (min != null && grand < min) return false;
      if (max != null && grand > max) return false;
    }
    if (words.length) {
      const text = invoiceSearchText(inv);
      if (!words.every((w) => text.includes(w))) return false;
    }
    return true;
  });
}

// Totals per invoice, per month and per tax rate. Amounts use the same
// arithmetic as the invoices themselves (qty × rate, tax per line).
// currencyOf(inv) → the invoice's currency symbol (from its snapshot).
export function summarizeInvoices(invoices, currencyOf = () => "₹") {
  const out = { count: 0, subtotal: 0, tax: 0, grand: 0, currencies: [], months: [], rates: [], rows: [] };
  const months = new Map();
  const rates = new Map();
  const currencies = new Set();
  for (const inv of invoices || []) {
    const items = cleanItems(inv.items);
    const t = computeTotals(items);
    const byRate = new Map();
    for (const it of items) {
      const amt = it.qty * it.rate;
      const r = byRate.get(it.tax) || { taxable: 0, tax: 0 };
      r.taxable += amt;
      r.tax += amt * (it.tax / 100);
      byRate.set(it.tax, r);
    }
    for (const r of byRate.values()) {
      r.taxable = round2(r.taxable);
      r.tax = round2(r.tax);
    }
    out.rows.push({ invoice: inv, totals: t, byRate });
    out.count++;
    out.subtotal += t.subtotal;
    out.tax += t.tax;
    out.grand += t.grand;
    currencies.add(currencyOf(inv) ?? "₹");
    const key = String(inv.date || "").slice(0, 7);
    const mo = months.get(key) || { month: key, label: inv.date ? monthLabel(inv.date) : "No date", count: 0, subtotal: 0, tax: 0, grand: 0, byRate: new Map() };
    mo.count++;
    mo.subtotal += t.subtotal;
    mo.tax += t.tax;
    mo.grand += t.grand;
    for (const [rate, r] of byRate) {
      for (const target of [rates, mo.byRate]) {
        const acc = target.get(rate) || { rate, taxable: 0, tax: 0 };
        acc.taxable += r.taxable;
        acc.tax += r.tax;
        target.set(rate, acc);
      }
    }
    months.set(key, mo);
  }
  const fix = (o) => {
    for (const k of ["subtotal", "tax", "grand", "taxable"]) if (k in o) o[k] = round2(o[k]);
    return o;
  };
  fix(out);
  out.currencies = [...currencies];
  out.rates = [...rates.values()].map(fix).sort((a, b) => a.rate - b.rate);
  out.months = [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map((mo) => {
    for (const r of mo.byRate.values()) fix(r);
    return fix(mo);
  });
  return out;
}

const rateLabel = (rate) => `${rate}%`;

// SECURITY: spreadsheet apps treat cells starting with = + - @ as formulas;
// text cells that could be read that way get a leading apostrophe.
function csvCell(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v.toFixed(2) : "";
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCSV(rows) {
  return `${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// One row per invoice, with taxable value and tax split by rate.
// ctx: {templateLabelOf(inv), dateFormat}
export function invoicesCsv(summary, ctx = {}) {
  const fmt = (iso) => (iso ? formatDate(iso, ctx.dateFormat || DEFAULT_SETTINGS.dateFormat) : "");
  const rateCols = summary.rates.map((r) => r.rate);
  const header = ["Date", "Invoice number", "Template", "Customer", "Customer GSTIN", ...rateCols.flatMap((r) => [`Taxable @${rateLabel(r)}`, `Tax @${rateLabel(r)}`]), "Taxable value", "Tax", "Total"];
  const rows = summary.rows.map(({ invoice: inv, totals, byRate }) => [
    fmt(inv.date),
    inv.number || "",
    ctx.templateLabelOf ? ctx.templateLabelOf(inv) : "",
    (inv.client || {}).name || "",
    (inv.client || {}).taxid || "",
    ...rateCols.flatMap((r) => {
      const x = byRate.get(r);
      return [x ? x.taxable : 0, x ? x.tax : 0];
    }),
    totals.subtotal,
    totals.tax,
    totals.grand,
  ]);
  const total = ["Total", `${summary.count} invoices`, "", "", "", ...summary.rates.flatMap((r) => [r.taxable, r.tax]), summary.subtotal, summary.tax, summary.grand];
  return toCSV([header, ...rows, total]);
}

// One row per month, with taxable value and tax split by rate.
export function monthlyCsv(summary) {
  const rateCols = summary.rates.map((r) => r.rate);
  const header = ["Month", "Invoices", ...rateCols.flatMap((r) => [`Taxable @${rateLabel(r)}`, `Tax @${rateLabel(r)}`]), "Taxable value", "Tax", "Total"];
  const rows = summary.months.map((mo) => [
    mo.label,
    String(mo.count),
    ...rateCols.flatMap((r) => {
      const x = mo.byRate.get(r);
      return [x ? x.taxable : 0, x ? x.tax : 0];
    }),
    mo.subtotal,
    mo.tax,
    mo.grand,
  ]);
  const total = ["Total", String(summary.count), ...summary.rates.flatMap((r) => [r.taxable, r.tax]), summary.subtotal, summary.tax, summary.grand];
  return toCSV([header, ...rows, total]);
}

// ---------------------------------------------------------------- ownership + sharing
//
// SECURITY: these decide who may see and change records. The Worker enforces
// them on every request; the browser uses the same functions only to show or
// hide buttons. `user` is {id, role}; `legacyOwner` owns records saved before
// owners existed.

// Fields only the server sets; whatever a client sends for them is ignored.
export const MANAGED_FIELDS = ["ownerId", "sharedWith", "book", "sends"];

export const ownerOf = (rec, legacyOwner) => (rec && rec.ownerId) || legacyOwner || null;
export const isAdmin = (user) => !!user && user.role === "admin";
export function canSee(user, rec, legacyOwner) {
  if (!user || !rec) return false;
  return isAdmin(user) || ownerOf(rec, legacyOwner) === user.id || (Array.isArray(rec.sharedWith) && rec.sharedWith.includes(user.id));
}
export function canEdit(user, rec, legacyOwner) {
  if (!user || !rec) return false;
  return isAdmin(user) || ownerOf(rec, legacyOwner) === user.id;
}

// Invoice numbers are a "bill book" per template owner: everyone billing with
// a template draws from its owner's series.
export function bookOf(inv, templatesById, legacyOwner) {
  return (inv && inv.book) || ownerOf(templatesById && templatesById.get(inv.templateId), legacyOwner) || legacyOwner || null;
}

// The financial year before "2026-27" is "2025-26" (or "2025" before "2026").
export function previousFiscalYear(fy) {
  const m = /^(\d{4})(?:-(\d{2}))?$/.exec(String(fy || ""));
  if (!m) return null;
  const y = Number(m[1]) - 1;
  return m[2] === undefined ? String(y) : `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

export function stripMeta(r) {
  if (!r) return r;
  const out = { ...r };
  for (const k of ["version", "createdAt", "createdBy", "updatedAt", "updatedBy", "deletedAt", "deletedBy", "totals", ...MANAGED_FIELDS]) delete out[k];
  return out;
}
export const sameContent = (a, b) => canonicalJSON(stripMeta(a)) === canonicalJSON(stripMeta(b));

// ---------------------------------------------------------------- numbering

export function normalizeNumber(n) {
  return String(n ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

// Next number = template prefix + (highest number already used with that
// prefix + 1), keeping the zero-padding of earlier numbers. The prefix defines
// the numbering series: templates that share a prefix (e.g. two PREMNATH
// designs without one) continue the same sequence. Deleted invoices count
// (they can be restored), so a number is never handed out twice.
export function suggestInvoiceNumber(template, invoices) {
  const prefix = template?.numbering?.prefix ?? "";
  let max = 0;
  let width = 3;
  for (const inv of invoices || []) {
    const num = String(inv.number || "").trim();
    if (prefix && num.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
    const rest = num.slice(prefix.length);
    if (!/^\d+$/.test(rest)) continue;
    const n = parseInt(rest, 10);
    if (n > max) {
      max = n;
      width = rest.length;
    }
  }
  return prefix + String(max + 1).padStart(width, "0");
}

// An invoice number may be used only once per financial year, across all
// templates (one business can have several designs for the same bill book).
export function findNumberClash(invoices, { id, number }) {
  const n = normalizeNumber(number);
  return (invoices || []).find((o) => o.id !== id && normalizeNumber(o.number) === n) || null;
}

// ---------------------------------------------------------------- operations
//
// CONCURRENCY: every write is "apply this operation to the latest file". Each
// record carries an integer `version`; an update/delete names the version it
// was based on. If the record changed in between, the operation throws
// CONFLICT instead of overwriting. Changes to *other* records are untouched,
// so re-applying an operation to a newer file is a safe record-level merge.

const META = ["version", "createdAt", "createdBy", "updatedAt", "updatedBy", "deletedAt", "deletedBy"];

function conflict(kind, current, entity) {
  const what = { exists: "already exists", deleted: "was deleted", changed: "was changed" }[kind];
  return new LedgerError("CONFLICT", `This ${entity} ${what} by someone else since you opened it.`, { kind, current, entity });
}

function upsert(list, op, ctx, entity, validate, extraMeta = () => ({})) {
  const idx = list.findIndex((r) => r.id === op.record.id);
  const existing = idx >= 0 ? list[idx] : null;
  if (op.baseVersion == null) {
    if (existing) throw conflict("exists", existing, entity);
  } else {
    if (!existing) throw conflict("deleted", null, entity);
    if (existing.version !== op.baseVersion) throw conflict("changed", existing, entity);
  }
  const fields = {};
  for (const [k, v] of Object.entries(op.record)) if (k !== "id" && !META.includes(k)) fields[k] = v;
  const out = {
    id: op.record.id,
    ...fields,
    version: existing ? existing.version + 1 : 1,
    createdAt: existing ? existing.createdAt : ctx.now,
    createdBy: existing ? existing.createdBy : ctx.user,
    updatedAt: ctx.now,
    updatedBy: ctx.user,
    ...extraMeta(existing),
  };
  const errors = validate(out);
  if (errors.length) throw new LedgerError("VALIDATION", `Can't save: ${errors.join("; ")}.`, { errors });
  if (existing) list[idx] = out;
  else list.push(out);
  return { record: out, before: existing };
}

function locate(list, op, ctx, entity) {
  const idx = list.findIndex((r) => r.id === op.id);
  if (idx < 0) throw conflict("deleted", null, entity);
  if (list[idx].version !== op.baseVersion) throw conflict("changed", list[idx], entity);
  return idx;
}

function touch(rec, ctx, changes) {
  return { ...rec, ...changes, version: rec.version + 1, updatedAt: ctx.now, updatedBy: ctx.user };
}

// Mutates and returns `doc`; callers pass a fresh copy.
export function applyOp(doc, op, ctx) {
  switch (op.type) {
    case "settings.save": {
      if ((doc.version || 0) !== (op.baseVersion || 0)) throw conflict("changed", doc, "settings");
      const next = { schemaVersion: SCHEMA_VERSION, ...doc, ...op.record, version: (doc.version || 0) + 1, updatedAt: ctx.now, updatedBy: ctx.user };
      const errors = validateSettings(next);
      if (errors.length) throw new LedgerError("VALIDATION", `Can't save settings: ${errors.join("; ")}.`);
      return { doc: next, record: next, before: doc };
    }
    case "template.save":
      return { doc, ...upsert(doc.templates, op, ctx, "template", validateTemplate) };
    case "customer.save":
      return { doc, ...upsert(doc.customers, op, ctx, "customer", validateCustomer) };
    case "connection.save":
      return { doc, ...upsert(doc.connections, op, ctx, "connection", validateConnection) };
    case "template.delete":
    case "customer.delete":
    case "connection.delete": {
      const key = { "template.delete": "templates", "customer.delete": "customers", "connection.delete": "connections" }[op.type];
      const idx = locate(doc[key], op, ctx, op.type.split(".")[0]);
      const [before] = doc[key].splice(idx, 1);
      return { doc, record: before, before };
    }
    case "invoice.save": {
      const rec = { ...op.record, items: cleanItems(op.record.items) };
      rec.totals = computeTotals(rec.items);
      if (op.checkNumber) {
        const clash = findNumberClash(doc.invoices, rec);
        if (clash) throw new LedgerError("NUMBER_TAKEN", `Invoice number ${rec.number} is already used.`, { clash });
      }
      if (op.snapshot) {
        if (!doc.snapshots[op.snapshot.id]) doc.snapshots[op.snapshot.id] = op.snapshot.content;
        rec.snapshotId = op.snapshot.id;
      } else if (!doc.snapshots[rec.snapshotId]) {
        throw new LedgerError("SNAPSHOT_MISSING", "This invoice's frozen template copy is missing from the file.");
      }
      const res = upsert(doc.invoices, { ...op, record: rec }, ctx, "invoice", validateInvoice, (existing) => ({
        deletedAt: existing ? existing.deletedAt ?? null : null,
        deletedBy: existing ? existing.deletedBy ?? null : null,
      }));
      pruneSnapshots(doc);
      return { doc, ...res };
    }
    case "invoice.delete":
    case "invoice.restore": {
      const idx = locate(doc.invoices, op, ctx, "invoice");
      const before = doc.invoices[idx];
      const del = op.type === "invoice.delete";
      doc.invoices[idx] = touch(before, ctx, { deletedAt: del ? ctx.now : null, deletedBy: del ? ctx.user : null });
      return { doc, record: doc.invoices[idx], before };
    }
    case "invoice.purge": {
      const idx = locate(doc.invoices, op, ctx, "invoice");
      const [before] = doc.invoices.splice(idx, 1);
      pruneSnapshots(doc);
      return { doc, record: before, before };
    }
    default:
      throw new LedgerError("INVALID_OP", `Unknown operation ${op.type}`);
  }
}

// ---------------------------------------------------------------- commit messages

const oneLine = (s, max = 80) => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// Subjects follow the agreed style: "Create invoice 332", "Add customer …",
// "Update PREMNATH template". Details go in the body.
export function commitMessage(op, result, info = {}) {
  const r = result.record || {};
  const before = result.before;
  const inv = () => {
    const lines = [];
    if (info.templateLabel) lines.push(`Template: ${oneLine(info.templateLabel)}`);
    if (r.client?.name) lines.push(`Customer: ${oneLine(r.client.name)}`);
    if (r.date) lines.push(`Date: ${formatDate(r.date, info.dateFormat || DEFAULT_SETTINGS.dateFormat)}`);
    if (r.totals) lines.push(`Total: ${formatMoney(r.totals.grand, info.currency ?? "₹", info.locale || DEFAULT_SETTINGS.locale)}`);
    return lines.join("\n");
  };
  const num = oneLine(r.number, 40);
  switch (op.type) {
    case "settings.save": return before && before.version ? "Update settings" : "Create Ledger settings";
    case "template.save": return `${before ? "Update" : "Add"} ${oneLine(r.label, 60)} template`;
    case "template.delete": return `Delete ${oneLine(r.label, 60)} template`;
    case "customer.save": return `${before ? "Update" : "Add"} customer ${oneLine(r.name)}`;
    case "customer.delete": return `Delete customer ${oneLine(r.name)}`;
    case "connection.save": return `${before ? "Update" : "Add"} ${r.type === "whatsapp" ? "WhatsApp" : "email"} connection ${oneLine(r.name, 60)}`;
    case "connection.delete": return `Delete connection ${oneLine(r.name, 60)}`;
    case "invoice.save": return `${before ? "Update" : "Create"} invoice ${num}\n\n${inv()}`.trim();
    case "invoice.delete": return `Delete invoice ${num}\n\n${inv()}`.trim();
    case "invoice.restore": return `Restore invoice ${num}\n\n${inv()}`.trim();
    case "invoice.purge": return `Permanently delete invoice ${num}\n\n${inv()}`.trim();
    default: return "Update Ledger data";
  }
}
