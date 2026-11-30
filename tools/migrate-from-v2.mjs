#!/usr/bin/env node
// One-time migration from the original single-file Ledger app (v2 data:
// Supabase `app_data.data` row or localStorage "invoice-app-data-v2") into the
// new data repository layout.
//
//   node tools/migrate-from-v2.mjs <export.json> [more.json …] [--out migration] [--force] [--dry-run]
//
// Accepts: the raw v2 payload {templates, customers, invoices, meta}; a
// Supabase row {user_id, data}; an array of rows; `data` stored as a JSON
// string; or a CSV export containing the data column. Several inputs are
// merged by record id (newest invoice wins).
//
// Output: <out>/data/settings.json, templates.json, customers.json and
// invoices/<financial-year>.json. Review it, then commit the data/ folder to
// the private data repository ("Import data from Ledger v2").
//
// Templates keep their exact layout (including your own PREMNATH edits). Each
// invoice is frozen against its template as it is now — the old app kept no
// history, so that is the best reconstruction available.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as M from "../js/model.js";
import { DEFAULT_LAYOUT } from "../js/layouts.js";

// ------------------------------------------------------------------ input parsing

function extractJsonObject(text, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

// Returns an array of v2 payloads found in the given file text.
export function parseExport(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // CSV export: the JSON column is quoted with doubled quotes.
    const unq = text.includes('""templates""') ? text.replace(/""/g, '"') : text;
    const at = unq.indexOf('{"templates"');
    const obj = at >= 0 ? extractJsonObject(unq, at) : null;
    if (!obj) throw new Error("Could not find Ledger data in this file. Export the `data` column of the app_data row as JSON.");
    parsed = JSON.parse(obj);
  }
  const out = [];
  const visit = (v) => {
    if (typeof v === "string") {
      try {
        return visit(JSON.parse(v));
      } catch {
        return undefined;
      }
    }
    if (Array.isArray(v)) return v.forEach(visit);
    if (v && typeof v === "object") {
      if (Array.isArray(v.templates) || Array.isArray(v.invoices) || Array.isArray(v.customers)) out.push(v);
      else if ("data" in v) visit(v.data);
    }
    return undefined;
  };
  visit(parsed);
  if (!out.length) throw new Error("No Ledger data (templates/customers/invoices) found in this file.");
  return out;
}

// ------------------------------------------------------------------ conversion

const str = (v) => (v == null ? "" : String(v));
const keyOf = (label, used) => {
  let base = str(label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "field";
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  used.add(key);
  return key;
};

function convertTemplate(t, meta) {
  const used = new Set();
  const customFields = (t.customFields || []).map((f) => {
    const key = /^[a-z0-9_]+$/.test(str(f.key)) && !used.has(f.key) ? (used.add(f.key), f.key) : keyOf(f.label || f.key, used);
    return { id: str(f.id) || M.newId("cf"), key, label: str(f.label) || key, scope: f.scope === "invoice" ? "invoice" : "template", value: f.scope === "invoice" ? "" : str(f.value) };
  });
  return {
    id: str(t.id) || M.newId("tpl"),
    label: str(t.label).trim() || str(t.bizname).trim() || "Imported template",
    business: { name: str(t.bizname), address: str(t.address), phone: str(t.phone), email: str(t.email), taxid: str(t.taxid) },
    currency: t.currency == null || t.currency === "" ? "₹" : str(t.currency),
    numbering: { prefix: t.prefix == null ? "INV-" : str(t.prefix) },
    defaultTaxRate: Number(t.taxrate) || 0,
    paymentTermsDays: parseInt(t.termdays, 10) || 0,
    bank: str(t.bank),
    terms: str(t.terms),
    customFields,
    layout: str(t.layoutHtml) || DEFAULT_LAYOUT,
    ...meta,
  };
}

const isoDay = (v) => (M.isISODate(str(v)) ? str(v) : str(v).length >= 10 && M.isISODate(str(v).slice(0, 10)) ? str(v).slice(0, 10) : null);

/**
 * Converts merged v2 payloads into the new documents.
 * @returns {{ files: Record<string, object>, warnings: string[], summary: object }}
 */
export async function convertV2(payloads, { now = M.nowISO(), settings = { ...M.DEFAULT_SETTINGS } } = {}) {
  const warnings = [];
  const templates = new Map();
  const customers = new Map();
  const invoices = new Map();
  for (const p of payloads) {
    for (const t of p.templates || []) templates.set(str(t.id), t);
    for (const c of p.customers || []) customers.set(str(c.id), c);
    for (const inv of p.invoices || []) {
      const prev = invoices.get(str(inv.id));
      if (!prev || str(inv.savedAt) >= str(prev.savedAt)) invoices.set(str(inv.id), inv);
    }
  }
  const meta = { version: 1, createdAt: now, createdBy: "migration", updatedAt: now, updatedBy: "migration" };

  const tplDocs = [...templates.values()].map((t) => convertTemplate(t, meta));
  const tplById = new Map(tplDocs.map((t) => [t.id, t]));
  const custDocs = [...customers.values()]
    .filter((c) => {
      if (str(c.name).trim()) return true;
      warnings.push(`Skipped a customer without a name (id ${c.id}).`);
      return false;
    })
    .map((c) => ({ id: str(c.id) || M.newId("cus"), name: str(c.name).trim(), address: str(c.address), email: str(c.email), taxid: str(c.taxid), ...meta }));

  const invoiceDocs = {};
  let n = 0;
  for (const inv of invoices.values()) {
    n++;
    let tpl = tplById.get(str(inv.templateId));
    if (!tpl) {
      warnings.push(`Invoice ${inv.number || inv.id}: its template no longer exists; frozen with the default design (as the old app showed it).`);
      tpl = convertTemplate({ id: inv.templateId || "tpl_deleted", label: "Deleted template", layoutHtml: DEFAULT_LAYOUT }, meta);
    }
    const snap = await M.makeSnapshot(tpl, settings);
    snap.content.capturedAt = now;
    const date = isoDay(inv.date) || isoDay(inv.savedAt) || M.todayISO();
    if (date !== inv.date) warnings.push(`Invoice ${inv.number || inv.id}: missing/invalid date, used ${date}.`);
    const client = { name: str(inv.client?.name).trim(), address: str(inv.client?.address), email: str(inv.client?.email), taxid: str(inv.client?.taxid) };
    if (!client.name) {
      client.name = "Unknown client";
      warnings.push(`Invoice ${inv.number || inv.id}: no client name; set to "Unknown client".`);
    }
    const number = str(inv.number).trim() || `MIGRATED-${n}`;
    const items = M.cleanItems(inv.items);
    const created = isoDay(inv.savedAt) ? str(inv.savedAt) : now;
    const record = {
      id: str(inv.id) || M.newId("inv"),
      number,
      templateId: tpl.id,
      snapshotId: snap.id,
      customerId: inv.customerId && customers.has(str(inv.customerId)) ? str(inv.customerId) : null,
      date,
      period: str(inv.period),
      duedate: isoDay(inv.duedate) || "",
      client,
      items,
      customValues: Object.fromEntries(Object.entries(inv.customFieldValues || {}).map(([k, v]) => [k, str(v)])),
      notes: str(inv.notes),
      totals: M.computeTotals(items),
      version: 1,
      createdAt: created,
      createdBy: "migration",
      updatedAt: created,
      updatedBy: "migration",
      deletedAt: inv.deleted ? str(inv.deletedAt) || now : null,
      deletedBy: inv.deleted ? "migration" : null,
    };
    const fy = M.fiscalYearOf(date, settings.fiscalYearStartMonth);
    const p = M.invoicePath(fy);
    const doc = (invoiceDocs[p] ||= M.emptyDoc(p));
    const clash = M.findNumberClash(doc.invoices, record);
    if (clash) warnings.push(`Duplicate invoice number ${number} for template "${tpl.label}" in FY ${fy} (kept both; renumber one in the app if needed).`);
    if (!doc.snapshots[snap.id]) doc.snapshots[snap.id] = snap.content;
    doc.invoices.push(record);
  }

  const files = {
    [M.PATHS.settings]: { schemaVersion: M.SCHEMA_VERSION, version: 1, ...settings, updatedAt: now, updatedBy: "migration" },
    [M.PATHS.templates]: { schemaVersion: M.SCHEMA_VERSION, templates: tplDocs },
    [M.PATHS.customers]: { schemaVersion: M.SCHEMA_VERSION, customers: custDocs },
  };
  for (const [p, doc] of Object.entries(invoiceDocs)) {
    doc.invoices.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number, undefined, { numeric: true }));
    files[p] = doc;
  }
  // Every output file must pass the same validation the app applies on load.
  for (const [p, doc] of Object.entries(files)) {
    const problems = M.validateDoc(p, doc);
    if (problems.length) throw new Error(`Converted ${p} is invalid: ${problems.join("; ")}`);
  }
  const summary = {
    templates: tplDocs.length,
    customers: custDocs.length,
    invoices: invoices.size,
    deletedInvoices: [...invoices.values()].filter((i) => i.deleted).length,
    invoiceFiles: Object.keys(invoiceDocs).sort(),
  };
  return { files, warnings, summary };
}

// ------------------------------------------------------------------ CLI

async function main(argv) {
  const args = argv.slice(2);
  const flag = (f) => {
    const i = args.indexOf(f);
    if (i === -1) return false;
    args.splice(i, 1);
    return true;
  };
  const opt = (f, def) => {
    const i = args.indexOf(f);
    if (i === -1) return def;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const force = flag("--force");
  const dry = flag("--dry-run");
  const out = path.resolve(opt("--out", "migration"));
  if (!args.length) {
    console.error("Usage: node tools/migrate-from-v2.mjs <export.json> [more.json …] [--out migration] [--force] [--dry-run]");
    process.exit(1);
  }
  const payloads = args.flatMap((f) => parseExport(fs.readFileSync(f, "utf8")));
  const { files, warnings, summary } = await convertV2(payloads);
  console.log(`Found ${payloads.length} data set(s): ${summary.templates} template(s), ${summary.customers} customer(s), ${summary.invoices} invoice(s) (${summary.deletedInvoices} in Recently deleted).`);
  console.log(`Invoice files: ${summary.invoiceFiles.join(", ") || "none"}`);
  for (const w of warnings) console.log(`  ! ${w}`);
  if (dry) return console.log("Dry run — nothing written.");
  const dataDir = path.join(out, "data");
  if (fs.existsSync(dataDir) && !force) {
    console.error(`${dataDir} already exists. Use --force to overwrite.`);
    process.exit(1);
  }
  for (const [p, doc] of Object.entries(files)) {
    const target = path.join(out, ...p.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, M.serializeDoc(doc));
  }
  console.log(`\nWrote ${Object.keys(files).length} files to ${dataDir}`);
  console.log("Next: review them, then commit the data/ folder to your PRIVATE data repository (see README → Migration).");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv).catch((e) => {
    console.error(`Migration failed: ${e.message}`);
    process.exit(1);
  });
}
