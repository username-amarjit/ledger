// PDF fidelity: fonts come only from this site, and the helpers that recover
// the design's border widths (browsers round them to screen pixels).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { cssLengthToPx, splitSelectorList, selectorSpecificity, imagePdf, rgbaToFlate } from "../js/render.js";
import zlib from "node:zlib";

const ROOT = new URL("../", import.meta.url);
const read = (f) => fs.readFileSync(new URL(f, ROOT), "utf8");

test("fonts are served by this site only: no Google Fonts or other font servers", () => {
  for (const f of ["index.html", "styles.css", "invoice.css", "fonts.css", "js/render.js", "js/app.js"]) {
    assert.doesNotMatch(read(f), /fonts\.googleapis|fonts\.gstatic|https?:\/\/[^"')\s]+\.(woff2?|ttf|otf)/i, `${f} loads fonts from elsewhere`);
  }
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(read("index.html"))[1];
  assert.match(csp, /font-src 'self';/);
  assert.match(csp, /style-src 'self' 'unsafe-inline';/);
  assert.match(read("index.html"), /<link rel="stylesheet" href="fonts\.css">/);
  assert.match(read("js/render.js"), /<link rel="stylesheet" href="fonts\.css"><link rel="stylesheet" href="invoice\.css">/);
});

test("every font in fonts.css exists, is woff2, is licensed, and is deployed", () => {
  const css = read("fonts.css");
  const urls = [...new Set([...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]))];
  assert.ok(urls.length >= 10);
  for (const u of urls) {
    assert.match(u, /^fonts\/[\w.-]+\.woff2$/);
    const bytes = fs.readFileSync(new URL(u, ROOT));
    assert.equal(bytes.toString("latin1", 0, 4), "wOF2", `${u} isn't a woff2 file`);
  }
  for (const family of ["arimo", "inter", "fraunces", "dancing-script"]) {
    assert.match(read(`fonts/LICENSE-${family}.txt`), /SIL OPEN FONT LICENSE Version 1\.1/i);
  }
  // The invoice families used by designs are all defined, with Arial kept as the device's own where present.
  for (const family of ["Arial", "Inter", "Fraunces", "Dancing Script"]) assert.match(css, new RegExp(`font-family:'${family}'`));
  assert.match(css, /src:local\('Arial'\),local\('ArialMT'\),url\(fonts\/arimo-latin-wght-normal\.woff2\)/);
  assert.match(css, /src:local\('Arial Bold'\),local\('Arial-BoldMT'\)/);
  const pages = read(".github/workflows/pages.yml");
  assert.match(pages, /cp index\.html styles\.css invoice\.css fonts\.css config\.js _site\//);
  assert.match(pages, /cp fonts\/\*\.woff2 fonts\/\*\.txt _site\/fonts\//);
  assert.match(read("tools/dev.mjs"), /fonts\\\/\[\\w\.-\]\+\\\.\(woff2\|txt\)/);
});

test("invoice.css border widths are readable (no var() inside border shorthands)", () => {
  assert.doesNotMatch(read("invoice.css"), /border(-(top|right|bottom|left))?:[^;{}]*var\(/);
});

test("CSS lengths for border widths", () => {
  assert.equal(cssLengthToPx("1.5px"), 1.5);
  assert.equal(cssLengthToPx(" 2PX "), 2);
  assert.equal(cssLengthToPx(".5px"), 0.5);
  assert.equal(cssLengthToPx("0"), 0);
  assert.equal(cssLengthToPx("thin"), 1);
  assert.equal(cssLengthToPx("medium"), 3);
  assert.ok(Math.abs(cssLengthToPx("1pt") - 4 / 3) < 1e-9);
  assert.ok(Math.abs(cssLengthToPx("0.5mm") - 1.8897637795) < 1e-6);
  assert.equal(cssLengthToPx("0.1em", 15), 1.5);
  assert.equal(cssLengthToPx("0.125rem", 13, 16), 2);
  for (const v of ["var(--w)", "calc(1px + 1px)", "inherit", "", "2", "-1px", "1.5%"]) assert.equal(cssLengthToPx(v), null, v);
});

test("selector lists and specificity", () => {
  assert.deepEqual(splitSelectorList("td, .a > b ,th:is(.x, .y)"), ["td", ".a > b", "th:is(.x, .y)"]);
  assert.deepEqual(splitSelectorList('a[title="x,y"], b'), ['a[title="x,y"]', "b"]);
  const s = selectorSpecificity;
  assert.equal(s("td"), 1);
  assert.equal(s("table.pv-items thead th"), 1003);
  assert.equal(s(".pv-total-row.grand"), 2000);
  assert.equal(s("#page td.r"), 1001001);
  assert.equal(s("td:first-child"), 1001);
  assert.equal(s("p::before"), 2);
  assert.ok(s(".a .b") > s("div span td"));
  assert.ok(s("#x") > s(".a.b.c.d"));
});

// Reads back what imagePdf wrote: objects via the xref table, the picture.
function parsePdf(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)[1]);
  assert.equal(text.slice(startxref, startxref + 4), "xref", "startxref points at the xref table");
  const [, count, entries] = /^xref\n0 (\d+)\n([\s\S]*?)trailer/.exec(text.slice(startxref));
  const lines = entries.match(/.{20}/gs);
  assert.equal(lines.length, Number(count));
  assert.equal(lines[0], "0000000000 65535 f \n");
  const objects = {};
  lines.slice(1).forEach((l, i) => {
    assert.match(l, /^\d{10} 00000 n \n$/, "xref entries are exactly 20 bytes");
    const at = Number(l.slice(0, 10));
    assert.equal(text.slice(at, at + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`, `xref entry ${i + 1} points at its object`);
    objects[i + 1] = text.slice(at, text.indexOf("\nendobj\n", at));
  });
  return { text, objects, trailer: text.slice(text.indexOf("trailer", startxref)) };
}

test("PDF file: one A4 page, one picture, nothing else; xref offsets exact; pixels lossless", async () => {
  const width = 5, height = 3;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([(i * 37) % 256, (i * 91) % 256, 255 - i, 255], i * 4);
  const data = await rgbaToFlate(rgba, width, height);
  const bytes = imagePdf({ width, height, filter: "FlateDecode", data }, { title: "Invoice 340 — बिल (₹)", date: new Date(Date.UTC(2026, 11, 1, 5, 6, 7)) });
  assert.equal(Buffer.from(bytes).toString("latin1", 0, 9), "%PDF-1.4\n");
  const { text, objects, trailer } = parsePdf(bytes);
  assert.match(trailer, /<< \/Size 7 \/Root 1 0 R \/Info 6 0 R >>/);
  assert.match(objects[3], /\/MediaBox \[0 0 595\.28 841\.89\]/);
  // Nothing active or external.
  assert.doesNotMatch(text, /\/(JavaScript|JS|OpenAction|AA|Launch|URI|EmbeddedFile|AcroForm|Font)\b/);
  // Picture fills the page width, top aligned.
  assert.match(objects[4], /q 595\.28 0 0 357\.168 0 484\.722 cm \/Im0 Do Q/);
  assert.match(objects[5], /\/Width 5 \/Height 3 \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/Filter \/FlateDecode \/DecodeParms << \/Predictor 15 \/Colors 3 \/BitsPerComponent 8 \/Columns 5 >>/);
  // Decode exactly as a PDF viewer would: inflate, then undo the PNG predictor.
  const len = Number(/\/Length (\d+) >>\nstream\n/.exec(objects[5])[1]);
  const start = objects[5].indexOf("stream\n") + 7;
  const streamOffset = text.indexOf(objects[5]) + start;
  const rows = zlib.inflateSync(Buffer.from(bytes.subarray(streamOffset, streamOffset + len)));
  const rgb = [];
  let prev = new Array(width * 3).fill(0);
  for (let y = 0; y < height; y++) {
    assert.equal(rows[y * (width * 3 + 1)], 2, "Up predictor on every row");
    const row = [...rows.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1))].map((v, k) => (v + prev[k]) & 255);
    rgb.push(...row);
    prev = row;
  }
  const expected = [];
  for (let i = 0; i < width * height; i++) expected.push(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  assert.deepEqual(rgb, expected);
  // Title in UTF-16 (any language), creation date, no other metadata.
  const title = /\/Title <FEFF([0-9A-F]+)>/.exec(objects[6])[1];
  assert.equal(Buffer.from(title, "hex").swap16().toString("utf16le"), "Invoice 340 — बिल (₹)");
  assert.match(objects[6], /\/Creator \(Ledger\) \/Producer \(Ledger\) \/CreationDate \(D:20261201050607Z\)/);
});

test("PDF file: tall pictures are shrunk onto one page; JPEG pictures need no predictor", () => {
  const bytes = imagePdf({ width: 100, height: 200, filter: "DCTDecode", data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }, { title: "" });
  const { objects } = parsePdf(bytes);
  assert.match(objects[4], /q 420\.945 0 0 841\.89 87\.167 0 cm/);
  assert.match(objects[5], /\/Filter \/DCTDecode \/Length 4 >>/);
  assert.doesNotMatch(objects[5], /DecodeParms/);
  assert.match(objects[6], /\/Title <FEFF0049006E0076006F006900630065>/, "defaults to “Invoice”");
});
