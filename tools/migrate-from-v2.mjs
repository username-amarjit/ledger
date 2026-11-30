#!/usr/bin/env node
// One-time migration from the original single-file Ledger app (v2 data:
// Supabase `app_data.data` row or localStorage "invoice-app-data-v2") into the
// new data repository layout.
//
//   node tools/migrate-from-v2.mjs <export> [more …] [--out migration] [--force] [--dry-run]
//
// Accepts: the raw v2 payload {templates, customers, invoices, meta}; a
// Supabase row {user_id, data} or an array of rows; `data` stored as a JSON
// string; a SQL INSERT statement (Supabase "copy as SQL"); or a CSV export.
// Several inputs are merged by record id (newest invoice wins).
//
// Output: <out>/data/settings.json, templates.json, customers.json and
// invoices/<financial-year>.json. Review it, then commit the data/ folder to
// the private data repository ("Import data from Ledger v2").
//
// Templates keep their layout (including your own PREMNATH edits), with one
// correction: designs that listed items column by column are rewritten to one
// table row per item, so long descriptions no longer push rows out of line.
// Each invoice is frozen against its (corrected) template as it is now — the
// old app kept no history, so that is the best reconstruction available.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as M from "../js/model.js";
import { DEFAULT_LAYOUT, premnathItemsTable } from "../js/layouts.js";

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

// Quoted strings where a doubled quote stands for one quote: SQL literals
// ('it''s', as in Supabase's "copy as SQL" INSERT statements) and CSV fields
// ("say ""hi""").
function quotedStrings(text, q) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== q) continue;
    let s = "";
    for (i++; i < text.length; i++) {
      if (text[i] === q) {
        if (text[i + 1] !== q) break;
        i++;
      }
      s += text[i];
    }
    out.push(s);
  }
  return out;
}

// Returns an array of v2 payloads found in the given file text: plain JSON,
// a Supabase row or rows, a SQL INSERT statement, or a CSV export.
export function parseExport(text) {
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
  try {
    visit(JSON.parse(text));
  } catch {
    for (const q of ["'", '"']) {
      for (const s of quotedStrings(text, q)) if (/^\s*[[{]/.test(s)) visit(s);
      if (out.length) break;
    }
    if (!out.length) {
      const at = text.indexOf("{");
      const obj = at >= 0 ? extractJsonObject(text, at) : null;
      if (obj) visit(obj);
    }
  }
  if (!out.length) throw new Error("No Ledger data (templates/customers/invoices) found in this file. Export the `data` column of the app_data row as JSON.");
  return out;
}

// ------------------------------------------------------------------ item-row alignment fix
//
// The original PREMNATH design (and designs copied from it) listed the items
// column by column: one table cell per column, each holding a
// `{% for item in items %}…<br>{% endfor %}` loop. A description that wrapped
// onto a second line pushed every later description down, so it no longer
// lined up with its quantity, rate and amount. fixItemRows() rewrites such
// tables so that each item is its own table row.

// The items table of the original app's PREMNATH design, verbatim.
export const LEGACY_PREMNATH_TABLE = `    <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
      <thead>
        <tr>
          <th style="border-right:1.5px solid #000;border-bottom:1.5px solid #000;padding:3px 5px;font-size:12.5px;width:38px;text-align:center;font-weight:700;">S.No.</th>
          <th style="border-right:1.5px solid #000;border-bottom:1.5px solid #000;padding:3px 5px;font-size:12.5px;width:60px;text-align:center;font-weight:700;">Code</th>
          <th style="border-right:1.5px solid #000;border-bottom:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:left;font-weight:700;">DESCRIPTION OF GOODS</th>
          <th style="border-right:1.5px solid #000;border-bottom:1.5px solid #000;padding:3px 5px;font-size:12.5px;width:52px;text-align:center;font-weight:700;">Qty.</th>
          <th style="border-right:1.5px solid #000;border-bottom:1.5px solid #000;padding:3px 5px;font-size:12.5px;width:60px;text-align:center;font-weight:700;">Rate.</th>
          <th style="border-bottom:1.5px solid #000;padding:0;font-size:12.5px;width:98px;">
            <div style="border-bottom:1.5px solid #000;text-align:center;font-weight:700;">Amount</div>
            <div style="display:flex;"><span style="flex:1;text-align:left;padding-left:5px;font-weight:700;">Rs.</span><span style="width:36px;border-left:1.5px solid #000;text-align:left;padding-left:5px;font-weight:700;">P.</span></div>
          </th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td style="border-right:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:center;vertical-align:top;height:300px;line-height:1.7;">{% for item in items %}{{ loop.index }}<br>{% endfor %}</td>
          <td style="border-right:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:center;vertical-align:top;line-height:1.7;">{% for item in items %}{{ item.code }}<br>{% endfor %}</td>
          <td style="border-right:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:left;vertical-align:top;line-height:1.7;">{% for item in items %}{{ item.name }}<br>{% endfor %}</td>
          <td style="border-right:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:center;vertical-align:top;line-height:1.7;">{% for item in items %}{{ item.qty }}<br>{% endfor %}</td>
          <td style="border-right:1.5px solid #000;padding:3px 5px;font-size:12.5px;text-align:center;vertical-align:top;line-height:1.7;">{% for item in items %}{{ item.rate | rupees }}<br>{% endfor %}</td>
          <td style="padding:0;font-size:12.5px;vertical-align:top;">
            <div style="display:flex;height:100%;">
              <span style="flex:1;text-align:right;padding:3px 5px;line-height:1.7;">{% for item in items %}{{ (item.qty * item.rate) | rupees }}<br>{% endfor %}</span>
              <span style="width:36px;border-left:1.5px solid #000;text-align:right;padding:3px 5px;line-height:1.7;">{% for item in items %}{{ (item.qty * item.rate) | paise }}<br>{% endfor %}</span>
            </div>
          </td>
        </tr>
        <tr>
          <td colspan="5" style="border-top:1.5px solid #000;text-align:right;font-weight:700;font-size:13px;padding:4px 8px;">TOTAL</td>
          <td style="border-top:1.5px solid #000;padding:0;">
            <div style="display:flex;"><span style="flex:1;text-align:right;padding:4px 5px;font-weight:700;">{{ totals.grand | rupees }}</span><span style="width:36px;border-left:1.5px solid #000;text-align:right;padding:4px 5px;font-weight:700;">{{ totals.grand | paise }}</span></div>
          </td>
        </tr>
      </tbody>
    </table>`;

const squash = (s) => s.replace(/>\s+</g, "><").replace(/\s+/g, " ").trim();

// The same table with its Code column removed (as in the business's "PREMNATH old").
export function withoutCodeColumn(table) {
  return table
    .split("\n")
    .filter((l) => !l.includes(">Code</th>") && !l.includes("{{ item.code }}"))
    .join("\n")
    .replace('colspan="5"', 'colspan="4"');
}

const LEGACY_TABLES = [
  { code: true, squashed: squash(LEGACY_PREMNATH_TABLE) },
  { code: false, squashed: squash(withoutCodeColumn(LEGACY_PREMNATH_TABLE)) },
];

// A table cell whose whole content is `{% for item in items %} X <br> {% endfor %}`.
const COLUMN_LOOP = /^(\s*)\{%-?\s*for\s+(\w+)\s+in\s+items\s*-?%\}\s*([\s\S]*?)\s*<br\s*\/?>\s*\{%-?\s*endfor\s*-?%\}(\s*)$/;
const ANY_COLUMN_LOOP = /\{%-?\s*for\s+\w+\s+in\s+items\s*-?%\}\s*\{\{[^}]*\}\}\s*<br\s*\/?>\s*\{%-?\s*endfor/;

function parseStyle(text) {
  return text
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const i = d.indexOf(":");
      return i < 0 ? [d.toLowerCase(), ""] : [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()];
    });
}

// Rewrites the style attribute in a tag's attribute text via edit(declarations).
function editStyle(attrs, edit) {
  const m = /\sstyle\s*=\s*"([^"]*)"/i.exec(attrs);
  const css = edit(m ? parseStyle(m[1]) : []).map(([p, v]) => `${p}:${v};`).join("");
  return m ? `${attrs.slice(0, m.index)} style="${css}"${attrs.slice(m.index + m[0].length)}` : `${attrs} style="${css}"`;
}

// Rows sit directly on top of each other, so drop the cell's top/bottom padding.
function withoutVerticalPadding(decls) {
  return decls
    .filter(([p]) => p !== "padding-top" && p !== "padding-bottom")
    .map(([p, v]) => {
      if (p !== "padding") return [p, v];
      const [t, r = t, , l = r] = v.split(/\s+/);
      return [p, r === l ? `0 ${r}` : `0 ${r} 0 ${l}`];
    });
}

/**
 * Makes a design print one table row per item.
 * @returns {{ layout: string, status: "unchanged" | "fixed" | "unsupported" }}
 */
export function fixItemRows(layout) {
  // 1. The original PREMNATH items table, with or without its Code column:
  //    replaced by the corrected table of the built-in PREMNATH design.
  for (const m of layout.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/g)) {
    const legacy = LEGACY_TABLES.find((x) => x.squashed === squash(m[0]));
    if (legacy) {
      const fixed = premnathItemsTable({ code: legacy.code }).trimStart();
      return { layout: layout.slice(0, m.index) + fixed + layout.slice(m.index + m[0].length), status: "fixed" };
    }
  }

  // 2. Any other table row made only of column loops: wrap the row in the
  //    loop, keep each cell's markup, and add a blank row that preserves the
  //    original minimum height of the item area.
  for (const tr of layout.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
    if (/<table\b/i.test(tr[1])) continue;
    const cells = [...tr[1].matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/g)];
    const loops = cells.map((c) => COLUMN_LOOP.exec(c[2]));
    const looped = loops.filter(Boolean).length;
    if (looped < 2) continue;
    if (looped !== cells.length || new Set(loops.map((l) => l[2])).size !== 1) return { layout, status: "unsupported" };

    let minHeight = 0;
    let rowHeight = 0;
    const blank = [];
    let body = tr[1];
    for (let i = cells.length - 1; i >= 0; i--) {
      const [, lead, , value, trail] = loops[i];
      const attrs = editStyle(cells[i][1], (decls) => {
        const get = (p) => (decls.find(([k]) => k === p) || [])[1] || "";
        if (/^[\d.]+px$/.test(get("height"))) minHeight = Math.max(minHeight, parseFloat(get("height")));
        const size = parseFloat(get("font-size"));
        const lh = get("line-height");
        const line = /px$/.test(lh) ? parseFloat(lh) : /%$/.test(lh) ? (size * parseFloat(lh)) / 100 : size * parseFloat(lh);
        if (line > rowHeight) rowHeight = line;
        return withoutVerticalPadding(decls.filter(([k]) => k !== "height"));
      });
      blank[i] = `<td${editStyle(attrs, (decls) => [
        ...decls.filter(([k]) => !k.startsWith("padding")),
        ["padding", "0"],
        ...(i === 0 ? [["height", "{{ filler if filler > 0 else 0 }}px"]] : []),
      ])}></td>`;
      body = `${body.slice(0, cells[i].index)}<td${attrs}>${lead}${value}${trail}</td>${body.slice(cells[i].index + cells[i][0].length)}`;
    }
    const lineStart = layout.lastIndexOf("\n", tr.index - 1) + 1;
    const indent = /^[ \t]*$/.test(layout.slice(lineStart, tr.index)) ? layout.slice(lineStart, tr.index) : "";
    const open = tr[0].slice(0, tr[0].indexOf(">") + 1);
    let rows = `{% for ${loops[0][2]} in items %}\n${indent}${open}${body}</tr>\n${indent}{% endfor %}`;
    if (minHeight > 0) {
      const per = +(rowHeight || 21.25).toFixed(2);
      rows += `\n${indent}{% set filler = ${minHeight} - ${per} * (items | length) %}\n${indent}<tr>\n${blank.map((c) => `${indent}  ${c}`).join("\n")}\n${indent}</tr>`;
    }
    return { layout: layout.slice(0, tr.index) + rows + layout.slice(tr.index + tr[0].length), status: "fixed" };
  }
  return { layout, status: ANY_COLUMN_LOOP.test(layout) ? "unsupported" : "unchanged" };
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

// Converts one v2 template. Changes made on the way are reported in `log`.
function convertTemplate(t, meta, log = { notes: [], warnings: [] }) {
  const used = new Set();
  const customFields = (t.customFields || []).map((f) => {
    const key = /^[a-z0-9_]+$/.test(str(f.key)) && !used.has(f.key) ? (used.add(f.key), f.key) : keyOf(f.label || f.key, used);
    return { id: str(f.id) || M.newId("cf"), key, label: str(f.label) || key, scope: f.scope === "invoice" ? "invoice" : "template", value: f.scope === "invoice" ? "" : str(f.value) };
  });
  const label = str(t.label).trim() || str(t.bizname).trim() || "Imported template";
  let prefix = t.prefix == null ? "INV-" : str(t.prefix);
  if (prefix.trim() === ".") {
    // The old app couldn't save an empty prefix (it fell back to "INV-"), so "." stood in for "none".
    prefix = "";
    log.notes.push(`Template "${label}": number prefix "." removed (it stood in for "no prefix", which the old app couldn't save).`);
  }
  const fix = fixItemRows(str(t.layoutHtml) || DEFAULT_LAYOUT);
  if (fix.status === "fixed") log.notes.push(`Template "${label}": items now print one table row per item, so a long description stays level with its quantity, rate and amount.`);
  if (fix.status === "unsupported") {
    log.warnings.push(`Template "${label}": items are printed column by column, so a long description can push the rows below it out of line. This design couldn't be converted automatically; use "Start from a built-in design → PREMNATH" or change its items table to one row per item.`);
  }
  return {
    id: str(t.id) || M.newId("tpl"),
    label,
    business: { name: str(t.bizname), address: str(t.address), phone: str(t.phone), email: str(t.email), taxid: str(t.taxid) },
    currency: t.currency == null || t.currency === "" ? "₹" : str(t.currency),
    numbering: { prefix },
    defaultTaxRate: Number(t.taxrate) || 0,
    paymentTermsDays: parseInt(t.termdays, 10) || 0,
    bank: str(t.bank),
    terms: str(t.terms),
    customFields,
    layout: fix.layout,
    ...meta,
  };
}

const isoDay = (v) => (M.isISODate(str(v)) ? str(v) : str(v).length >= 10 && M.isISODate(str(v).slice(0, 10)) ? str(v).slice(0, 10) : null);

/**
 * Converts merged v2 payloads into the new documents.
 * @returns {{ files: Record<string, object>, notes: string[], warnings: string[], summary: object }}
 */
export async function convertV2(payloads, { now = M.nowISO(), settings = { ...M.DEFAULT_SETTINGS } } = {}) {
  const warnings = [];
  const notes = [];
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

  const tplDocs = [...templates.values()].map((t) => convertTemplate(t, meta, { notes, warnings }));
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
    if (clash) warnings.push(`Duplicate invoice number ${number} in FY ${fy} (kept both; renumber one in the app if needed).`);
    const oldTotal = Number(inv.total);
    if (inv.total != null && isFinite(oldTotal) && Math.abs(oldTotal - record.totals.grand) > 0.005) {
      warnings.push(`Invoice ${number}: the old app stored a total of ${oldTotal}, but its items add up to ${record.totals.grand}.`);
    }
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
  return { files, notes, warnings, summary };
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
    console.error("Usage: node tools/migrate-from-v2.mjs <export> [more …] [--out migration] [--force] [--dry-run]");
    process.exit(1);
  }
  const payloads = args.flatMap((f) => parseExport(fs.readFileSync(f, "utf8")));
  const { files, notes, warnings, summary } = await convertV2(payloads);
  console.log(`Found ${payloads.length} data set(s): ${summary.templates} template(s), ${summary.customers} customer(s), ${summary.invoices} invoice(s) (${summary.deletedInvoices} in Recently deleted).`);
  console.log(`Invoice files: ${summary.invoiceFiles.join(", ") || "none"}`);
  for (const n of notes) console.log(`  • ${n}`);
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
