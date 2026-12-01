// Renderer facade: runs templates in the render worker, shows the result in a
// sandboxed iframe, prints, and generates PDFs on demand (never stored).
//
// SECURITY: rendered invoice HTML is untrusted (templates are editable). It is
// only ever placed inside <iframe sandbox="allow-same-origin allow-modals">:
// scripts and inline event handlers cannot run there, forms/popups/top-level
// navigation are blocked, and its styles can't leak into the app. Trusted code
// in this page drives printing and html2canvas from outside the frame.

export const PAGE_WIDTH = 528; // px — the desktop preview width of the original app; PDFs use the same width on every device
const RENDER_TIMEOUT_MS = 3000;
const FONT_TIMEOUT_MS = 5000;

// Fonts come from this site (fonts.css), never from the internet, so every
// device lays out and paints invoices with the same fonts, online or offline.
const FRAME_DOC = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="fonts.css"><link rel="stylesheet" href="invoice.css"></head>
<body><div class="invoice-page" id="page"></div></body></html>`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ worker

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./render-worker.js", import.meta.url));
  worker.onmessage = (e) => {
    const m = e.data || {};
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    p.resolve(m.ok ? { ok: true, html: String(m.html) } : { ok: false, error: String(m.error || "Template error") });
  };
  worker.onerror = (e) => {
    e.preventDefault();
    resetWorker("The template engine failed to start. Refresh the page.");
  };
  return worker;
}

function resetWorker(reason) {
  if (worker) worker.terminate();
  worker = null;
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, error: reason });
  }
  pending.clear();
}

// Renders a Nunjucks layout off the main thread. Never throws.
// text: true renders plain text (no HTML escaping), for email/WhatsApp messages.
export function renderTemplate(layout, context, options, { text = false } = {}) {
  return new Promise((resolve) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      // A runaway template (e.g. an endless loop) is killed instead of freezing the app.
      if (pending.has(id)) resetWorker(`Template took longer than ${RENDER_TIMEOUT_MS / 1000} seconds to render — check for loops.`);
    }, RENDER_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    try {
      getWorker().postMessage({ type: "render", id, layout: String(layout || ""), context, options, text });
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      resolve({ ok: false, error: `Could not render: ${e.message}` });
    }
  });
}

// ------------------------------------------------------------------ sanitizing (defense in depth)

const STRIP = "script,iframe,frame,frameset,object,embed,applet,base,meta,form,portal,noscript";
const URL_ATTRS = new Set(["href", "src", "xlink:href", "action", "formaction", "srcset", "data", "background", "poster"]);

export function sanitizeHtml(html) {
  const doc = new DOMParser().parseFromString(`<!DOCTYPE html><body>${html}`, "text/html");
  doc.querySelectorAll(STRIP).forEach((n) => n.remove());
  doc.querySelectorAll("link").forEach((n) => {
    if (!/\bstylesheet\b/i.test(n.getAttribute("rel") || "")) n.remove();
  });
  for (const el of doc.body.querySelectorAll("*")) {
    for (const a of [...el.attributes]) {
      const n = a.name.toLowerCase();
      if (n.startsWith("on") || (URL_ATTRS.has(n) && /^\s*(javascript|vbscript|data:text\/html)/i.test(a.value))) el.removeAttribute(a.name);
    }
  }
  return doc.body.innerHTML;
}

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function messageHtml(text) {
  return `<div class="empty-state">${escapeHtml(text)}</div>`;
}

// ------------------------------------------------------------------ fonts

// Waits until the fonts the document's text uses have loaded. Layout is forced
// first: a browser only starts loading a font once laid-out text needs it, and
// `fonts.ready` resolves at once if nothing is loading yet (that is how a
// signature could be captured in a fallback font).
async function settleFonts(doc) {
  if (!doc || !doc.fonts) return;
  doc.documentElement.getBoundingClientRect();
  const loading = [];
  doc.fonts.forEach((f) => {
    if (f.status === "loading") loading.push(f.loaded.catch(() => null));
  });
  await Promise.race([Promise.all([...loading, doc.fonts.ready]), wait(FONT_TIMEOUT_MS)]);
}

// html2canvas paints text on a canvas that belongs to the app page itself, and
// a canvas can only use fonts loaded in its own document. The app never shows
// e.g. the signature font, so every invoice font is loaded here before a PDF
// is made (from this site; on Windows/macOS/iOS "Arial" is the device's own).
async function loadPageFonts() {
  if (!document.fonts) return;
  const faces = [];
  document.fonts.forEach((f) => faces.push(f.load().catch(() => null)));
  await Promise.race([Promise.all(faces), wait(FONT_TIMEOUT_MS)]);
}

// ------------------------------------------------------------------ frames

function makeFrame(parent, extraClass) {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin allow-modals");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.setAttribute("title", "Invoice");
  iframe.className = `invoice-frame ${extraClass || ""}`.trim();
  iframe.style.width = `${PAGE_WIDTH}px`;
  const ready = new Promise((resolve) => iframe.addEventListener("load", resolve, { once: true }));
  iframe.srcdoc = FRAME_DOC;
  parent.appendChild(iframe);
  return { iframe, ready };
}

async function fill(iframe, ready, html) {
  await ready;
  const doc = iframe.contentDocument;
  doc.getElementById("page").innerHTML = sanitizeHtml(html);
  await settleFonts(doc);
  const imgs = [...doc.images].filter((i) => !i.complete);
  await Promise.race([Promise.all(imgs.map((i) => new Promise((r) => { i.onload = i.onerror = r; }))), new Promise((r) => setTimeout(r, 3000))]);
  return doc;
}

// Live preview: scaled to fit its container, same layout as the PDF.
export function createPreview(container) {
  container.classList.add("invoice-frame-wrap");
  let { iframe, ready } = makeFrame(container);
  let token = 0;

  function fit() {
    const doc = iframe.contentDocument;
    if (!doc || !doc.documentElement) return;
    const h = Math.max(doc.documentElement.scrollHeight, 200);
    iframe.style.height = `${h}px`;
    const avail = container.clientWidth || PAGE_WIDTH;
    const scale = Math.min(1, avail / PAGE_WIDTH);
    iframe.style.transform = scale < 1 ? `scale(${scale})` : "";
    container.style.height = `${Math.ceil(h * scale)}px`;
  }
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => fit()) : null;
  if (ro) ro.observe(container);

  return {
    async show(html) {
      const my = ++token;
      try {
        await fill(iframe, ready, html);
      } catch {
        // The frame was navigated away or broken — rebuild it.
        iframe.remove();
        ({ iframe, ready } = makeFrame(container));
        await fill(iframe, ready, html);
      }
      if (my === token) fit();
    },
    message(text) {
      return this.show(messageHtml(text));
    },
    refit: fit,
  };
}

// Off-screen frame at the fixed page width, used for print and PDF so the
// output never depends on the screen size or on whether the preview is visible.
async function withExportFrame(html, fn) {
  const holder = document.createElement("div");
  holder.className = "export-holder";
  document.body.appendChild(holder);
  const { iframe, ready } = makeFrame(holder, "export-frame");
  try {
    const doc = await fill(iframe, ready, html);
    iframe.style.height = `${doc.documentElement.scrollHeight}px`;
    return await fn(iframe, doc);
  } finally {
    holder.remove();
  }
}

export function printInvoice(html) {
  return withExportFrame(html, (iframe) => {
    const win = iframe.contentWindow;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      win.addEventListener("afterprint", finish, { once: true });
      win.focus();
      win.print(); // blocks in most browsers until the dialog closes
      setTimeout(finish, 1000);
    });
  });
}

export function safeFileName(name) {
  return String(name || "invoice").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "invoice";
}

// ------------------------------------------------------------------ true line widths
//
// Browsers round border widths to whole screen pixels (CSS Values 4): at 100%
// display scaling a 1.5px line is drawn and reported as 1px, at 150% as 1.33px,
// at 125% a 1px line as 0.8px. html2canvas draws borders from those reported
// widths, so the same invoice got thinner or thicker lines depending on the
// screen it was made on. The widths below come from the design itself (inline
// styles and style sheets), so PDFs have the same lines on every device.

const BORDER_SIDES = ["Top", "Right", "Bottom", "Left"];
const LENGTH_UNITS = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
const BORDER_KEYWORDS = { thin: 1, medium: 3, thick: 5 };

// "1.5px" → 1.5, "1pt" → 1.333, "thin" → 1, "0.1em" → 0.1 × fontSize.
// null for anything else (var(), calc(), inherit…): the browser's value is kept.
export function cssLengthToPx(value, fontSize = 16, rootFontSize = 16) {
  const v = String(value ?? "").trim().toLowerCase();
  if (v in BORDER_KEYWORDS) return BORDER_KEYWORDS[v];
  const m = /^(\d*\.?\d+)(px|pt|pc|in|cm|mm|q|em|rem)?$/.exec(v);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!m[2]) return n === 0 ? 0 : null;
  if (m[2] === "em") return n * fontSize;
  if (m[2] === "rem") return n * rootFontSize;
  return n * LENGTH_UNITS[m[2]];
}

// "td, .a > b" → ["td", ".a > b"] (commas inside :is(…) etc. are kept).
export function splitSelectorList(text) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of String(text || "")) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Selector specificity as one comparable number (ids, classes/attributes/
// pseudo-classes, types). Approximate for :not()/:is() but right for the
// selectors invoice designs use.
export function selectorSpecificity(selector) {
  const s = String(selector)
    .replace(/"[^"]*"|'[^']*'/g, "")
    .replace(/:where\([^()]*\)/g, "")
    .replace(/:(?:not|is|has)\(([^()]*)\)/g, " $1 ");
  const ids = (s.match(/#[\w-]+/g) || []).length;
  const classes = (s.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!:)[\w-]+/g) || []).length;
  const types = (s.match(/(?:^|[\s>+~])[a-z][\w-]*|::[\w-]+/gi) || []).length;
  return ids * 1e6 + classes * 1e3 + types;
}

// Rules (in cascade order) that set a border width, from the document's style
// sheets; @media blocks that don't apply right now (e.g. print) are skipped.
function borderRules(doc, win) {
  const rules = [];
  const visit = (list) => {
    for (const r of list) {
      if (r.selectorText !== undefined && r.style) {
        const sides = BORDER_SIDES.map((s) => {
          const prop = `border-${s.toLowerCase()}-width`;
          return { value: r.style.getPropertyValue(prop), important: r.style.getPropertyPriority(prop) === "important" };
        });
        if (sides.some((x) => x.value)) rules.push({ selectors: splitSelectorList(r.selectorText).map((sel) => ({ sel, spec: selectorSpecificity(sel) })), sides, order: rules.length });
      } else if (r.cssRules) {
        if (r.media && r.media.mediaText && !win.matchMedia(r.media.mediaText).matches) continue;
        visit(r.cssRules);
      }
    }
  };
  for (const sheet of doc.styleSheets) {
    if (sheet.media && sheet.media.mediaText && !win.matchMedia(sheet.media.mediaText).matches) continue;
    let list;
    try {
      list = sheet.cssRules;
    } catch {
      continue; // not readable (other origin)
    }
    visit(list);
  }
  return rules;
}

// Map element → { borderTopWidth: "1.5px", … } for every border whose width
// the browser rounded away from what the design says.
function specifiedBorderWidths(doc) {
  const win = doc.defaultView;
  const rules = borderRules(doc, win);
  const rootFont = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16;
  const better = (a, b) => (a.important !== b.important ? a.important : a.spec !== b.spec ? a.spec > b.spec : a.order > b.order);
  const map = new Map();
  for (const el of doc.querySelectorAll("body *")) {
    const cs = win.getComputedStyle(el);
    let out = null;
    BORDER_SIDES.forEach((side, i) => {
      const prop = `border${side}Width`;
      const shown = parseFloat(cs[prop]);
      if (!(shown > 0)) return; // no border on this side
      const cssProp = `border-${side.toLowerCase()}-width`;
      let best = null;
      const inline = el.style && el.style.getPropertyValue(cssProp);
      if (inline) best = { value: inline, important: el.style.getPropertyPriority(cssProp) === "important", spec: Infinity, order: Infinity };
      for (const r of rules) {
        const s = r.sides[i];
        if (!s.value) continue;
        let spec = -1;
        for (const x of r.selectors) {
          try {
            if (x.spec > spec && el.matches(x.sel)) spec = x.spec;
          } catch {
            /* selector this browser can't match */
          }
        }
        if (spec < 0) continue;
        const cand = { value: s.value, important: s.important, spec, order: r.order };
        if (!best || better(cand, best)) best = cand;
      }
      if (!best) return;
      const px = cssLengthToPx(best.value, parseFloat(cs.fontSize) || 16, rootFont);
      if (px === null || Math.abs(px - shown) < 0.001) return;
      (out ||= {})[prop] = `${px}px`;
    });
    if (out) map.set(el, out);
  }
  return map;
}

// Runs html2canvas with getComputedStyle reporting the design's border widths
// for the elements in `getMap()` (filled in once html2canvas has cloned the page).
async function withTrueBorders(getMap, fn) {
  const real = window.getComputedStyle;
  window.getComputedStyle = function (el, pseudo) {
    const cs = real.call(window, el, pseudo);
    const map = getMap();
    const fix = !pseudo && map && map.get(el);
    if (!fix) return cs;
    return new Proxy(cs, {
      get(target, prop) {
        if (Object.prototype.hasOwnProperty.call(fix, prop)) return fix[prop];
        const v = Reflect.get(target, prop);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  try {
    return await fn();
  } finally {
    window.getComputedStyle = real;
  }
}

// ------------------------------------------------------------------ PDF file
//
// A one-page A4 PDF holding one picture: catalog, page, a content stream that
// draws the picture, the picture, and document info. Nothing else (no fonts,
// links, scripts, forms or attachments), so there is nothing to execute or
// fetch and every PDF viewer shows exactly the same thing.

const A4 = { width: 595.28, height: 841.89 }; // points
const utf8 = new TextEncoder();

// UTF-16BE hex string (any language, no escaping issues).
function pdfString(s) {
  let hex = "FEFF";
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, "0").toUpperCase();
  return `<${hex}>`;
}

function pdfDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

// image: {width, height, data, filter: "FlateDecode" (RGB rows with PNG
// predictors) | "DCTDecode" (JPEG)}. The picture fills the page width, top
// aligned; one taller than A4 is shrunk to fit (as in the original app).
export function imagePdf(image, { title = "", date = new Date() } = {}) {
  const scale = Math.min(A4.width / image.width, A4.height / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  const n = (v) => String(Math.round(v * 1000) / 1000);
  const draw = utf8.encode(`q ${n(w)} 0 0 ${n(h)} ${n((A4.width - w) / 2)} ${n(A4.height - h)} cm /Im0 Do Q`);
  const parms = image.filter === "FlateDecode" ? ` /DecodeParms << /Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns ${image.width} >>` : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>`,
    [`<< /Length ${draw.length} >>\nstream\n`, draw, "\nendstream"],
    [`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${image.filter}${parms} /Length ${image.data.length} >>\nstream\n`, image.data, "\nendstream"],
    `<< /Title ${pdfString(title || "Invoice")} /Creator (Ledger) /Producer (Ledger) /CreationDate (${pdfDate(date)}) >>`,
  ];
  const parts = [];
  let size = 0;
  const add = (p) => {
    const b = typeof p === "string" ? utf8.encode(p) : p;
    parts.push(b);
    size += b.length;
  };
  add("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n"); // the second line marks the file as binary
  const offsets = objects.map((o, i) => {
    const at = size;
    add(`${i + 1} 0 obj\n`);
    (Array.isArray(o) ? o : [o]).forEach(add);
    add("\nendobj\n");
    return at;
  });
  const xref = size;
  add(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const b of parts) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

// RGB rows, each with the PNG "Up" predictor (flat page areas compress to
// almost nothing), deflated by the browser: lossless and fast.
export async function rgbaToFlate(rgba, width, height) {
  const stride = width * 3;
  const rows = new Uint8Array((stride + 1) * height);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
      cur[x * 3] = rgba[i];
      cur[x * 3 + 1] = rgba[i + 1];
      cur[x * 3 + 2] = rgba[i + 2];
    }
    const o = y * (stride + 1);
    rows[o] = 2;
    for (let k = 0; k < stride; k++) rows[o + 1 + k] = (cur[k] - prev[k]) & 255;
    [prev, cur] = [cur, prev];
  }
  const stream = new Blob([rows]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function canvasImage(canvas) {
  const { width, height } = canvas;
  if (typeof CompressionStream === "function") {
    const rgba = canvas.getContext("2d").getImageData(0, 0, width, height).data;
    return { width, height, filter: "FlateDecode", data: await rgbaToFlate(rgba, width, height) };
  }
  // Browsers without CompressionStream (e.g. iOS before 16.4): high-quality JPEG.
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.95));
  if (!blob) throw new Error("Rendering produced an empty image.");
  return { width, height, filter: "DCTDecode", data: new Uint8Array(await blob.arrayBuffer()) };
}

// ------------------------------------------------------------------ PDF

// 4 canvas pixels per CSS pixel ≈ 290 dpi on A4: sharp when zoomed on a phone
// and when printed. Capped at the largest canvas iPhones and iPads allow.
const PDF_SCALE = 4;
const MAX_CANVAS_PIXELS = 16_000_000;

// The PDF is one picture of the invoice: it needs no fonts or internet to be
// viewed and looks identical in every PDF viewer. It is generated on this
// device; it is downloaded or (when sending) passed through the Worker to the
// mail server, and never stored.
function buildPdf(html, title) {
  if (typeof window.html2canvas !== "function") {
    return Promise.reject(new Error("PDF library failed to load. Use Print → Save as PDF instead."));
  }
  return withExportFrame(html, async (iframe, doc) => {
    const page = doc.getElementById("page");
    await loadPageFonts();
    const { width, height } = page.getBoundingClientRect();
    const scale = Math.min(PDF_SCALE, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, width * height)));
    let borders = null;
    const canvas = await withTrueBorders(
      () => borders,
      () =>
        window.html2canvas(page, {
          scale,
          backgroundColor: "#FDFCF8",
          logging: false,
          useCORS: true,
          // html2canvas lays the page out again in a copy of the document.
          onclone: async (clone) => {
            await settleFonts(clone);
            borders = specifiedBorderWidths(clone);
          },
        }),
    );
    if (!canvas || !canvas.width || !canvas.height) throw new Error("Rendering produced an empty image.");
    return new Blob([imagePdf(await canvasImage(canvas), { title })], { type: "application/pdf" });
  });
}

export async function downloadPdf(html, fileName) {
  const blob = await buildPdf(html, `Invoice ${fileName}`);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${safeFileName(fileName)}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// The PDF as a Blob (for email attachments and the share sheet).
export function makePdf(html, title) {
  return buildPdf(html, title);
}
