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
const FONT_CSS = "https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Dancing+Script:wght@600;700&display=swap";

const FRAME_DOC = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="${FONT_CSS}"><link rel="stylesheet" href="invoice.css"></head>
<body><div class="invoice-page" id="page"></div></body></html>`;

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
  try {
    await Promise.race([doc.fonts.ready, new Promise((r) => setTimeout(r, 2500))]);
  } catch {
    /* fonts API unavailable */
  }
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

// PDF is generated on this device; it is downloaded or (when sending) passed
// through the Worker to the mail server. It is never stored.
function buildPdf(html) {
  if (typeof window.html2canvas !== "function" || !window.jspdf || !window.jspdf.jsPDF) {
    return Promise.reject(new Error("PDF library failed to load. Use Print → Save as PDF instead."));
  }
  return withExportFrame(html, async (iframe, doc) => {
    const page = doc.getElementById("page");
    const canvas = await window.html2canvas(page, { scale: 2, backgroundColor: "#FDFCF8", logging: false, useCORS: true });
    if (!canvas || !canvas.width || !canvas.height) throw new Error("Rendering produced an empty image.");
    const pdf = new window.jspdf.jsPDF({ orientation: "p", unit: "pt", format: "a4", compress: true });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    let imgWidth = pageWidth;
    let imgHeight = canvas.height * (imgWidth / canvas.width);
    if (imgHeight > pageHeight) {
      // Same behaviour as the original app: fit the invoice on one A4 page.
      imgWidth *= pageHeight / imgHeight;
      imgHeight = pageHeight;
    }
    pdf.addImage(canvas.toDataURL("image/png"), "PNG", (pageWidth - imgWidth) / 2, 0, imgWidth, imgHeight, undefined, "FAST");
    return pdf;
  });
}

export async function downloadPdf(html, fileName) {
  (await buildPdf(html)).save(`${safeFileName(fileName)}.pdf`);
}

// The PDF as a Blob (for email attachments and the share sheet).
export async function makePdf(html) {
  return (await buildPdf(html)).output("blob");
}
