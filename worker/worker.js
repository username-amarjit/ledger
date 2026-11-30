// Ledger API — Cloudflare Worker.
//
// The ONLY server-side component. It exists because writing to a private
// GitHub repository needs a credential, and no credential may reach the
// browser. Responsibilities: login + sessions, CORS, holding the GitHub token,
// allow-listed reads/writes of the data files, commit attribution, and
// refusing to use the data repository while it is public.
// It contains no business logic: the browser validates and merges records, and
// GitHub's blob-SHA precondition makes those checks atomic with the write.
//
// Bindings / config (see wrangler.toml.example):
//   secrets: GITHUB_TOKEN, USERS
//   vars:    GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH, ALLOWED_ORIGINS,
//            SESSION_TTL_HOURS, REMEMBER_TTL_DAYS, GITHUB_API (tests only)
//   KV:      SESSIONS
//   rate limiters (optional but recommended): LOGIN_LIMITER, API_LIMITER

const DATA_PATH_RE = /^data\/(?:settings|templates|customers)\.json$|^data\/invoices\/\d{4}(?:-\d{2})?\.json$/;
// Ledger files uploaded to the wrong place (e.g. the repository root).
const STRAY_DATA_RE = /(?:^|\/)(?:settings|templates|customers)\.json$|(?:^|\/)invoices\/\d{4}(?:-\d{2})?\.json$/;
const REPO_CHECK_MS = 5 * 60 * 1000;
const SHA_RE = /^[0-9a-f]{40}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const GITHUB_TIMEOUT_MS = 15000;

// ------------------------------------------------------------ small helpers

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Base64 of UTF-8 text, chunked so large files don't overflow the call stack.
function utf8ToBase64(text) {
  const bytes = enc.encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// ------------------------------------------------------------ CORS + responses

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

// Exact-origin allowlist. Requests without an Origin header (curl, tests) are
// allowed through to authentication; browsers on other sites are refused.
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins(env).includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Ledger-Message",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function json(request, env, status, body) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...corsHeaders(request, env) },
  });
}

function errorResponse(request, env, err) {
  if (err instanceof HttpError) {
    return json(request, env, err.status, { error: err.code, message: err.message, ...err.extra });
  }
  console.error("Unhandled error", err && err.stack ? err.stack : err);
  return json(request, env, 500, { error: "SERVER_ERROR", message: "Unexpected server error." });
}

// ------------------------------------------------------------ users + passwords

let usersCache = { raw: null, users: null };

function loadUsers(env) {
  if (usersCache.raw === env.USERS && usersCache.users) return usersCache.users;
  let parsed;
  try {
    parsed = JSON.parse(env.USERS || "");
  } catch {
    throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: USERS secret is missing or invalid JSON.");
  }
  const users = {};
  for (const [name, u] of Object.entries(parsed || {})) {
    if (u && typeof u.hash === "string") users[name.trim().toLowerCase()] = { id: name.trim().toLowerCase(), name: u.name || name, email: u.email || "", hash: u.hash };
  }
  if (!Object.keys(users).length) throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: USERS has no users.");
  usersCache = { raw: env.USERS, users };
  return users;
}

// Hash format: pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>
// (Workers caps PBKDF2 at 100k iterations and the Free plan allows 10 ms CPU,
//  so hashes default to 30k iterations; see worker/hash-password.mjs.)
function parseHash(stored) {
  const parts = String(stored).split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") return null;
  const iterations = parseInt(parts[1], 10);
  if (!(iterations >= 1000 && iterations <= 100000)) return null;
  try {
    return { iterations, salt: b64ToBytes(parts[2]), hash: b64ToBytes(parts[3]) };
  } catch {
    return null;
  }
}

async function pbkdf2(password, salt, iterations, bytes) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, bytes * 8));
}

const DUMMY = { iterations: 30000, salt: new Uint8Array(16), hash: new Uint8Array(32) };

// Unknown users are checked against a dummy hash so response time doesn't
// reveal which usernames exist.
async function verifyPassword(password, stored) {
  const parsed = (stored && parseHash(stored)) || null;
  const h = parsed || DUMMY;
  const derived = await pbkdf2(password, h.salt, h.iterations, h.hash.length);
  return !!parsed && timingSafeEqual(derived, h.hash);
}

async function passwordFingerprint(hash) {
  return b64url((await sha256(`pwf:${hash}`)).subarray(0, 12));
}

// ------------------------------------------------------------ sessions (KV)
//
// SECURITY: the browser holds a random 256-bit token; KV stores only its
// SHA-256, so a KV dump yields no usable tokens. Logout deletes the record
// (real revocation). Sessions die if the user is removed from USERS or their
// password hash changes (fingerprint check).

function sessionTtlSeconds(env, remember) {
  const hours = remember ? (parseFloat(env.REMEMBER_TTL_DAYS) || 30) * 24 : parseFloat(env.SESSION_TTL_HOURS) || 12;
  return Math.max(60, Math.round(hours * 3600));
}

async function sessionKey(token) {
  return `sess:${b64url(await sha256(token))}`;
}

function requireKV(env) {
  if (!env.SESSIONS) throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: SESSIONS KV binding is missing.");
  return env.SESSIONS;
}

function bearer(request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") || "");
  return m && TOKEN_RE.test(m[1]) ? m[1] : null;
}

async function authenticate(request, env) {
  const token = bearer(request);
  if (!token) throw new HttpError(401, "AUTH_REQUIRED", "Sign in required.");
  const kv = requireKV(env);
  const key = await sessionKey(token);
  const sess = await kv.get(key, "json");
  if (!sess || !sess.u || Date.now() > sess.exp) {
    if (sess) await kv.delete(key);
    throw new HttpError(401, "AUTH_REQUIRED", "Your session has expired. Please sign in again.");
  }
  const user = loadUsers(env)[sess.u];
  if (!user || sess.pwf !== (await passwordFingerprint(user.hash))) {
    await kv.delete(key);
    throw new HttpError(401, "AUTH_REQUIRED", "Your session is no longer valid. Please sign in again.");
  }
  return { user, key, session: sess };
}

async function rateLimit(limiter, key) {
  if (!limiter) return true; // binding not configured (local dev)
  const { success } = await limiter.limit({ key });
  return success;
}

async function readJsonBody(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "TOO_LARGE", "Request too large.");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "BAD_REQUEST", "Request body must be JSON.");
  }
}

async function handleLogin(request, env) {
  const body = await readJsonBody(request, 4096);
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  const remember = body.remember === true;
  if (!username || !password || username.length > 64 || password.length > 256) {
    throw new HttpError(400, "BAD_REQUEST", "Enter your username and password.");
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const okIp = await rateLimit(env.LOGIN_LIMITER, `ip:${ip}`);
  const okUser = await rateLimit(env.LOGIN_LIMITER, `user:${username}`);
  if (!okIp || !okUser) {
    throw new HttpError(429, "RATE_LIMITED", "Too many sign-in attempts. Wait a minute and try again.", { retryAfter: 60 });
  }
  const users = loadUsers(env);
  const user = users[username];
  const ok = await verifyPassword(password, user ? user.hash : null);
  if (!user || !ok) throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid username or password.");

  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = b64url(tokenBytes);
  const ttl = sessionTtlSeconds(env, remember);
  const now = Date.now();
  const record = { u: user.id, iat: now, exp: now + ttl * 1000, pwf: await passwordFingerprint(user.hash) };
  await requireKV(env).put(await sessionKey(token), JSON.stringify(record), { expirationTtl: ttl });
  return { token, user: { id: user.id, name: user.name }, expiresAt: new Date(record.exp).toISOString() };
}

// ------------------------------------------------------------ GitHub

function repoBase(env) {
  const missing = ["GITHUB_TOKEN", "GITHUB_OWNER", "GITHUB_REPO"].filter((k) => !env[k]);
  if (missing.length) {
    throw new HttpError(500, "CONFIG_ERROR", `Server is not configured: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing.`);
  }
  const api = (env.GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
  return `${api}/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}`;
}

const branchOf = (env) => env.GITHUB_BRANCH || "main";

async function github(env, url, init = {}) {
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ledger-worker",
    ...(init.headers || {}),
  };
  try {
    return await fetch(url, { ...init, headers, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  } catch (e) {
    throw new HttpError(503, "GITHUB_UNAVAILABLE", "GitHub could not be reached. Nothing was changed.");
  }
}

// Normalizes GitHub failures into stable error codes for the browser.
async function githubError(res, context) {
  let message = "";
  try {
    message = (await res.json()).message || "";
  } catch {
    /* ignore */
  }
  const remaining = res.headers.get("x-ratelimit-remaining");
  const retryAfter = parseInt(res.headers.get("retry-after") || "", 10);
  const reset = parseInt(res.headers.get("x-ratelimit-reset") || "", 10);
  if (res.status === 401) return new HttpError(503, "GITHUB_TOKEN_INVALID", "The server's GitHub token is invalid or expired. Ask the admin to rotate it.");
  if ((res.status === 403 || res.status === 429) && (remaining === "0" || retryAfter > 0 || /rate limit/i.test(message))) {
    const wait = retryAfter > 0 ? retryAfter : reset > 0 ? Math.max(1, reset - Math.floor(Date.now() / 1000)) : 60;
    return new HttpError(429, "GITHUB_RATE_LIMITED", "GitHub is rate-limiting requests. Try again shortly.", { retryAfter: wait });
  }
  if (res.status === 403) return new HttpError(503, "GITHUB_FORBIDDEN", "The server's GitHub token doesn't have access to the data repository.");
  if (res.status === 409 && context === "list") return null; // empty repository
  if (res.status === 409 || (res.status === 422 && /sha/i.test(message))) {
    return new HttpError(409, "STALE", "The file changed on GitHub since it was loaded.");
  }
  if (res.status === 404) {
    if (context === "list") return null; // branch not created yet → no files
    if (context === "blob") return new HttpError(404, "NOT_FOUND", "File version not found.");
    return new HttpError(503, "GITHUB_NOT_FOUND", "Data repository or branch not found, or the token can't access it.");
  }
  if (res.status >= 500) return new HttpError(503, "GITHUB_UNAVAILABLE", "GitHub is having problems right now. Nothing was changed.");
  return new HttpError(502, "GITHUB_REJECTED", `GitHub rejected the request${message ? `: ${message}` : "."}`);
}

// PRIVACY: customer and invoice data must never be served from or written to
// a public repository. Checked before every data request; a successful check
// is cached per Worker instance for a few minutes to save GitHub API calls.
const privateRepoChecked = new Map(); // repo API URL -> time of last successful check

async function assertPrivateRepo(env) {
  const base = repoBase(env);
  if (Date.now() - (privateRepoChecked.get(base) || 0) < REPO_CHECK_MS) return;
  const res = await github(env, base);
  if (!res.ok) throw await githubError(res, "repo");
  const info = await res.json();
  if (info.private !== true) {
    privateRepoChecked.delete(base);
    throw new HttpError(
      503,
      "DATA_REPO_PUBLIC",
      `The data repository ${env.GITHUB_OWNER}/${env.GITHUB_REPO} is public, so anyone can read your customers and invoices. Ledger won't use it until it's private: on GitHub open the repository → Settings → General → Danger Zone → Change visibility → Make private. Then try again.`,
    );
  }
  privateRepoChecked.set(base, Date.now());
}

async function listFiles(env) {
  const res = await github(env, `${repoBase(env)}/git/trees/${encodeURIComponent(branchOf(env))}?recursive=1`);
  if (!res.ok) {
    const err = await githubError(res, "list");
    if (err) throw err;
    return { files: [] };
  }
  const tree = await res.json();
  const blobs = (tree.tree || []).filter((e) => e.type === "blob");
  const files = blobs.filter((e) => DATA_PATH_RE.test(e.path)).map((e) => ({ path: e.path, sha: e.sha, size: e.size }));
  if (!files.length) {
    // Without this, data uploaded to the wrong folder would look like an empty
    // repository and the app would offer to set up a fresh one.
    const stray = blobs.filter((e) => STRAY_DATA_RE.test(e.path)).map((e) => e.path);
    if (stray.length) {
      throw new HttpError(
        409,
        "DATA_MISPLACED",
        `Ledger's files must be inside a folder named "data" in ${env.GITHUB_OWNER}/${env.GITHUB_REPO}, but these are somewhere else: ${stray.slice(0, 6).join(", ")}${stray.length > 6 ? ", …" : ""}. Move them into data/ (for example data/settings.json and data/invoices/2026-27.json), then try again.`,
      );
    }
  }
  return { files };
}

// Content is addressed by blob SHA, so it is immutable and the listing and the
// content always describe the same version.
async function getBlob(env, sha) {
  const res = await github(env, `${repoBase(env)}/git/blobs/${sha}`, { headers: { Accept: "application/vnd.github.raw+json" } });
  if (!res.ok) throw await githubError(res, "blob");
  return res.body;
}

function sanitizeMessage(raw) {
  let msg = "";
  try {
    msg = decodeURIComponent(String(raw || ""));
  } catch {
    msg = "";
  }
  msg = msg.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim().slice(0, 2000);
  const [subject, ...rest] = msg.split("\n");
  return { subject: subject.trim().slice(0, 120), body: rest.join("\n").trim() };
}

// CONCURRENCY: the write only succeeds if the file's current blob SHA equals
// baseSha (GitHub returns 409 otherwise) — no write can be based on stale data.
async function putFile(env, user, path, text, baseSha, rawMessage) {
  const { subject, body } = sanitizeMessage(rawMessage);
  if (!subject) throw new HttpError(400, "BAD_REQUEST", "A commit message is required.");
  const message = `${subject}\n\n${body ? `${body}\n\n` : ""}Saved by: ${user.name} (via Ledger)`;
  const payload = {
    message,
    content: utf8ToBase64(text),
    branch: branchOf(env),
    author: { name: user.name, email: user.email || `${user.id}@ledger.invalid` },
  };
  if (baseSha) payload.sha = baseSha;
  const res = await github(env, `${repoBase(env)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await githubError(res, "put");
  const out = await res.json();
  return { path, sha: out.content && out.content.sha, commit: { sha: out.commit && out.commit.sha, url: out.commit && out.commit.html_url } };
}

// ------------------------------------------------------------ router

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (method === "GET" && path === "/api/health") return json(request, env, 200, { ok: true, service: "ledger-api" });
  if (method === "POST" && path === "/api/login") return json(request, env, 200, await handleLogin(request, env));

  if (method === "POST" && path === "/api/logout") {
    const token = bearer(request);
    if (token) await requireKV(env).delete(await sessionKey(token));
    return json(request, env, 200, { ok: true });
  }

  const { user, session } = await authenticate(request, env);
  if (!(await rateLimit(env.API_LIMITER, `user:${user.id}`))) {
    throw new HttpError(429, "RATE_LIMITED", "Too many requests. Slow down for a moment.", { retryAfter: 60 });
  }

  if (method === "GET" && path === "/api/session") {
    return json(request, env, 200, { user: { id: user.id, name: user.name }, expiresAt: new Date(session.exp).toISOString() });
  }

  // Every endpoint below reads or writes business data.
  await assertPrivateRepo(env);

  if (method === "GET" && path === "/api/files") return json(request, env, 200, await listFiles(env));

  const blob = /^\/api\/blob\/([0-9a-f]{40})$/.exec(path);
  if (method === "GET" && blob) {
    const body = await getBlob(env, blob[1]);
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/octet-stream", ...SECURITY_HEADERS, ...corsHeaders(request, env) },
    });
  }

  if (method === "PUT" && path === "/api/file") {
    const filePath = url.searchParams.get("path") || "";
    const baseSha = url.searchParams.get("baseSha") || "";
    if (!DATA_PATH_RE.test(filePath)) throw new HttpError(400, "INVALID_PATH", "That file can't be written.");
    if (baseSha && !SHA_RE.test(baseSha)) throw new HttpError(400, "BAD_REQUEST", "Invalid baseSha.");
    const text = await request.text();
    if (text.length > MAX_FILE_BYTES) throw new HttpError(413, "TOO_LARGE", "File too large.");
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new HttpError(400, "INVALID_DATA", "Refusing to save: content is not valid JSON.");
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || typeof doc.schemaVersion !== "number") {
      throw new HttpError(400, "INVALID_DATA", "Refusing to save: not a Ledger data file.");
    }
    const result = await putFile(env, user, filePath, text, baseSha || null, request.headers.get("X-Ledger-Message"));
    return json(request, env, 200, result);
  }

  throw new HttpError(404, "NOT_FOUND", "Unknown endpoint.");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      const cors = corsHeaders(request, env);
      return new Response(null, { status: cors["Access-Control-Allow-Origin"] ? 204 : 403, headers: { ...cors, ...SECURITY_HEADERS } });
    }
    // Browsers from non-allowlisted sites are refused outright (defense in
    // depth; the bearer token is the real protection).
    const origin = request.headers.get("Origin");
    if (origin && !allowedOrigins(env).includes(origin)) {
      return new Response(JSON.stringify({ error: "ORIGIN_NOT_ALLOWED", message: "Origin not allowed." }), {
        status: 403,
        headers: { "Content-Type": "application/json", ...SECURITY_HEADERS },
      });
    }
    try {
      return await route(request, env);
    } catch (err) {
      return errorResponse(request, env, err);
    }
  },
};

// Exposed for unit tests and the password tool.
export const _internal = { parseHash, verifyPassword, pbkdf2, b64url, utf8ToBase64, sanitizeMessage, DATA_PATH_RE };
