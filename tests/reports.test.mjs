import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../js/model.js";

const inv = (o) => ({ id: o.id, number: o.number, date: o.date, templateId: o.templateId || "tpl_a", client: o.client || { name: "Customer" }, items: o.items, notes: o.notes || "" });

const INVOICES = [
  inv({
    id: "i1",
    number: "337",
    date: "2026-10-05",
    client: { name: "Narendra Tank", taxid: "07AAACN1234Q1Z5", address: "Karol Bagh" },
    items: [
      { code: "FB-01", name: "Ficus Benjamina", qty: 2, rate: 500, tax: 5 },
      { code: "PT-9", name: "Ceramic pot", qty: 1, rate: 1000, tax: 18 },
    ],
  }),
  inv({ id: "i2", number: "338", date: "2026-11-12", client: { name: "S.E.W Pvt. Ltd." }, items: [{ code: "", name: "Money plant", qty: 5, rate: 600, tax: 5 }], notes: "Delivered to site" }),
  inv({ id: "i3", number: "043", date: "2026-11-20", templateId: "tpl_quote", client: { name: "Narendra Tank" }, items: [{ code: "", name: "Maintenance", qty: 1, rate: 250.5, tax: 0 }] }),
  inv({ id: "i4", number: "301", date: "2026-03-31", client: { name: "Old customer" }, items: [{ code: "", name: "Last year", qty: 1, rate: 100, tax: 5 }] }),
];

test("period presets follow the calendar and the financial year", () => {
  assert.deepEqual(M.periodRange("this-month", "2026-11-30", 4), { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(M.periodRange("last-month", "2026-11-30", 4), { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(M.periodRange("this-fy", "2026-11-30", 4), { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(M.periodRange("last-fy", "2026-11-30", 4), { from: "2025-04-01", to: "2026-03-31" });
  assert.deepEqual(M.periodRange("last-month", "2027-01-15", 4), { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(M.periodRange("this-fy", "2027-01-15", 4), { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(M.periodRange("this-fy", "2026-04-01", 4), { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(M.periodRange("this-fy", "2026-03-31", 4), { from: "2025-04-01", to: "2026-03-31" });
  assert.deepEqual(M.periodRange("this-fy", "2026-11-30", 1), { from: "2026-01-01", to: "2026-12-31" });
  assert.deepEqual(M.periodRange("last-month", "2024-03-31", 4), { from: "2024-02-01", to: "2024-02-29" });
  assert.equal(M.periodRange("all", "2026-11-30", 4), null);
});

test("history filters: words across number, customer, GSTIN, address, items, notes; template; dates; amount", () => {
  const ids = (f) => M.filterInvoices(INVOICES, f).map((i) => i.id);
  assert.deepEqual(ids({}), ["i1", "i2", "i3", "i4"]);
  assert.deepEqual(ids({ query: "narendra" }), ["i1", "i3"]);
  assert.deepEqual(ids({ query: "NARENDRA ficus" }), ["i1"], "every word must match");
  assert.deepEqual(ids({ query: "07aaacn" }), ["i1"], "customer GSTIN");
  assert.deepEqual(ids({ query: "pt-9" }), ["i1"], "item code");
  assert.deepEqual(ids({ query: "karol" }), ["i1"], "address");
  assert.deepEqual(ids({ query: "delivered" }), ["i2"], "notes");
  assert.deepEqual(ids({ query: "043" }), ["i3"], "number");
  assert.deepEqual(ids({ templateId: "tpl_quote" }), ["i3"]);
  assert.deepEqual(ids({ from: "2026-11-01", to: "2026-11-30" }), ["i2", "i3"]);
  assert.deepEqual(ids({ ...M.periodRange("this-fy", "2026-11-30", 4) }), ["i1", "i2", "i3"]);
  // i1 = 1000 + 50 + 1000 + 180 = 2230; i2 = 3150; i3 = 250.50; i4 = 105
  assert.deepEqual(ids({ minAmount: "2230" }), ["i1", "i2"], "min is inclusive");
  assert.deepEqual(ids({ maxAmount: "250.5" }), ["i3", "i4"], "max is inclusive");
  assert.deepEqual(ids({ minAmount: "", maxAmount: "" }), ["i1", "i2", "i3", "i4"], "empty boxes don't filter");
});

test("summary: totals per invoice, month and tax rate match the invoices", () => {
  const s = M.summarizeInvoices(M.filterInvoices(INVOICES, M.periodRange("this-fy", "2026-11-30", 4)));
  assert.equal(s.count, 3);
  assert.deepEqual([s.subtotal, s.tax, s.grand], [5250.5, 380, 5630.5]);
  assert.deepEqual(s.currencies, ["₹"]);
  assert.deepEqual(
    s.months.map((m) => [m.label, m.count, m.subtotal, m.tax, m.grand]),
    [
      ["October 2026", 1, 2000, 230, 2230],
      ["November 2026", 2, 3250.5, 150, 3400.5],
    ],
  );
  assert.deepEqual(
    s.rates.map((r) => [r.rate, r.taxable, r.tax]),
    [
      [0, 250.5, 0],
      [5, 4000, 200],
      [18, 1000, 180],
    ],
  );
  // Each invoice's totals are the same as the stored/printed ones.
  for (const row of s.rows) assert.deepEqual(row.totals, M.computeTotals(M.cleanItems(row.invoice.items)));
  const mixed = M.summarizeInvoices(INVOICES, (i) => (i.id === "i3" ? "$" : "₹"));
  assert.deepEqual(mixed.currencies.sort(), ["$", "₹"]);
  assert.equal(M.summarizeInvoices([]).count, 0);
});

test("CSV exports: rate columns, totals row, escaping and formula protection", () => {
  const s = M.summarizeInvoices(M.filterInvoices(INVOICES, M.periodRange("this-fy", "2026-11-30", 4)));
  const parse = (csv) => csv.trimEnd().split("\r\n");
  const lines = parse(M.invoicesCsv(s, { templateLabelOf: (i) => (i.templateId === "tpl_quote" ? "Quotation" : "PREMNATH"), dateFormat: "DD/MM/YYYY" }));
  assert.equal(lines[0], "Date,Invoice number,Template,Customer,Customer GSTIN,Taxable @0%,Tax @0%,Taxable @5%,Tax @5%,Taxable @18%,Tax @18%,Taxable value,Tax,Total");
  assert.equal(lines[1], "05/10/2026,337,PREMNATH,Narendra Tank,07AAACN1234Q1Z5,0.00,0.00,1000.00,50.00,1000.00,180.00,2000.00,230.00,2230.00");
  assert.equal(lines.at(-1), "Total,3 invoices,,,,250.50,0.00,4000.00,200.00,1000.00,180.00,5250.50,380.00,5630.50");
  assert.equal(lines.length, 5);

  const monthly = parse(M.monthlyCsv(s));
  assert.equal(monthly[0], "Month,Invoices,Taxable @0%,Tax @0%,Taxable @5%,Tax @5%,Taxable @18%,Tax @18%,Taxable value,Tax,Total");
  assert.equal(monthly[2], "November 2026,2,250.50,0.00,3000.00,150.00,0.00,0.00,3250.50,150.00,3400.50");
  assert.equal(monthly.at(-1), "Total,3,250.50,0.00,4000.00,200.00,1000.00,180.00,5250.50,380.00,5630.50");

  assert.equal(M.toCSV([['He said "hi", then left', "two\nlines", "=HYPERLINK(\"x\")", "+91 98", "@SUM", "-1+2", 12.346, 0]]), '"He said ""hi"", then left","two\nlines","\'=HYPERLINK(""x"")",\'+91 98,\'@SUM,\'-1+2,12.35,0.00\r\n');
});
