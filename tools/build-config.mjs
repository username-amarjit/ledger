#!/usr/bin/env node
// Writes the deployment-specific (non-secret) API URL into a built site:
//   - config.js           → window.LEDGER_CONFIG.apiBase
//   - index.html (CSP)    → connect-src allows exactly that API origin
// Used by .github/workflows/pages.yml and by tools/dev.mjs.
//
//   node tools/build-config.mjs <siteDir> <apiUrl>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function validateApiUrl(apiUrl, { allowLocalhost = false } = {}) {
  let u;
  try {
    u = new URL(apiUrl);
  } catch {
    throw new Error(`LEDGER_API_URL is not a valid URL: "${apiUrl}"`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(allowLocalhost && local && u.protocol === "http:")) {
    throw new Error(`LEDGER_API_URL must start with https:// (got "${apiUrl}")`);
  }
  if (u.pathname !== "/" || u.search || u.hash) throw new Error(`LEDGER_API_URL must be just the origin, e.g. https://ledger-api.example.workers.dev (got "${apiUrl}")`);
  return u.origin;
}

export function configJs(origin) {
  return `// Generated at deploy time. The Ledger API URL is public, not a secret.\nwindow.LEDGER_CONFIG = { apiBase: ${JSON.stringify(origin)} };\n`;
}

export function applyCsp(indexHtml, origin) {
  if (!indexHtml.includes("__API_ORIGIN__")) throw new Error("index.html is missing the __API_ORIGIN__ placeholder in its CSP");
  return indexHtml.replace("__API_ORIGIN__", origin);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [siteDir, apiUrl] = process.argv.slice(2);
  if (!siteDir || !apiUrl) {
    console.error("Usage: node tools/build-config.mjs <siteDir> <apiUrl>");
    process.exit(1);
  }
  try {
    const origin = validateApiUrl(apiUrl);
    fs.writeFileSync(path.join(siteDir, "config.js"), configJs(origin));
    const indexPath = path.join(siteDir, "index.html");
    fs.writeFileSync(indexPath, applyCsp(fs.readFileSync(indexPath, "utf8"), origin));
    console.log(`Configured site in ${siteDir} for API ${origin}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
