// Shared test helpers.
import fs from "node:fs";
import vm from "node:vm";

const ROOT = new URL("../", import.meta.url);

// Loads js/render-worker.js exactly as a browser would (importScripts), inside
// an isolated VM context, and returns a synchronous render() helper.
export function loadRenderWorker() {
  const posted = [];
  const ctx = { console, postMessage: (m) => posted.push(m) };
  ctx.self = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) vm.runInContext(fs.readFileSync(new URL(f.replace(/^\.\.\//, ""), f.startsWith("../") ? ROOT : new URL("js/", ROOT)), "utf8"), ctx);
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(new URL("js/render-worker.js", ROOT), "utf8"), ctx);
  return (layout, context, options = { currency: "₹", locale: "en-IN", dateFormat: "DD/MM/YYYY" }) => {
    ctx.onmessage({ data: { type: "render", id: 1, layout, context, options } });
    return posted.pop();
  };
}

// Rows of rendered table markup, each as { html, cells: [cell text…] }.
export function tableRows(html) {
  return [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((r) => ({
    html: r[1],
    cells: [...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) =>
      c[1].replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim(),
    ),
  }));
}
