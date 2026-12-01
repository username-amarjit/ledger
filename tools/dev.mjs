#!/usr/bin/env node
// Fully local development environment — no Cloudflare or GitHub account needed.
//
//   node tools/dev.mjs [--port 8080] [--api-port 8787] [--data .dev-data] [--seed <dir-containing-data/>] [--require-mfa]
//
// Starts:
//   http://localhost:8080   the app (static files, CSP pointed at the local API)
//   http://localhost:8787   the REAL Worker code (worker/worker.js) running in Node
//                           against an in-process mock of the GitHub API whose
//                           "repository" is stored as plain files in .dev-data/repo
// Dev users (local only): amar / amar-dev-password (admin, as if from the USERS
// secret), priya / priya-dev-password and ravi / ravi-dev-password (users)
// Emails "sent" locally are saved as .eml files in .dev-data/outbox (nothing leaves the computer).
//
// Dev-only helpers on the API port (never part of the real Worker):
//   POST /__dev/fail?status=500&path=/contents/&times=1   inject a GitHub failure
//   POST /__dev/corrupt?path=data/customers.json          commit invalid JSON
//   POST /__dev/commit?path=…  (body = file text)          commit as "Someone else"
//   POST /__dev/expire-sessions                            sign everyone out (session expiry test)
//   GET  /__dev/commits                                    list commits
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import worker from "../worker/worker.js";
import { createMockGitHub, installMockFetch, createMemoryKV, createMemoryRateLimiter, MOCK_GITHUB_BASE } from "./mock-github.mjs";
import { createFakeSmtp } from "./fake-smtp.mjs";
import { configJs, applyCsp } from "./build-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? def : process.argv[i + 1];
};
const PORT = parseInt(arg("--port", "8080"), 10);
const API_PORT = parseInt(arg("--api-port", "8787"), 10);
const DATA = path.resolve(ROOT, arg("--data", ".dev-data"));
const SEED = arg("--seed", null);
const SITE = `http://localhost:${PORT}`;
const API = `http://localhost:${API_PORT}`;

// ---------------------------------------------------------------- mock repo
const repoDir = path.join(DATA, "repo");
fs.mkdirSync(repoDir, { recursive: true });
if (SEED) {
  fs.cpSync(path.resolve(SEED, "data"), path.join(repoDir, "data"), { recursive: true });
  console.log(`Seeded mock repository from ${SEED}`);
}
const gh = createMockGitHub({ dir: repoDir });
installMockFetch(gh);

async function hash(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 30000 }, key, 256));
  return `pbkdf2-sha256$30000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

const env = {
  GITHUB_TOKEN: gh.token,
  GITHUB_OWNER: gh.owner,
  GITHUB_REPO: gh.repo,
  GITHUB_BRANCH: gh.branch,
  GITHUB_API: MOCK_GITHUB_BASE,
  ALLOWED_ORIGINS: `${SITE},http://127.0.0.1:${PORT}`,
  USERS: JSON.stringify({
    amar: { name: "Amar", email: "amar@example.com", hash: await hash("amar-dev-password") },
  }),
  SESSIONS: createMemoryKV(),
  LOGIN_LIMITER: createMemoryRateLimiter(30),
  SESSION_TTL_HOURS: "12",
  // Local only: a fixed, public key. Never use it on Cloudflare.
  DATA_KEY: "bGVkZ2VyLWxvY2FsLWRldi1rZXktbm90LWZvci11c2U=",
  REQUIRE_ADMIN_MFA: process.argv.includes("--require-mfa") ? "true" : "false",
  // Emails are not sent anywhere: they're saved as .eml files in .dev-data/outbox.
  SMTP_CONNECT: createFakeSmtp({ acceptAnyPassword: true, dir: path.join(DATA, "outbox") }).connect,
};
// Users invited "from the app" (stored in KV like on Cloudflare).
for (const [id, name] of [["priya", "Priya"], ["ravi", "Ravi"]]) {
  const now = new Date().toISOString();
  await env.SESSIONS.put(`user:${id}`, JSON.stringify({ id, name, email: `${id}@example.com`, role: "user", status: "active", hash: await hash(`${id}-dev-password`), epoch: 0, createdAt: now, createdBy: "amar", updatedAt: now }));
}
await env.SESSIONS.put("users:index", JSON.stringify(["priya", "ravi"]));

// ---------------------------------------------------------------- API server
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

async function devRoute(req, url, res) {
  const send = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/__dev/fail" && req.method === "POST") {
    gh.failNext({ status: parseInt(url.searchParams.get("status") || "500", 10), pathIncludes: url.searchParams.get("path") || "", times: parseInt(url.searchParams.get("times") || "1", 10), method: url.searchParams.get("method") || undefined });
    return send(200, { ok: true });
  }
  if (url.pathname === "/__dev/corrupt" && req.method === "POST") {
    gh.seed(url.searchParams.get("path") || "data/customers.json", "{ this is not valid JSON", "Corrupt file (dev test)");
    return send(200, { ok: true });
  }
  if (url.pathname === "/__dev/commit" && req.method === "POST") {
    gh.seed(url.searchParams.get("path"), (await readBody(req)).toString("utf8"), url.searchParams.get("message") || "Change by someone else (dev)");
    return send(200, { ok: true });
  }
  if (url.pathname === "/__dev/commits") return send(200, gh.commits.map(({ sha, message, author, path: p, date }) => ({ sha, message, author, path: p, date })));
  if (url.pathname === "/__dev/expire-sessions" && req.method === "POST") {
    for (const k of [...env.SESSIONS.map.keys()]) if (k.startsWith("sess:")) env.SESSIONS.map.delete(k);
    return send(200, { ok: true });
  }
  return send(404, { error: "unknown dev route" });
}

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, API);
      if (url.pathname.startsWith("/__dev/")) return devRoute(req, url, res);
      const body = ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : await readBody(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      headers.set("CF-Connecting-IP", req.socket.remoteAddress || "127.0.0.1");
      const response = await worker.fetch(new Request(url, { method: req.method, headers, body }), env);
      const out = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(out);
    } catch (e) {
      console.error(e);
      res.writeHead(500);
      res.end("dev server error");
    }
  })
  .listen(API_PORT, () => console.log(`Ledger API (real Worker code, mock GitHub) → ${API}`));

// ---------------------------------------------------------------- static site
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".json": "application/json", ".woff2": "font/woff2" };
const ALLOWED = /^\/(index\.html|styles\.css|invoice\.css|fonts\.css|config\.js|js\/[\w.-]+\.js|vendor\/[\w.-]+\.(js|txt)|fonts\/[\w.-]+\.(woff2|txt))$/;

http
  .createServer((req, res) => {
    const url = new URL(req.url, SITE);
    let p = decodeURIComponent(url.pathname);
    if (p === "/") p = "/index.html";
    if (!ALLOWED.test(p)) {
      res.writeHead(404);
      return res.end("Not found");
    }
    let body;
    if (p === "/config.js") body = configJs(API);
    else {
      body = fs.readFileSync(path.join(ROOT, ...p.slice(1).split("/")));
      if (p === "/index.html") body = applyCsp(body.toString("utf8"), API);
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(p)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(body);
  })
  .listen(PORT, () => {
    console.log(`Ledger app → ${SITE}`);
    console.log("Dev users: amar / amar-dev-password (admin), priya / priya-dev-password and ravi / ravi-dev-password (users)");
    console.log(`Mock repository files: ${repoDir}`);
  });
