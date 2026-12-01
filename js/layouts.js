// Built-in starter invoice designs (Nunjucks / Jinja-style).
// DEFAULT and CLASSIC are copied verbatim from the original app. PREMNATH is
// the original Bill/Cash Memo design with three changes:
//  - one table row per item (a wrapped description used to push the rows
//    below it out of line), with Rs. and P. as real columns;
//  - the business GSTN in the footer under IFSC (as in the PREMNATH design
//    with GSTN that the business already used);
//  - the customer's GSTIN on the blank second "M/S." line, when there is one.
// Templates stored in data/templates.json are independent copies - editing
// these starters never changes existing templates or invoices.

export const DEFAULT_LAYOUT = `<div class="pv-head">
  <div>
    <div class="pv-brand-mono">{{ business.initials }}</div>
    <div class="pv-biz-name">{{ business.name | default('Business name') }}</div>
    <div class="pv-biz-detail">
      {% if business.address %}{{ business.address | nl2br }}<br>{% endif %}
      {% if business.phone %}{{ business.phone }} &nbsp;&middot;&nbsp; {% endif %}{{ business.email }}
      {% if business.taxid %}<br>Tax ID: {{ business.taxid }}{% endif %}
    </div>
  </div>
  <div>
    <div class="pv-doc-title">Invoice</div>
    <div class="pv-doc-meta">
      <b>{{ invoice.number }}</b><br>
      {% if invoice.period %}{{ invoice.period }}<br>{% endif %}
      Issued {{ invoice.date | date }}<br>
      Due {{ invoice.duedate | date }}
    </div>
  </div>
</div>
<div class="pv-parties">
  <div>
    <div class="pv-party-label">Bill to</div>
    <div class="pv-party-name">{{ client.name | default('Client name') }}</div>
    <div class="pv-party-detail">
      {% if client.address %}{{ client.address | nl2br }}<br>{% endif %}
      {{ client.email }}
      {% if client.taxid %}<br>Tax ID: {{ client.taxid }}{% endif %}
    </div>
  </div>
</div>
{% if items.length %}
<table class="pv-items">
  <thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Tax</th><th class="r">Amount</th></tr></thead>
  <tbody>
    {% for item in items %}
    <tr>
      <td class="pv-item-name">{{ item.name | default('Untitled item') }}</td>
      <td class="r num">{{ item.qty }}</td>
      <td class="r num">{{ item.rate | money }}</td>
      <td class="r num">{{ item.tax }}%</td>
      <td class="r num">{{ (item.qty * item.rate) | money }}</td>
    </tr>
    {% endfor %}
  </tbody>
</table>
<div class="pv-totals">
  <div class="pv-total-row"><span>Subtotal</span><span class="num">{{ totals.subtotal | money }}</span></div>
  <div class="pv-total-row"><span>Tax</span><span class="num">{{ totals.tax | money }}</span></div>
  <div class="pv-total-row grand"><span>Total</span><span class="num">{{ totals.grand | money }}</span></div>
</div>
{% else %}
<div class="empty-state">Add an item to see it appear here</div>
{% endif %}
<div class="pv-foot">
  <div class="pv-foot-block">
    {% if bank %}<div class="pv-foot-label">Payment details</div>{{ bank | nl2br }}{% endif %}
    {% if notes %}<div class="pv-foot-label" style="margin-top:12px;">Notes</div>{{ notes | nl2br }}{% endif %}
    {% if terms %}<div class="pv-foot-label" style="margin-top:12px;">Terms</div>{{ terms | nl2br }}{% endif %}
  </div>
  <div class="pv-stamp">Thank you</div>
</div>`;

// Items table of the PREMNATH design. Each item is its own table row, so a
// description that wraps onto a second line keeps its code, quantity, rate and
// amount level with it. The blank row below the items keeps the body at least
// 300px tall, like a printed bill book; Rs. and P. are separate columns so
// their dividing line runs the full height. Column widths are set only in the
// <colgroup>: with table-layout:fixed, widths on cells below the first header
// row are ignored. The Rs. column fits a 16px bold total up to ₹9,99,999; larger
// totals are drawn smaller so they never run over the Rs./P. line.
export function premnathItemsTable({ code = true } = {}) {
  const line = "1.5px solid #000";
  const th = (label, align) =>
    `          <th rowspan="2" style="border-right:${line};border-bottom:${line};padding:3px 5px;font-size:12.5px;text-align:${align};font-weight:700;">${label}</th>`;
  const td = (value, align, last = false, extra = "", pad = "0 5px") =>
    `          <td style="${last ? "" : `border-right:${line};`}padding:${pad};font-size:12.5px;line-height:1.7;text-align:${align};vertical-align:top;${extra}">${value}</td>`;
  const nowrap = "white-space:nowrap;";
  const totalSize = "font-size:{{ 16 if totals.grand < 1000000 else (14 if totals.grand < 10000000 else 12) }}px;";
  const widths = [38, ...(code ? [60] : []), null, 52, 60, 72, 30];
  const blank = widths.map((_, i) => {
    const border = i < widths.length - 1 ? `border-right:${line};` : "";
    const height = i === 0 ? "height:{{ filler if filler > 0 else 0 }}px;" : "";
    return `          <td style="${border}padding:0;${height}"></td>`;
  });
  return [
    `    <table style="width:100%;border-collapse:collapse;table-layout:fixed;">`,
    `      <colgroup>${widths.map((w) => (w ? `<col style="width:${w}px;">` : "<col>")).join("")}</colgroup>`,
    `      <thead>`,
    `        <tr>`,
    th("S.No.", "center"),
    ...(code ? [th("Code", "center")] : []),
    th("DESCRIPTION OF GOODS", "left"),
    th("Qty.", "center"),
    th("Rate.", "center"),
    `          <th colspan="2" style="border-bottom:${line};padding:0;font-size:12.5px;text-align:center;font-weight:700;">Amount</th>`,
    `        </tr>`,
    `        <tr>`,
    `          <th style="border-right:${line};border-bottom:${line};padding:0 0 0 5px;font-size:12.5px;text-align:left;font-weight:700;">Rs.</th>`,
    `          <th style="border-bottom:${line};padding:0 0 0 5px;font-size:12.5px;text-align:left;font-weight:700;">P.</th>`,
    `        </tr>`,
    `      </thead>`,
    `      <tbody>`,
    `        {% for item in items %}`,
    `        <tr>`,
    td("{{ loop.index }}", "center"),
    ...(code ? [td("{{ item.code }}", "center", false, "overflow-wrap:anywhere;")] : []),
    td("{{ item.name }}", "left", false, "overflow-wrap:anywhere;"),
    td("{{ item.qty }}", "center", false, nowrap, "0 3px"),
    td("{{ item.rate | rupees }}", "center", false, nowrap, "0 3px"),
    td("{{ (item.qty * item.rate) | rupees }}", "right", false, nowrap),
    td("{{ (item.qty * item.rate) | paise }}", "right", true, nowrap),
    `        </tr>`,
    `        {% endfor %}`,
    `        {% set filler = 300 - 21.25 * (items | length) %}`,
    `        <tr>`,
    ...blank,
    `        </tr>`,
    `        <tr>`,
    `          <td colspan="${code ? 5 : 4}" style="border-top:${line};text-align:right;font-weight:700;font-size:13px;padding:4px 8px;">TOTAL</td>`,
    `          <td style="border-top:${line};border-right:${line};text-align:right;font-weight:700;padding:4px 3px;${totalSize}${nowrap}">{{ totals.grand | rupees }}</td>`,
    `          <td style="border-top:${line};text-align:right;font-weight:700;padding:4px 4px;${totalSize}${nowrap}">{{ totals.grand | paise }}</td>`,
    `        </tr>`,
    `      </tbody>`,
    `    </table>`,
  ].join("\n");
}

export const PREMNATH_LAYOUT = `<div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
  <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:2px;">
    <span>Bill/Cash Memo</span><span>Mob: {{ business.phone }}</span>
  </div>
  <div style="text-align:center;font-size:48px;font-weight:800;letter-spacing:1px;line-height:1;margin:2px 0 4px;">{{ business.name }}</div>
  {% if custom.deals_in %}<div style="text-align:center;font-size:12.5px;line-height:1.35;margin:0 auto;max-width:440px;font-weight:600;">{{ custom.deals_in }}</div>{% endif %}
  <div style="text-align:center;font-size:12.5px;font-weight:600;margin-top:2px;">Add:.{{ business.address }}</div>

  <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:15px;margin:10px 0 6px;">
    <span>No. <span style="font-weight:700;font-size:20px;letter-spacing:2px;">{{ invoice.number }}</span></span>
    <span>Date: <span style="font-weight:700;">{{ invoice.date | date }}</span></span>
  </div>

  <div style="border:1.5px solid #000;">
    <div style="padding:8px 10px 4px;">
      <div style="display:flex;align-items:baseline;font-size:13px;font-weight:700;">M/S.<span style="flex:1;margin-left:6px;">{{ client.name }}</span></div>
      <div style="display:flex;align-items:baseline;font-size:13px;font-weight:700;margin-top:10px;min-height:14px;"><span style="flex:1;">{% if client.taxid %}GSTIN: {{ client.taxid }}{% endif %}</span></div>
    </div>
    <div style="display:flex;align-items:baseline;font-size:13px;font-weight:700;padding:6px 10px 8px;border-bottom:1.5px solid #000;">Address<span style="flex:1;margin-left:6px;">{{ client.address }}</span></div>

${premnathItemsTable()}
  </div>

  <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:8px;">
    <div style="font-size:12.5px;font-weight:700;line-height:1.6;">
      {% if custom.account_no %}<div>A/c No.: {{ custom.account_no }}</div>{% endif %}
      {% if custom.ifsc %}<div>IFSC: {{ custom.ifsc }}</div>{% endif %}
      {% if business.taxid %}<div>GSTN: {{ business.taxid }}</div>{% endif %}
      <div style="margin-top:6px;">E.&amp;.O.E</div>
    </div>
    <div style="text-align:right;">
      <div style="font-size:18px;font-weight:800;">For {{ business.name }}</div>
      {% if custom.signature %}<div style="font-family:'Dancing Script',cursive;font-size:30px;font-weight:700;line-height:1;margin-top:26px;">{{ custom.signature }}</div><div style="border-top:1px solid #000;width:170px;margin-left:auto;margin-top:2px;"></div>{% else %}<div style="margin-top:50px;"></div>{% endif %}
      <div style="font-size:13px;font-weight:700;margin-top:2px;">Auth. Signature</div>
    </div>
  </div>
</div>`;

export const CLASSIC_LAYOUT = `<div style="font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
  <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #000;padding-bottom:12px;margin-bottom:14px;">
    <div>
      <div style="font-size:26px;font-weight:800;letter-spacing:0.5px;">{{ business.name | default('Business name') }}</div>
      <div style="font-size:12px;line-height:1.5;margin-top:6px;max-width:300px;">
        {% if business.address %}{{ business.address | nl2br }}<br>{% endif %}
        {% if business.phone %}Mob: {{ business.phone }}{% endif %}{% if business.email %} &nbsp;·&nbsp; {{ business.email }}{% endif %}
        {% if business.taxid %}<br>GSTIN: {{ business.taxid }}{% endif %}
      </div>
    </div>
    <div style="text-align:right;">
      <div style="font-size:22px;font-weight:700;">INVOICE</div>
      <div style="font-size:12px;margin-top:6px;line-height:1.6;"><b>{{ invoice.number }}</b><br>Date: {{ invoice.date | date }}{% if invoice.duedate %}<br>Due: {{ invoice.duedate | date }}{% endif %}</div>
    </div>
  </div>
  <div style="display:flex;justify-content:space-between;gap:20px;margin-bottom:14px;">
    <div><div style="font-size:10.5px;letter-spacing:0.04em;color:#666;font-weight:700;">BILL TO</div>
      <div style="font-size:13px;font-weight:600;margin-top:3px;">{{ client.name | default('Client name') }}</div>
      <div style="font-size:12px;color:#444;line-height:1.5;">{% if client.address %}{{ client.address | nl2br }}{% endif %}{% if client.email %}<br>{{ client.email }}{% endif %}{% if client.taxid %}<br>GSTIN: {{ client.taxid }}{% endif %}</div>
    </div>
    {% if custom.po_number %}<div style="text-align:right;font-size:12px;"><span style="color:#666;">PO Number</span><br><b>{{ custom.po_number }}</b></div>{% endif %}
  </div>
  <table style="width:100%;border-collapse:collapse;">
    <thead><tr>
      <th style="border:1px solid #000;padding:5px 6px;font-size:11.5px;text-align:left;background:#f2f2f2;">Description</th>
      <th style="border:1px solid #000;padding:5px 6px;font-size:11.5px;text-align:center;width:55px;background:#f2f2f2;">Qty</th>
      <th style="border:1px solid #000;padding:5px 6px;font-size:11.5px;text-align:right;width:80px;background:#f2f2f2;">Rate</th>
      <th style="border:1px solid #000;padding:5px 6px;font-size:11.5px;text-align:right;width:90px;background:#f2f2f2;">Amount</th>
    </tr></thead>
    <tbody>
      {% for item in items %}
      <tr>
        <td style="border:1px solid #000;padding:5px 6px;font-size:12.5px;">{{ item.name }}</td>
        <td style="border:1px solid #000;padding:5px 6px;font-size:12.5px;text-align:center;">{{ item.qty }}</td>
        <td style="border:1px solid #000;padding:5px 6px;font-size:12.5px;text-align:right;">{{ item.rate | money }}</td>
        <td style="border:1px solid #000;padding:5px 6px;font-size:12.5px;text-align:right;">{{ (item.qty * item.rate) | money }}</td>
      </tr>
      {% endfor %}
    </tbody>
  </table>
  <div style="display:flex;justify-content:flex-end;margin-top:10px;">
    <table style="border-collapse:collapse;min-width:240px;">
      <tr><td style="padding:3px 8px;font-size:12.5px;">Subtotal</td><td style="padding:3px 8px;font-size:12.5px;text-align:right;">{{ totals.subtotal | money }}</td></tr>
      <tr><td style="padding:3px 8px;font-size:12.5px;">Tax</td><td style="padding:3px 8px;font-size:12.5px;text-align:right;">{{ totals.tax | money }}</td></tr>
      <tr><td style="padding:6px 8px;font-size:15px;font-weight:700;border-top:2px solid #000;">Total</td><td style="padding:6px 8px;font-size:15px;font-weight:700;text-align:right;border-top:2px solid #000;">{{ totals.grand | money }}</td></tr>
    </table>
  </div>
  <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:24px;">
    <div style="font-size:11.5px;color:#444;line-height:1.6;max-width:300px;">
      {% if custom.account_no %}<div>A/c No.: {{ custom.account_no }}</div>{% endif %}
      {% if custom.ifsc %}<div>IFSC: {{ custom.ifsc }}</div>{% endif %}
      {% if bank %}<div>{{ bank | nl2br }}</div>{% endif %}
      {% if terms %}<div style="margin-top:6px;">{{ terms | nl2br }}</div>{% endif %}
      {% if notes %}<div style="margin-top:6px;">{{ notes | nl2br }}</div>{% endif %}
    </div>
    <div style="text-align:right;">
      <div style="font-size:15px;font-weight:700;">For {{ business.name }}</div>
      {% if custom.signature %}<div style="font-family:'Dancing Script',cursive;font-size:28px;font-weight:700;margin-top:24px;">{{ custom.signature }}</div>{% else %}<div style="margin-top:46px;"></div>{% endif %}
      <div style="font-size:12px;font-weight:600;border-top:1px solid #000;padding-top:2px;display:inline-block;">Authorised Signature</div>
    </div>
  </div>
</div>`;

export const STARTER_DESIGNS = [
  { id: "default", label: "Default (modern)", layout: DEFAULT_LAYOUT },
  { id: "premnath", label: "PREMNATH (Bill / Cash Memo)", layout: PREMNATH_LAYOUT },
  { id: "classic", label: "Classic (bordered GST style)", layout: CLASSIC_LAYOUT },
];

// The PREMNATH business as originally seeded by the app; used by
// "Set up data repository" on a fresh installation.
export function premnathStarterTemplate(newId) {
  return {
    id: newId("tpl"),
    label: "PREMNATH",
    business: {
      name: "PREMNATH",
      address: "18/2, Adresh Niketan, Deepak Vihar, Khora Colony, Gzb (U.P.)",
      phone: "9410054470",
      email: "",
      taxid: "",
    },
    currency: "₹",
    numbering: { prefix: "" },
    defaultTaxRate: 0,
    paymentTermsDays: 0,
    bank: "",
    terms: "",
    customFields: [
      { id: newId("cf"), key: "deals_in", label: "Deals In", scope: "template",
        value: "Deals In :. Garden land Scaping, Garden Maintenance Plants, New Garden Indoor & Outdoor Plants Pot Dealer, Water Fall Etc." },
      { id: newId("cf"), key: "account_no", label: "Account No.", scope: "template", value: "" },
      { id: newId("cf"), key: "ifsc", label: "IFSC Code", scope: "template", value: "" },
      { id: newId("cf"), key: "signature", label: "Signature name", scope: "template", value: "" },
    ],
    layout: PREMNATH_LAYOUT,
  };
}

// Sample data for the template design preview (same as the original app).
export function sampleInvoice(todayISO, addDaysISO, monthLabel) {
  const today = todayISO();
  return {
    number: "INV-001",
    date: today,
    period: monthLabel(today),
    duedate: addDaysISO(today, 15),
    client: { name: "Sample Client Co.", address: "221B Example Street\nSampleton, ST 12345", email: "client@example.com", taxid: "29ABCDE1234F1Z5" },
    items: [
      { code: "DSN", name: "Design consultation", qty: 2, rate: 150, tax: 5 },
      { code: "DEV", name: "Development hours", qty: 10, rate: 80, tax: 5 },
    ],
    customValues: {},
    notes: "Thanks for your business!",
  };
}
