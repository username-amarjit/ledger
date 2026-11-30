import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { _internal } from "../worker/worker.js";
import {
  createMockGitHub,
  installMockFetch,
  createMemoryKV,
  createMemoryRateLimiter,
  MOCK_GITHUB_BASE,
} from "../tools/mock-github.mjs";

const ORIGIN = "https://amar.github.io";

async function makeHash(password, iterations = 1000) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
  return `pbkdf2-sha256$${iterations}$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

async function setup(mockOptions = {}) {
  const gh = createMockGitHub(mockOptions);
  const restore = installMockFetch(gh);
  const users = {
    amar: { name: "Amar", email: "amar@example.com", hash: await makeHash("correct horse battery") },
    priya: { name: "Priya", email: "", hash: await makeHash("another long passphrase") },
  };
  const env = {
    GITHUB_TOKEN: gh.token,
    GITHUB_OWNER: gh.owner,
    GITHUB_REPO: gh.repo,
    GITHUB_BRANCH: "main",
    GITHUB_API: MOCK_GITHUB_BASE,
    ALLOWED_ORIGINS: `${ORIGIN}, http://localhost:8080`,
    USERS: JSON.stringify(users),
    SESSIONS: createMemoryKV(),
    LOGIN_LIMITER: createMemoryRateLimiter(5),
  };
  const call = async (method, path, { body, token, headers = {}, origin = ORIGIN } = {}) => {
    const h = { ...headers };
    if (origin) h.Origin = origin;
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined && typeof body !== "string") {
      h["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    const res = await worker.fetch(new Request(`https://ledger-api.example.workers.dev${path}`, { method, headers: h, body }), env);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* raw */
    }
    return { status: res.status, headers: res.headers, text, json };
  };
  const login = async (username = "amar", password = "correct horse battery", remember = false) => {
    const r = await call("POST", "/api/login", { body: { username, password, remember } });
    assert.equal(r.status, 200, r.text);
    return r.json.token;
  };
  const put = (token, path, doc, { baseSha = "", message = "Create invoice 1" } = {}) =>
    call("PUT", `/api/file?path=${encodeURIComponent(path)}&baseSha=${baseSha}`, {
      token,
      body: typeof doc === "string" ? doc : JSON.stringify(doc),
      headers: { "X-Ledger-Message": encodeURIComponent(message) },
    });
  return { gh, env, call, login, put, users, restore };
}

test("health endpoint needs no auth", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const r = await s.call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
});

test("correct login issues a session token; session endpoint returns the user", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const r = await s.call("GET", "/api/session", { token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.user, { id: "amar", name: "Amar" });
  // Only the SHA-256 of the token is stored in KV.
  const keys = [...s.env.SESSIONS.map.keys()];
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes(token));
  // Username is case-insensitive.
  const r2 = await s.call("POST", "/api/login", { body: { username: "AMAR", password: "correct horse battery" } });
  assert.equal(r2.status, 200);
});

test("incorrect login and unknown user get the same generic 401", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const wrong = await s.call("POST", "/api/login", { body: { username: "amar", password: "wrong password!!" } });
  const unknown = await s.call("POST", "/api/login", { body: { username: "mallory", password: "whatever password" } });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.json.error, "INVALID_CREDENTIALS");
  assert.equal(wrong.json.message, unknown.json.message);
});

test("login is rate limited per username", async (t) => {
  const s = await setup();
  t.after(s.restore);
  for (let i = 0; i < 5; i++) {
    const r = await s.call("POST", "/api/login", { body: { username: "priya", password: `bad-${i}-password` } });
    assert.equal(r.status, 401);
  }
  const blocked = await s.call("POST", "/api/login", { body: { username: "priya", password: "another long passphrase" } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, "RATE_LIMITED");
});

test("unauthorized API access is refused", async (t) => {
  const s = await setup();
  t.after(s.restore);
  for (const token of [undefined, "not-a-token", "A".repeat(43)]) {
    const r = await s.call("GET", "/api/files", { token });
    assert.equal(r.status, 401, `token=${token}`);
    assert.equal(r.json.error, "AUTH_REQUIRED");
  }
  const blob = await s.call("GET", `/api/blob/${"a".repeat(40)}`);
  assert.equal(blob.status, 401);
  const put = await s.put(undefined, "data/customers.json", { schemaVersion: 1, customers: [] });
  assert.equal(put.status, 401);
});

test("logout revokes the session server-side", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.equal((await s.call("GET", "/api/files", { token })).status, 200);
  assert.equal((await s.call("POST", "/api/logout", { token })).status, 200);
  assert.equal((await s.call("GET", "/api/files", { token })).status, 401);
});

test("expired, password-changed and removed-user sessions are rejected", async (t) => {
  const s = await setup();
  t.after(s.restore);
  // expired
  const t1 = await s.login();
  for (const [k, v] of s.env.SESSIONS.map) {
    const rec = JSON.parse(v.value);
    rec.exp = Date.now() - 1000;
    s.env.SESSIONS.map.set(k, { ...v, value: JSON.stringify(rec) });
  }
  assert.equal((await s.call("GET", "/api/session", { token: t1 })).status, 401);
  // password changed
  const t2 = await s.login();
  s.env.USERS = JSON.stringify({ ...s.users, amar: { ...s.users.amar, hash: await makeHash("a brand new passphrase") } });
  assert.equal((await s.call("GET", "/api/session", { token: t2 })).status, 401);
  // user removed
  const t3 = await s.login("priya", "another long passphrase");
  s.env.USERS = JSON.stringify({ amar: s.users.amar });
  assert.equal((await s.call("GET", "/api/session", { token: t3 })).status, 401);
});

test("CORS: only allow-listed origins", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const ok = await s.call("OPTIONS", "/api/files", { headers: { "Access-Control-Request-Method": "GET" } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(ok.headers.get("Access-Control-Allow-Headers"), /Authorization/);
  const bad = await s.call("OPTIONS", "/api/files", { origin: "https://evil.example" });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
  const badLogin = await s.call("POST", "/api/login", { origin: "https://evil.example", body: { username: "amar", password: "correct horse battery" } });
  assert.equal(badLogin.status, 403);
  assert.equal(badLogin.json.error, "ORIGIN_NOT_ALLOWED");
});

test("empty repository lists no files; create, read back, commit attribution", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  const list0 = await s.call("GET", "/api/files", { token });
  assert.deepEqual(list0.json.files, []);

  const doc = { schemaVersion: 1, customers: [{ id: "cus_1", name: "S.E.W Pvt. Ltd." }] };
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const w = await s.put(token, "data/customers.json", text, { message: "Add customer S.E.W Pvt. Ltd." });
  assert.equal(w.status, 200, w.text);
  assert.match(w.json.sha, /^[0-9a-f]{40}$/);
  assert.match(w.json.commit.url, /\/commit\//);

  const commit = s.gh.commits.at(-1);
  assert.equal(commit.message, "Add customer S.E.W Pvt. Ltd.\n\nSaved by: Amar (via Ledger)");
  assert.deepEqual(commit.author, { name: "Amar", email: "amar@example.com" });

  const list1 = await s.call("GET", "/api/files", { token });
  assert.deepEqual(list1.json.files.map((f) => f.path), ["data/customers.json"]);
  assert.equal(list1.json.files[0].sha, w.json.sha);

  const blob = await s.call("GET", `/api/blob/${w.json.sha}`, { token });
  assert.equal(blob.status, 200);
  assert.equal(blob.text, text);
  // The GitHub token never leaks into responses.
  for (const r of [list1, w, blob]) assert.ok(!r.text.includes(s.gh.token));
});

test("stale or missing baseSha is rejected as STALE (no silent overwrite)", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  const v1 = await s.put(token, "data/templates.json", { schemaVersion: 1, templates: [] }, { message: "Add X template" });
  const v2 = await s.put(token, "data/templates.json", { schemaVersion: 1, templates: [], n: 2 }, { baseSha: v1.json.sha, message: "Update X template" });
  assert.equal(v2.status, 200);
  const stale = await s.put(token, "data/templates.json", { schemaVersion: 1, templates: [], n: 3 }, { baseSha: v1.json.sha, message: "Update X template" });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, "STALE");
  const noBase = await s.put(token, "data/templates.json", { schemaVersion: 1, templates: [] }, { message: "Add X template" });
  assert.equal(noBase.status, 409);
  assert.equal(noBase.json.error, "STALE");
  assert.equal(JSON.parse(s.gh.read("data/templates.json")).n, 2);
});

test("only allow-listed data files can be written, and only valid JSON", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  for (const p of ["README.md", ".github/workflows/x.yml", "data/../x.json", "data/invoices/2026-27.json.bak", "data/other.json", "data/invoices/../../x.json"]) {
    const r = await s.put(token, p, { schemaVersion: 1 });
    assert.equal(r.status, 400, p);
    assert.equal(r.json.error, "INVALID_PATH", p);
  }
  for (const p of ["data/settings.json", "data/invoices/2026-27.json", "data/invoices/2026.json"]) {
    assert.ok(_internal.DATA_PATH_RE.test(p), p);
  }
  const bad = await s.put(token, "data/customers.json", "{not json");
  assert.equal(bad.json.error, "INVALID_DATA");
  const notLedger = await s.put(token, "data/customers.json", "[1,2,3]");
  assert.equal(notLedger.json.error, "INVALID_DATA");
  const noMsg = await s.put(token, "data/customers.json", { schemaVersion: 1, customers: [] }, { message: "   " });
  assert.equal(noMsg.status, 400);
  assert.equal(s.gh.commits.length, 0);
});

test("GitHub failures map to clear error codes", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  s.gh.failNext({ pathIncludes: "/git/trees/", status: 500 });
  let r = await s.call("GET", "/api/files", { token });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, "GITHUB_UNAVAILABLE");

  s.gh.failNext({ pathIncludes: "/git/trees/", status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120) } });
  r = await s.call("GET", "/api/files", { token });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, "GITHUB_RATE_LIMITED");
  assert.ok(r.json.retryAfter > 60);

  s.gh.failNext({ pathIncludes: "/contents/", status: 401, body: { message: "Bad credentials" } });
  r = await s.put(token, "data/customers.json", { schemaVersion: 1, customers: [] }, { message: "Add customer A" });
  assert.equal(r.json.error, "GITHUB_TOKEN_INVALID");

  s.gh.failNext({ pathIncludes: "/contents/", networkError: true });
  r = await s.put(token, "data/customers.json", { schemaVersion: 1, customers: [] }, { message: "Add customer A" });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, "GITHUB_UNAVAILABLE");
  assert.equal(s.gh.commits.length, 0);
});

test("a public data repository is refused for every data request", async (t) => {
  // A distinct owner keeps this test independent of the Worker's per-repo cache.
  const s = await setup({ owner: "public-co", isPrivate: false });
  t.after(s.restore);
  s.gh.seed("data/settings.json", JSON.stringify({ schemaVersion: 1 }));
  const token = await s.login();
  assert.equal((await s.call("GET", "/api/session", { token })).status, 200);

  const sha = s.gh.files.get("data/settings.json");
  for (const r of [
    await s.call("GET", "/api/files", { token }),
    await s.call("GET", `/api/blob/${sha}`, { token }),
    await s.put(token, "data/customers.json", { schemaVersion: 1, customers: [] }, { message: "Add customer A" }),
  ]) {
    assert.equal(r.status, 503, r.text);
    assert.equal(r.json.error, "DATA_REPO_PUBLIC");
    assert.match(r.json.message, /public-co\/ledger-data is public/);
    assert.ok(!r.text.includes("schemaVersion"), "no data in the error");
  }
  assert.equal(s.gh.commits.length, 1, "nothing was written");

  // Works as soon as the repository is private; the refusal isn't cached.
  s.gh.setPrivate(true);
  const ok = await s.call("GET", "/api/files", { token });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.files.map((f) => f.path), ["data/settings.json"]);
});

test("the private-repository check is cached between requests", async (t) => {
  const s = await setup({ owner: "cache-co" });
  t.after(s.restore);
  const token = await s.login();
  for (let i = 0; i < 3; i++) assert.equal((await s.call("GET", "/api/files", { token })).status, 200);
  assert.equal(s.gh.requests.filter((r) => r.path === "/repos/cache-co/ledger-data").length, 1);
});

test("data files outside data/ are reported instead of looking like an empty repository", async (t) => {
  const s = await setup();
  t.after(s.restore);
  s.gh.seed("README.md", "# ledger-data\n");
  const token = await s.login();
  assert.deepEqual((await s.call("GET", "/api/files", { token })).json.files, [], "README only → empty");

  s.gh.seed("settings.json", JSON.stringify({ schemaVersion: 1 }));
  s.gh.seed("invoices/2026-27.json", JSON.stringify({ schemaVersion: 1, invoices: [] }));
  const r = await s.call("GET", "/api/files", { token });
  assert.equal(r.status, 409, r.text);
  assert.equal(r.json.error, "DATA_MISPLACED");
  assert.match(r.json.message, /settings\.json, invoices\/2026-27\.json/);

  // Once the files are in data/, leftovers elsewhere are ignored as before.
  s.gh.seed("data/settings.json", JSON.stringify({ schemaVersion: 1 }));
  const ok = await s.call("GET", "/api/files", { token });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.files.map((f) => f.path), ["data/settings.json"]);
});

test("password hashes: parameters validated, Workers iteration cap respected", async () => {
  assert.equal(_internal.parseHash("pbkdf2-sha256$200000$AAAA$AAAA"), null);
  assert.equal(_internal.parseHash("md5$1$x$y"), null);
  const h = await makeHash("long enough passphrase", 2000);
  assert.ok(await _internal.verifyPassword("long enough passphrase", h));
  assert.ok(!(await _internal.verifyPassword("long enough passphrasE", h)));
  assert.ok(!(await _internal.verifyPassword("anything", null)));
});

test("commit messages are sanitized", () => {
  const m = _internal.sanitizeMessage(encodeURIComponent("Create invoice 7\u0007\n\nCustomer: A\u0000B"));
  assert.equal(m.subject, "Create invoice 7");
  assert.equal(m.body, "Customer: A B");
});
