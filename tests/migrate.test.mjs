import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { parseExport, convertV2, fixItemRows, LEGACY_PREMNATH_TABLE, withoutCodeColumn } from "../tools/migrate-from-v2.mjs";
import * as M from "../js/model.js";
import { PREMNATH_LAYOUT, DEFAULT_LAYOUT, CLASSIC_LAYOUT, premnathItemsTable } from "../js/layouts.js";
import { loadRenderWorker, tableRows } from "./helpers.mjs";
import worker from "../worker/worker.js";
import { createStore } from "../js/store.js";
import { createMockGitHub, installMockFetch, createMemoryKV, MOCK_GITHUB_BASE } from "../tools/mock-github.mjs";

// A PREMNATH design as saved by the original app: the old column-by-column
// items table, plus a user's own edit elsewhere in the design.
const LEGACY_LAYOUT = PREMNATH_LAYOUT.replace(premnathItemsTable(), LEGACY_PREMNATH_TABLE);
const userEdit = (layout) => layout.replace("Bill/Cash Memo", "Bill/Cash Memo &nbsp; GSTN: {{ business.taxid }}");
const CUSTOM_LAYOUT = userEdit(LEGACY_LAYOUT);
const NO_CODE_LAYOUT = LEGACY_LAYOUT.replace(LEGACY_PREMNATH_TABLE, withoutCodeColumn(LEGACY_PREMNATH_TABLE));

// Shaped exactly like the original app's in-memory `data` object.
const v2 = {
  templates: [
    {
      id: "tpl_premnath_seed", seedVersion: 3, label: "PREMNATH", bizname: "PREMNATH",
      address: "18/2, Adresh Niketan, Deepak Vihar, Khora Colony, Gzb (U.P.)", phone: "9410054470", email: "", taxid: "09ABCDE1234F1Z5",
      currency: "₹", prefix: "", taxrate: 0, termdays: 0, bank: "", terms: "", layoutHtml: CUSTOM_LAYOUT,
      customFields: [
        { id: "cf_1", key: "deals_in", label: "Deals In", scope: "template", value: "Deals In :. Garden land Scaping" },
        { id: "cf_2", key: "account_no", label: "Account No.", scope: "template", value: "123456789012" },
        { id: "cf_3", key: "ifsc", label: "IFSC Code", scope: "template", value: "SBIN0001234" },
        { id: "cf_4", key: "signature", label: "Signature name", scope: "template", value: "Premnath" },
      ],
    },
    { id: "tpl_17000_1", label: "Consulting", bizname: "Amar Consulting", address: "Noida", phone: "", email: "a@b.c", taxid: "", currency: "₹", prefix: "INV-", taxrate: 18, termdays: 15, bank: "HDFC", terms: "", layoutHtml: "", customFields: [{ id: "cf_9", key: "po_number", label: "PO Number", scope: "invoice", value: "" }] },
    // A copy of the old design with the Code column removed and "." as the prefix.
    { id: "tpl_old_book", label: "PREMNATH old", bizname: "PREMNATH", address: "Gzb", phone: "9410054470", email: "", taxid: "", currency: "₹", prefix: ".", taxrate: 0, termdays: 0, bank: "", terms: "", layoutHtml: NO_CODE_LAYOUT, customFields: [] },
  ],
  customers: [{ id: "cust_1", name: "S.E.W Pvt. Ltd.", address: "Plot 12", email: "", taxid: "09AAACS1234K1Z2" }],
  invoices: [
    { id: "inv_a", templateId: "tpl_premnath_seed", customerId: "cust_1", source: "adhoc", number: "331", date: "2026-03-28", period: "March 2026", duedate: "2026-03-28",
      client: { name: "S.E.W Pvt. Ltd.", address: "Plot 12", email: "", taxid: "09AAACS1234K1Z2" },
      items: [{ _id: "it1", code: "P01", name: "Areca palm", qty: 4, rate: 850, tax: 0 }, { _id: "it2", code: "", name: "", qty: 0, rate: 0, tax: 0 }], notes: "", savedAt: "2026-03-28T10:00:00.000Z", customFieldValues: {}, total: 3400 },
    { id: "inv_b", templateId: "tpl_premnath_seed", customerId: null, source: "oneoff", number: "332", date: "2026-11-30", period: "November 2026", duedate: "2026-11-30",
      client: { name: "Walk-in", address: "", email: "", taxid: "" }, items: [{ _id: "it3", code: "M1", name: "Money plant", qty: 2, rate: 125.5, tax: 0 }], notes: "Cash", savedAt: "2026-11-30T05:00:00.000Z", customFieldValues: {}, total: 251, deleted: true, deletedAt: "2026-11-30T06:00:00.000Z" },
    { id: "inv_c", templateId: "tpl_17000_1", customerId: "cust_1", number: "INV-001", date: "2026-11-02", period: "", duedate: "2026-11-17",
      client: { name: "S.E.W Pvt. Ltd.", address: "Plot 12", email: "", taxid: "" }, items: [{ code: "C", name: "Advisory", qty: 1, rate: 10000, tax: 18 }], notes: "", savedAt: "2026-11-02T09:00:00.000Z", customFieldValues: { po_number: "PO-1" } },
    { id: "inv_d", templateId: "tpl_gone", customerId: null, number: "X-1", date: "2026-10-01", client: { name: "Old", address: "", email: "", taxid: "" }, items: [], savedAt: "2026-10-01T00:00:00.000Z" },
    { id: "inv_e", templateId: "tpl_premnath_seed", customerId: "cust_1", number: "332", date: "2026-11-29", client: { name: "S.E.W Pvt. Ltd." }, items: [], savedAt: "2026-11-29T00:00:00.000Z" },
  ],
  meta: { seededPremnath: true },
};

test("accepts every export shape: payload, Supabase row(s), JSON-string column, SQL INSERT, CSV", () => {
  const raw = JSON.stringify(v2);
  assert.equal(parseExport(raw).length, 1);
  assert.equal(parseExport(JSON.stringify({ user_id: "u1", data: v2 })).length, 1);
  assert.equal(parseExport(JSON.stringify([{ user_id: "u1", data: v2 }, { user_id: "u2", data: v2 }])).length, 2);
  assert.equal(parseExport(JSON.stringify({ data: raw })).length, 1);
  const csv = `user_id,data,updated_at\nabc,"${raw.replace(/"/g, '""')}",2026-11-30`;
  assert.equal(parseExport(csv)[0].templates.length, 3);
  // Supabase "copy as SQL": the JSON is a SQL string literal ('' = ').
  const withQuote = structuredClone(v2);
  withQuote.customers[0].name = "Men's Garden Co.";
  const sql = `INSERT INTO public.app_data (user_id, data, updated_at) VALUES ('2ef385cb-0000', '${JSON.stringify(withQuote).replace(/'/g, "''")}', '2026-11-29 10:00:00+00');`;
  const [fromSql] = parseExport(sql);
  assert.equal(fromSql.customers[0].name, "Men's Garden Co.");
  assert.equal(fromSql.invoices.length, v2.invoices.length);
  assert.throws(() => parseExport('{"hello":1}'), /No Ledger data/);
});

test("converts v2 data faithfully and validly", async () => {
  const { files, notes, warnings, summary } = await convertV2(parseExport(JSON.stringify(v2)), { now: "2026-12-01T00:00:00Z" });
  assert.deepEqual(summary.invoiceFiles, ["data/invoices/2025-26.json", "data/invoices/2026-27.json"]);
  assert.equal(summary.deletedInvoices, 1);
  const tpls = files["data/templates.json"].templates;
  const prem = tpls.find((t) => t.id === "tpl_premnath_seed");
  assert.equal(prem.layout, userEdit(PREMNATH_LAYOUT)); // the user's edit kept; only the items table corrected
  assert.equal(prem.numbering.prefix, "");
  assert.equal(prem.business.taxid, "09ABCDE1234F1Z5");
  assert.equal(tpls.find((t) => t.id === "tpl_17000_1").layout.includes("pv-head"), true); // empty layoutHtml → default design (as rendered before)
  const old = tpls.find((t) => t.id === "tpl_old_book");
  assert.equal(old.numbering.prefix, ""); // "." stood in for "no prefix"
  assert.equal(old.layout, PREMNATH_LAYOUT.replace(premnathItemsTable(), premnathItemsTable({ code: false })));
  assert.ok(notes.some((n) => n.includes('"PREMNATH old": number prefix "." removed')));
  assert.equal(notes.filter((n) => n.includes("one table row per item")).length, 2);
  const fy2627 = files["data/invoices/2026-27.json"];
  const b = fy2627.invoices.find((i) => i.id === "inv_b");
  assert.equal(b.deletedAt, "2026-11-30T06:00:00.000Z");
  assert.equal(b.customerId, null);
  assert.deepEqual(b.totals, { subtotal: 251, tax: 0, grand: 251 });
  const a = files["data/invoices/2025-26.json"].invoices[0];
  assert.equal(a.items.length, 1); // blank row dropped
  assert.equal(a.items[0].code, "P01");
  assert.ok(warnings.some((w) => w.includes("X-1") && w.includes("template no longer exists")));
  assert.ok(warnings.some((w) => w.includes("Duplicate invoice number 332")));
  assert.ok(!warnings.some((w) => w.includes("stored a total")), "stored totals match the items");
  for (const [p, doc] of Object.entries(files)) assert.deepEqual(M.parseDoc(p, M.serializeDoc(doc)), doc, p);
});

test("a stored total that disagrees with the items is reported", async () => {
  const p = structuredClone(v2);
  p.invoices.find((i) => i.id === "inv_c").total = 999;
  const { warnings } = await convertV2([p]);
  assert.ok(warnings.some((w) => w.includes("Invoice INV-001") && w.includes("999") && w.includes("11800")));
});

test("item-row fix: the original PREMNATH table (with or without Code) becomes one row per item", () => {
  assert.deepEqual(fixItemRows(LEGACY_LAYOUT), { layout: PREMNATH_LAYOUT, status: "fixed" });
  assert.deepEqual(fixItemRows(NO_CODE_LAYOUT), { layout: PREMNATH_LAYOUT.replace(premnathItemsTable(), premnathItemsTable({ code: false })), status: "fixed" });
  // Designs that already print one row per item are left alone.
  for (const layout of [PREMNATH_LAYOUT, DEFAULT_LAYOUT, CLASSIC_LAYOUT]) assert.deepEqual(fixItemRows(layout), { layout, status: "unchanged" });
});

test("item-row fix: a custom column-by-column table is rewritten row by row, keeping its markup", () => {
  const custom = `<table>
  <tbody>
    <!-- items -->
    <tr>
      <!-- Serial -->
      <td style="height:300px;border-right:1px solid #000;padding:5px 3px;font-size:12px;line-height:1.5;">
        {% for item in items %}
          {{ loop.index }}<br>
        {% endfor %}
      </td>
      <td style="border-right:1px solid #000;padding:5px 6px;font-size:12px;line-height:1.5;">{% for item in items %}{{ item.name }}<br>{% endfor %}</td>
      <td style="width:30px;border-left:1px solid #000;padding:5px 4px;font-size:12px;line-height:1.5;">{% for item in items %}{{ (item.qty * item.rate) | rupees }}<br>{% endfor %}</td>
    </tr>
    <tr><td colspan="3">TOTAL {{ totals.grand }}</td></tr>
  </tbody>
</table>`;
  const res = fixItemRows(custom);
  assert.equal(res.status, "fixed");
  assert.ok(res.layout.includes("<!-- Serial -->"), "comments and formatting are kept");
  assert.ok(res.layout.includes("{% for item in items %}\n    <tr>"));
  assert.ok(res.layout.includes("{% set filler = 300 - 18 * (items | length) %}")); // 12px × 1.5
  assert.ok(res.layout.includes("padding:0 3px;") && res.layout.includes("padding:0 4px;"));
  const items = [{ name: "A very long description that wraps onto a second line", qty: 2, rate: 1050 }, { name: "B", qty: 1, rate: 3 }];
  const out = loadRenderWorker()(res.layout, { items, totals: { grand: 2103 } });
  assert.ok(out.ok, out.error);
  const rows = tableRows(out.html).map((r) => r.cells);
  assert.deepEqual(rows.slice(0, 4), [["1", items[0].name, "2,100"], ["2", "B", "3"], ["", "", ""], ["TOTAL 2103"]]);
  assert.ok(out.html.includes("height:264px;")); // 300 - 2 × 18
});

test("item-row fix: designs it can't convert are reported and left unchanged", async () => {
  const odd = `<table><tr><td>{% for item in items %}{{ item.name }}<br>{% endfor %}</td><td>{% for item in items %}{{ item.qty }}<br>{% endfor %}</td><td>fixed text</td></tr></table>`;
  assert.deepEqual(fixItemRows(odd), { layout: odd, status: "unsupported" });
  const p = structuredClone(v2);
  p.templates.find((t) => t.id === "tpl_17000_1").layoutHtml = odd;
  const { warnings, files } = await convertV2([p]);
  assert.ok(warnings.some((w) => w.includes('Template "Consulting"') && w.includes("column by column")));
  assert.equal(files["data/templates.json"].templates.find((t) => t.id === "tpl_17000_1").layout, odd);
});

test("migrated PREMNATH invoice renders with the user's own layout", async () => {
  const { files } = await convertV2(parseExport(JSON.stringify(v2)));
  const doc = files["data/invoices/2025-26.json"];
  const inv = doc.invoices[0];
  const snap = doc.snapshots[inv.snapshotId];
  const out = loadRenderWorker()(snap.layout, M.buildRenderContext(inv, snap), M.renderOptions(snap));
  assert.ok(out.ok, out.error);
  for (const s of ["Bill/Cash Memo &nbsp; GSTN: 09ABCDE1234F1Z5", "A/c No.: 123456789012", "IFSC: SBIN0001234", "28/03/2026", ">331<", "3,400"]) assert.ok(out.html.includes(s), s);
});

test("migrated data loads in the app and can be edited and saved", async (t) => {
  const { files } = await convertV2(parseExport(JSON.stringify(v2)));
  const gh = createMockGitHub();
  t.after(installMockFetch(gh));
  for (const [p, doc] of Object.entries(files)) gh.seed(p, M.serializeDoc(doc), "Import data from Ledger v2");
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode("amar passphrase 1"), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
  const env = {
    GITHUB_TOKEN: gh.token, GITHUB_OWNER: gh.owner, GITHUB_REPO: gh.repo, GITHUB_API: MOCK_GITHUB_BASE, ALLOWED_ORIGINS: "https://app.test", SESSIONS: createMemoryKV(), REQUIRE_ADMIN_MFA: "false",
    USERS: JSON.stringify({ amar: { name: "Amar", hash: `pbkdf2-sha256$1000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}` } }),
  };
  const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
  const store = createStore({ apiBase: "https://api.test", fetchImpl: (u, i) => worker.fetch(new Request(u, i), env), storage: { session: mem(), local: mem() } });
  await store.login("amar", "amar passphrase 1", false);
  await store.loadAll();
  assert.equal(store.invoices().length, 4);
  assert.equal(store.invoices({ deleted: true }).length, 1);
  assert.equal(store.suggestInvoiceNumber("tpl_premnath_seed"), "333");
  const inv = store.invoice("inv_a");
  // Editing a legacy invoice keeps its number check relaxed (number unchanged) and its snapshot.
  const res = await store.saveInvoice({ record: { ...inv, notes: "edited after migration" }, baseVersion: 1, originalNumber: inv.number });
  assert.equal(res.record.version, 2);
  assert.equal(gh.commits.at(-1).message.split("\n")[0], "Update invoice 331");
});
