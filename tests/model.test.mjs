import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../js/model.js";
import { PREMNATH_LAYOUT, DEFAULT_LAYOUT, CLASSIC_LAYOUT, premnathStarterTemplate } from "../js/layouts.js";
import { loadRenderWorker, tableRows } from "./helpers.mjs";

const F = globalThis.LedgerFilters;

const ctx = { user: "amar", now: "2026-11-30T06:00:00Z" };

function premnathTemplate() {
  let n = 0;
  const t = premnathStarterTemplate((p) => `${p}_${++n}`);
  t.business.taxid = "09ABCDE1234F1Z5";
  t.customFields.find((f) => f.key === "account_no").value = "123456789012";
  t.customFields.find((f) => f.key === "ifsc").value = "SBIN0001234";
  t.customFields.find((f) => f.key === "signature").value = "Premnath";
  return t;
}

function invoice(overrides = {}) {
  return {
    id: "inv_a",
    number: "332",
    templateId: "tpl_1",
    customerId: "cus_1",
    date: "2026-11-30",
    period: "November 2026",
    duedate: "2026-11-30",
    client: { name: "S.E.W Pvt. Ltd.", address: "Plot 12\nGhaziabad", email: "", taxid: "09AAACS1234K1Z2" },
    items: [
      { code: "P01", name: "Areca palm (large)", qty: 4, rate: 850, tax: 0 },
      { code: "M02", name: "Garden maintenance", qty: 1, rate: 9000, tax: 0 },
    ],
    customValues: {},
    notes: "",
    ...overrides,
  };
}

// ------------------------------------------------------------------ filters

test("money uses Indian grouping and fixed locale", () => {
  assert.equal(F.formatMoney(100000, "₹", "en-IN"), "₹1,00,000.00");
  assert.equal(F.formatMoney("1234.5", "₹", "en-IN"), "₹1,234.50");
  assert.equal(F.formatMoney(49.995, "₹", "en-IN"), "₹50.00");
  assert.equal(F.formatMoney("abc", "$", "en-US"), "$0.00");
});

test("rupees / paise split, incl. former edge cases", () => {
  const cases = [[12400, "12,400", "00"], [99.99, "99", "99"], [0.995, "1", "00"], [3.4499999999999997, "3", "45"], [-2.5, "-2", "50"], [100000.5, "1,00,000", "50"]];
  for (const [v, r, p] of cases) {
    assert.equal(F.rupees(v, "en-IN"), r, `rupees ${v}`);
    assert.equal(F.paise(v), p, `paise ${v}`);
  }
});

test("date filter formats", () => {
  assert.equal(F.formatDate("2026-11-30", "DD/MM/YYYY"), "30/11/2026");
  assert.equal(F.formatDate("2026-03-05", "D MMM YYYY"), "5 Mar 2026");
  assert.equal(F.formatDate("2026-03-05", "MMMM D, YY"), "March 5, 26");
  assert.equal(F.formatDate("", "DD/MM/YYYY"), "");
  assert.equal(F.formatDate("not a date", "DD/MM/YYYY"), "not a date");
});

// ------------------------------------------------------------------ dates & numbers

test("financial years and date helpers", () => {
  assert.equal(M.fiscalYearOf("2026-04-01", 4), "2026-27");
  assert.equal(M.fiscalYearOf("2026-03-31", 4), "2025-26");
  assert.equal(M.fiscalYearOf("2026-11-30", 1), "2026");
  assert.equal(M.invoicePath("2026-27"), "data/invoices/2026-27.json");
  assert.equal(M.addMonthISO("2026-01-31"), "2026-02-28");
  assert.equal(M.addDaysISO("2026-11-30", 15), "2026-12-15");
  assert.equal(M.monthLabel("2026-11-30"), "November 2026");
  assert.ok(M.isISODate(M.todayISO()));
  assert.ok(!M.isISODate("2026-02-30"));
});

test("totals match the original arithmetic", () => {
  const t = M.computeTotals([{ qty: 2, rate: 150, tax: 5 }, { qty: 10, rate: 80, tax: 5 }]);
  assert.deepEqual(t, { subtotal: 1100, tax: 55, grand: 1155 });
  assert.deepEqual(M.computeTotals([{ qty: 1.5, rate: 33.33, tax: 0 }]), { subtotal: 50, tax: 0, grand: 50 });
});

test("invoice numbers continue across templates that share a prefix", () => {
  const prem = { id: "tpl_p", numbering: { prefix: "" } };
  const inv = [
    { templateId: "tpl_p", number: "330" },
    { templateId: "tpl_p", number: "332", deletedAt: "2026-01-01T00:00:00Z" },
    { templateId: "tpl_gstn", number: "338" }, // another design for the same bill book
    { templateId: "tpl_q", number: "Q-043" }, // a different series
    { templateId: "tpl_p", number: ".325" }, // not "no prefix + digits"
  ];
  assert.equal(M.suggestInvoiceNumber(prem, inv), "339");
  assert.equal(M.suggestInvoiceNumber({ id: "tpl_q", numbering: { prefix: "Q-" } }, inv), "Q-044");
  const consult = { id: "tpl_c", numbering: { prefix: "INV-" } };
  assert.equal(M.suggestInvoiceNumber(consult, [{ templateId: "tpl_c", number: "INV-001" }, { templateId: "tpl_c", number: "inv-002" }]), "INV-003");
  assert.equal(M.suggestInvoiceNumber(consult, inv), "INV-001");
  assert.equal(M.suggestInvoiceNumber(prem, [{ templateId: "tpl_p", number: "0099" }]), "0100");
  // A number can be used once per financial year, whichever template used it.
  assert.equal(M.findNumberClash(inv, { id: "new", templateId: "tpl_p", number: " 332 " }).number, "332");
  assert.equal(M.findNumberClash(inv, { id: "new", templateId: "tpl_p", number: "338" }).templateId, "tpl_gstn");
  assert.equal(M.findNumberClash(inv, { id: "new", templateId: "tpl_p", number: "339" }), null);
});

test("git blob sha matches git hash-object", async () => {
  assert.equal(await M.gitBlobSha("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
});

// ------------------------------------------------------------------ snapshots

test("snapshots are content-addressed and capture render-relevant state", async () => {
  const t = premnathTemplate();
  const a = await M.makeSnapshot(t, M.DEFAULT_SETTINGS);
  const b = await M.makeSnapshot(structuredClone(t), M.DEFAULT_SETTINGS);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^snap_[0-9a-f]{16}$/);
  assert.equal(a.content.business.taxid, "09ABCDE1234F1Z5");
  assert.equal(a.content.dateFormat, "DD/MM/YYYY");
  const changed = structuredClone(t);
  changed.business.address = "New address";
  assert.notEqual((await M.makeSnapshot(changed, M.DEFAULT_SETTINGS)).id, a.id);
  const relabeled = structuredClone(t);
  relabeled.defaultTaxRate = 18; // not render-relevant → same snapshot
  assert.equal((await M.makeSnapshot(relabeled, M.DEFAULT_SETTINGS)).id, a.id);
});

// ------------------------------------------------------------------ rendering

test("PREMNATH renders every required element", async () => {
  const render = loadRenderWorker();
  const snap = (await M.makeSnapshot(premnathTemplate(), M.DEFAULT_SETTINGS)).content;
  const ctxObj = M.buildRenderContext(invoice(), snap);
  const out = render(snap.layout, ctxObj, M.renderOptions(snap));
  assert.ok(out.ok, out.error);
  const html = out.html;
  for (const s of ["Bill/Cash Memo", "Mob: 9410054470", ">PREMNATH<", "Deals In :. Garden land Scaping", "Add:.18/2, Adresh Niketan", "GSTN: 09ABCDE1234F1Z5",
    "No. <span", ">332<", "30/11/2026", "M/S.", "S.E.W Pvt. Ltd.", "GSTIN: 09AAACS1234K1Z2", "Address", "S.No.", "Code", "DESCRIPTION OF GOODS", "Qty.", "Rate.",
    ">Rs.<", ">P.<", "TOTAL", "12,400", "A/c No.: 123456789012", "IFSC: SBIN0001234", "E.&amp;.O.E", "For PREMNATH", "Premnath", "Auth. Signature", "P01", "M02"]) {
    assert.ok(html.includes(s), `missing ${s}`);
  }
  // One table row per item: code, description, qty, rate, Rs. and P. stay together.
  const rows = tableRows(html).map((r) => r.cells);
  assert.deepEqual(rows.find((r) => r[0] === "1"), ["1", "P01", "Areca palm (large)", "4", "850", "3,400", "00"]);
  assert.deepEqual(rows.find((r) => r[0] === "2"), ["2", "M02", "Garden maintenance", "1", "9,000", "9,000", "00"]);
  assert.deepEqual(rows.at(-1), ["TOTAL", "12,400", "00"]);
  // A blank row keeps the item area at least 300px tall: 300 - 2 × 21.25.
  assert.ok(html.includes("height:257.5px;"));
  assert.ok(!html.includes("<br>"), "items must not be stacked with <br>");
});

test("PREMNATH: a long description stays on its own row; blank space shrinks as items are added", async () => {
  const render = loadRenderWorker();
  const snap = (await M.makeSnapshot(premnathTemplate(), M.DEFAULT_SETTINGS)).content;
  const long = "Snow White Aglaonema (with pot) — large ceramic planter, delivered and installed at site";
  const items = Array.from({ length: 16 }, (_, i) => ({ code: `C${i + 1}`, name: i === 0 ? long : `Plant ${i + 1}`, qty: 1, rate: 100, tax: 0 }));
  const out = render(snap.layout, M.buildRenderContext(invoice({ items }), snap), M.renderOptions(snap));
  assert.ok(out.ok, out.error);
  const rows = tableRows(out.html).map((r) => r.cells);
  assert.deepEqual(rows.find((r) => r[0] === "1"), ["1", "C1", long, "1", "100", "100", "00"]);
  assert.deepEqual(rows.find((r) => r[0] === "16"), ["16", "C16", "Plant 16", "1", "100", "100", "00"]);
  assert.ok(out.html.includes("height:0px;"), "no blank space once the items fill the area");
});

test("PREMNATH: Rs./P. widths come from the colgroup; big totals shrink so they stay inside the Rs. column", async () => {
  const render = loadRenderWorker();
  const snap = (await M.makeSnapshot(premnathTemplate(), M.DEFAULT_SETTINGS)).content;
  const totalCells = (rate) => {
    const out = render(snap.layout, M.buildRenderContext(invoice({ items: [{ code: "", name: "X", qty: 1, rate, tax: 0 }] }), snap), M.renderOptions(snap));
    assert.ok(out.ok, out.error);
    const row = tableRows(out.html).at(-1);
    return { cells: row.cells, sizes: [...row.html.matchAll(/font-size:(\d+)px;white-space:nowrap;/g)].map((m) => Number(m[1])), html: out.html };
  };
  const small = totalCells(18000);
  // With table-layout:fixed only the first row sets widths, so they must be in the colgroup.
  assert.match(small.html, /<colgroup><col style="width:38px;"><col style="width:60px;"><col><col style="width:52px;"><col style="width:60px;"><col style="width:72px;"><col style="width:30px;"><\/colgroup>/);
  assert.deepEqual(small.cells, ["TOTAL", "18,000", "00"]);
  assert.deepEqual(small.sizes, [16, 16]);
  assert.deepEqual(totalCells(999999.99).sizes, [16, 16]);
  assert.deepEqual(totalCells(2500000).cells, ["TOTAL", "25,00,000", "00"]);
  assert.deepEqual(totalCells(2500000).sizes, [14, 14]);
  assert.deepEqual(totalCells(12500000).sizes, [12, 12]);
});

test("default and classic layouts render; variables available", async () => {
  const render = loadRenderWorker();
  for (const layout of [DEFAULT_LAYOUT, CLASSIC_LAYOUT]) {
    const t = { ...premnathTemplate(), layout, numbering: { prefix: "INV-" } };
    const snap = (await M.makeSnapshot(t, M.DEFAULT_SETTINGS)).content;
    const out = render(layout, M.buildRenderContext(invoice({ notes: "Line 1\nLine 2" }), snap), M.renderOptions(snap));
    assert.ok(out.ok, out.error);
    assert.ok(out.html.includes("₹12,400.00"));
    assert.ok(out.html.includes("S.E.W Pvt. Ltd."));
  }
});

test("customer text is escaped; nl2br escapes before adding <br>", () => {
  const render = loadRenderWorker();
  const out = render("{{ client.name }}|{{ client.address | nl2br }}", { client: { name: "<img src=x onerror=alert(1)>", address: "<b>a</b>\nb" } });
  assert.equal(out.html, "&lt;img src=x onerror=alert(1)&gt;|&lt;b&gt;a&lt;/b&gt;<br>b");
});

test("template errors are reported with line numbers", () => {
  const render = loadRenderWorker();
  const out = render("line1\n{% if %}", {});
  assert.equal(out.ok, false);
  assert.match(out.error, /line 2/);
});

test("template code runs only inside the locked-down render worker", () => {
  const render = loadRenderWorker();
  // The classic Nunjucks escape works (Nunjucks is not a sandbox)…
  const out = render('{{ range.constructor("return typeof fetch + \'/\' + typeof XMLHttpRequest + \'/\' + typeof importScripts")() }}', {});
  assert.ok(out.ok, out.error);
  // …but there is no network or script loading inside the worker.
  assert.equal(out.html, "undefined/undefined/undefined");
});

// ------------------------------------------------------------------ operations / concurrency

async function invoiceDocWith(...invs) {
  const doc = M.emptyDoc("data/invoices/2026-27.json");
  const snap = await M.makeSnapshot(premnathTemplate(), M.DEFAULT_SETTINGS);
  for (const inv of invs) M.applyOp(doc, { type: "invoice.save", record: inv, baseVersion: null, snapshot: snap, checkNumber: true }, ctx);
  return { doc, snap };
}

test("records get stable ids, versions and audit fields", () => {
  const doc = M.emptyDoc(M.PATHS.customers);
  const r1 = M.applyOp(doc, { type: "customer.save", record: { id: "cus_1", name: "A" }, baseVersion: null }, ctx);
  assert.deepEqual(r1.record, { id: "cus_1", name: "A", version: 1, createdAt: ctx.now, createdBy: "amar", updatedAt: ctx.now, updatedBy: "amar" });
  const r2 = M.applyOp(doc, { type: "customer.save", record: { ...r1.record, name: "B", version: 99 }, baseVersion: 1 }, { user: "priya", now: "2026-12-01T00:00:00Z" });
  assert.equal(r2.record.version, 2);
  assert.equal(r2.record.createdBy, "amar");
  assert.equal(r2.record.updatedBy, "priya");
  assert.equal(r2.before.name, "A");
});

test("stale updates and deletes raise CONFLICT instead of overwriting", () => {
  const doc = M.emptyDoc(M.PATHS.templates);
  const t = premnathTemplate();
  M.applyOp(doc, { type: "template.save", record: t, baseVersion: null }, ctx);
  M.applyOp(doc, { type: "template.save", record: { ...t, label: "PREMNATH 2" }, baseVersion: 1 }, ctx); // other user → v2
  assert.throws(() => M.applyOp(doc, { type: "template.save", record: { ...t, label: "Mine" }, baseVersion: 1 }, ctx), (e) => e.code === "CONFLICT" && e.details.kind === "changed" && e.details.current.label === "PREMNATH 2");
  assert.throws(() => M.applyOp(doc, { type: "template.delete", id: t.id, baseVersion: 1 }, ctx), (e) => e.code === "CONFLICT");
  M.applyOp(doc, { type: "template.delete", id: t.id, baseVersion: 2 }, ctx);
  assert.throws(() => M.applyOp(doc, { type: "template.save", record: t, baseVersion: 2 }, ctx), (e) => e.code === "CONFLICT" && e.details.kind === "deleted");
  assert.throws(() => M.applyOp(M.emptyDoc(M.PATHS.templates), { type: "template.save", record: { ...t, label: "" }, baseVersion: null }, ctx), (e) => e.code === "VALIDATION");
});

test("record-level merge: editing invoice A succeeds after someone else changed invoice B", async () => {
  const { doc } = await invoiceDocWith(invoice({ id: "inv_a", number: "1" }), invoice({ id: "inv_b", number: "2" }));
  // Someone else updates B (A untouched, still version 1).
  const b = doc.invoices.find((i) => i.id === "inv_b");
  M.applyOp(doc, { type: "invoice.save", record: { ...b, notes: "theirs" }, baseVersion: 1, snapshot: null, checkNumber: false }, { user: "priya", now: ctx.now });
  // My edit of A, based on version 1, still applies cleanly.
  const a = doc.invoices.find((i) => i.id === "inv_a");
  const res = M.applyOp(doc, { type: "invoice.save", record: { ...a, notes: "mine" }, baseVersion: 1, snapshot: null, checkNumber: false }, ctx);
  assert.equal(res.record.version, 2);
  assert.equal(doc.invoices.find((i) => i.id === "inv_b").notes, "theirs");
});

test("invoice numbers are unique within a file across templates (incl. deleted)", async () => {
  const { doc, snap } = await invoiceDocWith(invoice({ id: "inv_a", number: "332" }));
  assert.throws(
    () => M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_b", number: "332 " }), baseVersion: null, snapshot: snap, checkNumber: true }, ctx),
    (e) => e.code === "NUMBER_TAKEN" && e.details.clash.id === "inv_a",
  );
  M.applyOp(doc, { type: "invoice.delete", id: "inv_a", baseVersion: 1 }, ctx);
  assert.throws(() => M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_b", number: "332" }), baseVersion: null, snapshot: snap, checkNumber: true }, ctx), (e) => e.code === "NUMBER_TAKEN");
  // Another template (e.g. a second design for the same bill book) can't reuse it either.
  assert.throws(
    () => M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_c", number: "332", templateId: "tpl_other" }), baseVersion: null, snapshot: snap, checkNumber: true }, ctx),
    (e) => e.code === "NUMBER_TAKEN",
  );
  M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_c", number: "333", templateId: "tpl_other" }), baseVersion: null, snapshot: snap, checkNumber: true }, ctx);
});

test("snapshots are shared, kept while referenced and pruned on purge", async () => {
  const { doc, snap } = await invoiceDocWith(invoice({ id: "inv_a", number: "1" }), invoice({ id: "inv_b", number: "2" }));
  assert.deepEqual(Object.keys(doc.snapshots), [snap.id]);
  assert.equal(doc.invoices[0].snapshotId, snap.id);
  assert.deepEqual(doc.invoices[0].totals, { subtotal: 12400, tax: 0, grand: 12400 });
  // Template changes later → a new invoice gets a new snapshot; old invoice keeps its own.
  const t2 = premnathTemplate();
  t2.business.address = "Moved";
  const snap2 = await M.makeSnapshot(t2, M.DEFAULT_SETTINGS);
  M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_c", number: "3" }), baseVersion: null, snapshot: snap2, checkNumber: true }, ctx);
  assert.equal(Object.keys(doc.snapshots).length, 2);
  assert.equal(doc.snapshots[doc.invoices[0].snapshotId].business.address.startsWith("18/2"), true);
  M.applyOp(doc, { type: "invoice.purge", id: "inv_c", baseVersion: 1 }, ctx);
  assert.deepEqual(Object.keys(doc.snapshots), [snap.id]);
  // soft delete + restore keep the record
  M.applyOp(doc, { type: "invoice.delete", id: "inv_a", baseVersion: 1 }, ctx);
  assert.ok(doc.invoices[0].deletedAt);
  M.applyOp(doc, { type: "invoice.restore", id: "inv_a", baseVersion: 2 }, ctx);
  assert.equal(doc.invoices[0].deletedAt, null);
  assert.equal(doc.invoices[0].version, 3);
  // Saving without a snapshot requires the referenced one to exist.
  assert.throws(() => M.applyOp(doc, { type: "invoice.save", record: invoice({ id: "inv_z", number: "9", snapshotId: "snap_missing" }), baseVersion: null, snapshot: null, checkNumber: true }, ctx), (e) => e.code === "SNAPSHOT_MISSING");
});

test("documents round-trip and broken files are reported with their path", async () => {
  const { doc } = await invoiceDocWith(invoice());
  const text = M.serializeDoc(doc);
  assert.deepEqual(M.parseDoc("data/invoices/2026-27.json", text), doc);
  assert.throws(() => M.parseDoc("data/customers.json", "{oops"), (e) => e.code === "INVALID_DATA" && e.details.path === "data/customers.json");
  assert.throws(() => M.parseDoc("data/customers.json", '{"schemaVersion":1,"customers":{}}'), (e) => e.code === "INVALID_DATA");
  assert.throws(() => M.parseDoc("data/customers.json", '{"schemaVersion":99,"customers":[]}'), (e) => e.code === "INVALID_DATA");
  const broken = structuredClone(doc);
  broken.invoices[0].snapshotId = "snap_nope";
  assert.throws(() => M.parseDoc("data/invoices/2026-27.json", JSON.stringify(broken)), (e) => e.code === "INVALID_DATA");
});

test("commit messages are meaningful", async () => {
  const { doc } = await invoiceDocWith();
  const snap = await M.makeSnapshot(premnathTemplate(), M.DEFAULT_SETTINGS);
  const op = { type: "invoice.save", record: invoice(), baseVersion: null, snapshot: snap, checkNumber: true };
  const res = M.applyOp(doc, op, ctx);
  const info = { templateLabel: "PREMNATH", currency: "₹", locale: "en-IN", dateFormat: "DD/MM/YYYY" };
  assert.equal(M.commitMessage(op, res, info), "Create invoice 332\n\nTemplate: PREMNATH\nCustomer: S.E.W Pvt. Ltd.\nDate: 30/11/2026\nTotal: ₹12,400.00");
  const upd = { ...op, record: res.record, baseVersion: 1, snapshot: null, checkNumber: false };
  assert.match(M.commitMessage(upd, M.applyOp(doc, upd, ctx), info), /^Update invoice 332\n/);
  assert.match(M.commitMessage({ type: "invoice.delete" }, { record: res.record }, info), /^Delete invoice 332\n/);
  assert.match(M.commitMessage({ type: "invoice.restore" }, { record: res.record }, info), /^Restore invoice 332\n/);
  assert.match(M.commitMessage({ type: "invoice.purge" }, { record: res.record }, info), /^Permanently delete invoice 332\n/);
  assert.equal(M.commitMessage({ type: "customer.save" }, { record: { name: "S.E.W Pvt. Ltd." } }), "Add customer S.E.W Pvt. Ltd.");
  assert.equal(M.commitMessage({ type: "customer.save" }, { record: { name: "X\nY" }, before: {} }), "Update customer X Y");
  assert.equal(M.commitMessage({ type: "template.save" }, { record: { label: "PREMNATH" }, before: {} }), "Update PREMNATH template");
  assert.equal(M.commitMessage({ type: "template.save" }, { record: { label: "Consulting" } }), "Add Consulting template");
  assert.equal(M.commitMessage({ type: "template.delete" }, { record: { label: "Consulting" } }), "Delete Consulting template");
});
