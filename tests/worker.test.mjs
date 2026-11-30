import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { _internal } from "../worker/worker.js";
import { createMockGitHub, installMockFetch, createMemoryKV, createMemoryRateLimiter, MOCK_GITHUB_BASE } from "../tools/mock-github.mjs";

const ORIGIN = "https://amar.github.io";
const ADMIN_PW = "correct horse battery";

async function makeHash(password, iterations = 1000) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
  return `pbkdf2-sha256$${iterations}$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

async function setup({ mock = {}, loginLimit = 100, requireAdminMfa = false } = {}) {
  const gh = createMockGitHub(mock);
  const restore = installMockFetch(gh);
  const users = { amar: { name: "Amar", email: "amar@example.com", hash: await makeHash(ADMIN_PW) } };
  const env = {
    GITHUB_TOKEN: gh.token,
    GITHUB_OWNER: gh.owner,
    GITHUB_REPO: gh.repo,
    GITHUB_BRANCH: "main",
    GITHUB_API: MOCK_GITHUB_BASE,
    ALLOWED_ORIGINS: `${ORIGIN}, http://localhost:8080`,
    USERS: JSON.stringify(users),
    SESSIONS: createMemoryKV(),
    LOGIN_LIMITER: createMemoryRateLimiter(loginLimit),
    REQUIRE_ADMIN_MFA: requireAdminMfa ? "true" : "false",
    DATA_KEY: Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64"),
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
  const login = async (username = "amar", password = ADMIN_PW, remember = false) => {
    const r = await call("POST", "/api/login", { body: { username, password, remember } });
    assert.equal(r.status, 200, r.text);
    return r.json.token;
  };
  const op = (token, o, path) => call("POST", "/api/op", { token, body: { op: o, path } });
  const doc = (token, path) => call("GET", `/api/doc?path=${encodeURIComponent(path)}`, { token });
  // Admin invites a user, who accepts and gets a session token.
  const addUser = async (adminToken, id, { role = "user", password = `${id} long passphrase` } = {}) => {
    const created = await call("POST", "/api/users/create", { token: adminToken, body: { id, name: id[0].toUpperCase() + id.slice(1), email: `${id}@example.com`, role } });
    assert.equal(created.status, 200, created.text);
    const accepted = await call("POST", "/api/invite/accept", { body: { token: created.json.invite.token, password } });
    assert.equal(accepted.status, 200, accepted.text);
    return accepted.json.token;
  };
  return { gh, env, call, login, op, doc, addUser, users, restore };
}

const tplRec = (id, label = "PREMNATH", extra = {}) => ({ id, label, business: { name: label }, currency: "₹", numbering: { prefix: "" }, customFields: [], layout: "<p>{{ invoice.number }}</p>", ...extra });
const invRec = (id, templateId, number, extra = {}) => ({
  id,
  number,
  templateId,
  customerId: null,
  date: "2026-11-30",
  client: { name: "S.E.W Pvt. Ltd." },
  items: [{ code: "", name: "Areca palm", qty: 1, rate: 100, tax: 0 }],
  customValues: {},
  notes: "",
  ...extra,
});
const FY = "data/invoices/2026-27.json";

// ================================================================ sign-in + sessions

test("health endpoint needs no auth and reports the API version", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const r = await s.call("GET", "/api/health");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, service: "ledger-api", api: 2 });
});

test("correct login issues a session; session endpoint returns user and role", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const r = await s.call("GET", "/api/session", { token });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.user, { id: "amar", name: "Amar", email: "amar@example.com", role: "admin" });
  assert.equal(r.json.legacyOwner, "amar");
  assert.equal(r.json.bootstrap, true);
  // Only the SHA-256 of the token is stored in KV.
  const sessions = [...s.env.SESSIONS.map.keys()].filter((k) => k.startsWith("sess:"));
  assert.equal(sessions.length, 1);
  assert.ok(![...s.env.SESSIONS.map.keys()].some((k) => k.includes(token)));
  assert.ok(![...s.env.SESSIONS.map.values()].some((v) => v.value.includes(token)));
  // Username is case-insensitive.
  assert.equal((await s.call("POST", "/api/login", { body: { username: "AMAR", password: ADMIN_PW } })).status, 200);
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

test("login is rate limited", async (t) => {
  const s = await setup({ loginLimit: 5 });
  t.after(s.restore);
  for (let i = 0; i < 5; i++) assert.equal((await s.call("POST", "/api/login", { body: { username: "amar", password: `bad-${i}-password` } })).status, 401);
  const blocked = await s.call("POST", "/api/login", { body: { username: "amar", password: ADMIN_PW } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, "RATE_LIMITED");
});

test("unauthorized API access is refused everywhere", async (t) => {
  const s = await setup();
  t.after(s.restore);
  for (const token of [undefined, "not-a-token", "A".repeat(43)]) {
    for (const [method, path] of [["GET", "/api/files"], ["GET", `/api/doc?path=${encodeURIComponent(FY)}`], ["POST", "/api/op"], ["GET", "/api/users"], ["POST", "/api/users/create"], ["POST", "/api/next-number"]]) {
      const r = await s.call(method, path, { token, body: method === "POST" ? {} : undefined });
      assert.equal(r.status, 401, `${method} ${path} token=${token}`);
      assert.equal(r.json.error, "AUTH_REQUIRED");
    }
  }
  // The old whole-file endpoints are gone.
  const token = await s.login();
  assert.equal((await s.call("PUT", "/api/file?path=data/customers.json", { token, body: {} })).status, 404);
  assert.equal((await s.call("GET", `/api/blob/${"a".repeat(40)}`, { token })).status, 404);
});

test("logout revokes the session server-side", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.equal((await s.call("GET", "/api/files", { token })).status, 200);
  assert.equal((await s.call("POST", "/api/logout", { token })).status, 200);
  assert.equal((await s.call("GET", "/api/files", { token })).status, 401);
});

test("expired, password-changed, removed and signed-out-everywhere sessions are rejected", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const t1 = await s.login();
  for (const [k, v] of s.env.SESSIONS.map) {
    if (!k.startsWith("sess:")) continue;
    const rec = JSON.parse(v.value);
    rec.exp = Date.now() - 1000;
    s.env.SESSIONS.map.set(k, { ...v, value: JSON.stringify(rec) });
  }
  assert.equal((await s.call("GET", "/api/session", { token: t1 })).status, 401, "expired");
  const t2 = await s.login();
  s.env.USERS = JSON.stringify({ amar: { ...s.users.amar, hash: await makeHash("a brand new passphrase") } });
  assert.equal((await s.call("GET", "/api/session", { token: t2 })).status, 401, "secret password changed");
  s.env.USERS = JSON.stringify(s.users);
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  const other = await s.login("priya", "priya long passphrase");
  assert.equal((await s.call("POST", "/api/me/signout-all", { token: priya })).status, 200);
  assert.equal((await s.call("GET", "/api/session", { token: other })).status, 401, "signed out everywhere");
  const fresh = await s.login("priya", "priya long passphrase");
  assert.equal((await s.call("POST", "/api/users/delete", { token: admin, body: { id: "priya" } })).status, 200);
  assert.equal((await s.call("GET", "/api/session", { token: fresh })).status, 401, "user removed");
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
  const badLogin = await s.call("POST", "/api/login", { origin: "https://evil.example", body: { username: "amar", password: ADMIN_PW } });
  assert.equal(badLogin.status, 403);
  assert.equal(badLogin.json.error, "ORIGIN_NOT_ALLOWED");
});

// ================================================================ users + invites

test("admin invites a user: single-use link, password rules, then normal sign-in", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const admin = await s.login();
  const created = await s.call("POST", "/api/users/create", { token: admin, body: { id: "Priya", name: "Priya", email: "priya@example.com", role: "user" } });
  assert.equal(created.status, 200, created.text);
  assert.deepEqual({ ...created.json.user, createdAt: null }, { id: "priya", name: "Priya", email: "priya@example.com", role: "user", status: "invited", bootstrap: false, hasPassword: false, mfa: { passkeys: 0, totp: false }, createdAt: null, createdBy: "amar", lastLoginAt: null });
  const link = created.json.invite.token;
  assert.ok(![...s.env.SESSIONS.map.keys()].some((k) => k.includes(link)), "only the hash of the link is stored");
  // Invited users can't sign in before setting a password.
  assert.equal((await s.call("POST", "/api/login", { body: { username: "priya", password: "anything at all" } })).status, 401);
  const inspect = await s.call("POST", "/api/invite/inspect", { body: { token: link } });
  assert.deepEqual(inspect.json, { user: { id: "priya", name: "Priya", email: "priya@example.com", role: "user" }, resetting: false });
  const weak = await s.call("POST", "/api/invite/accept", { body: { token: link, password: "short" } });
  assert.equal(weak.json.error, "WEAK_PASSWORD");
  const accepted = await s.call("POST", "/api/invite/accept", { body: { token: link, password: "priya long passphrase" } });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.user.role, "user");
  const again = await s.call("POST", "/api/invite/accept", { body: { token: link, password: "another long passphrase" } });
  assert.equal(again.status, 410, "single use");
  assert.equal((await s.call("POST", "/api/login", { body: { username: "priya", password: "priya long passphrase" } })).status, 200);
  assert.equal((await s.call("POST", "/api/users/create", { token: admin, body: { id: "priya" } })).json.error, "USER_EXISTS");
  assert.equal((await s.call("POST", "/api/users/create", { token: admin, body: { id: "amar" } })).json.error, "USER_EXISTS");
  assert.equal((await s.call("POST", "/api/users/create", { token: admin, body: { id: "bad name!" } })).json.error, "VALIDATION");
});

test("only admins manage users; admins can't lock themselves out", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  for (const [path, body] of [["/api/users/create", { id: "x" }], ["/api/users/update", { id: "priya", role: "admin" }], ["/api/users/reset", { id: "priya" }], ["/api/users/delete", { id: "priya" }]]) {
    const r = await s.call("POST", path, { token: priya, body });
    assert.equal(r.status, 403, path);
  }
  assert.equal((await s.call("GET", "/api/users", { token: priya })).status, 403);
  assert.equal((await s.call("POST", "/api/users/update", { token: admin, body: { id: "amar", role: "user" } })).json.error, "MANAGED_BY_SECRET");
  assert.equal((await s.call("POST", "/api/users/delete", { token: admin, body: { id: "amar" } })).json.error, "MANAGED_BY_SECRET");
  const kiran = await s.addUser(admin, "kiran", { role: "admin" });
  assert.equal((await s.call("POST", "/api/users/update", { token: kiran, body: { id: "kiran", role: "user" } })).json.error, "NOT_YOURSELF");
  assert.equal((await s.call("POST", "/api/users/update", { token: kiran, body: { id: "kiran", status: "disabled" } })).json.error, "NOT_YOURSELF");
  assert.equal((await s.call("POST", "/api/users/delete", { token: kiran, body: { id: "kiran" } })).json.error, "NOT_YOURSELF");
  assert.equal((await s.call("POST", "/api/users/update", { token: kiran, body: { id: "kiran", name: "Kiran K" } })).json.user.name, "Kiran K", "own name is fine");
  const list = await s.call("GET", "/api/users", { token: admin });
  assert.deepEqual(list.json.users.map((u) => [u.id, u.role, u.status, u.bootstrap]), [["amar", "admin", "active", true], ["kiran", "admin", "active", false], ["priya", "user", "active", false]]);
  assert.ok(!list.text.includes("pbkdf2"), "no password hashes in the list");
});

test("disable ends sessions; enable restores; reset link changes the password; role change takes effect", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  await s.call("POST", "/api/users/update", { token: admin, body: { id: "priya", status: "disabled" } });
  assert.equal((await s.call("GET", "/api/session", { token: priya })).status, 401);
  const disabled = await s.call("POST", "/api/login", { body: { username: "priya", password: "priya long passphrase" } });
  assert.equal(disabled.json.error, "ACCOUNT_DISABLED");
  await s.call("POST", "/api/users/update", { token: admin, body: { id: "priya", status: "active" } });
  const p2 = await s.login("priya", "priya long passphrase");
  const reset = await s.call("POST", "/api/users/reset", { token: admin, body: { id: "priya" } });
  assert.equal((await s.call("POST", "/api/invite/inspect", { body: { token: reset.json.invite.token } })).json.resetting, true);
  await s.call("POST", "/api/invite/accept", { body: { token: reset.json.invite.token, password: "priya newer passphrase" } });
  assert.equal((await s.call("GET", "/api/session", { token: p2 })).status, 401, "old sessions end after a reset");
  const p3 = await s.login("priya", "priya newer passphrase");
  assert.equal((await s.call("POST", "/api/users/update", { token: admin, body: { id: "priya", role: "admin" } })).status, 200);
  assert.equal((await s.call("GET", "/api/session", { token: p3 })).json.user.role, "admin");
});

test("changing your own password needs the current one and replaces your sessions", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  const elsewhere = await s.login("priya", "priya long passphrase");
  assert.equal((await s.call("POST", "/api/me/password", { token: priya, body: { current: "wrong", password: "a whole new passphrase" } })).json.error, "WRONG_PASSWORD");
  const changed = await s.call("POST", "/api/me/password", { token: priya, body: { current: "priya long passphrase", password: "a whole new passphrase" } });
  assert.equal(changed.status, 200);
  assert.equal((await s.call("GET", "/api/session", { token: changed.json.token })).status, 200);
  assert.equal((await s.call("GET", "/api/session", { token: elsewhere })).status, 401);
  assert.equal((await s.call("POST", "/api/me/password", { token: admin, body: { current: ADMIN_PW, password: "x".repeat(20) } })).json.error, "MANAGED_BY_SECRET");
});

// ================================================================ data: reads, writes, commits

test("empty repository lists no files; create, read back, commit attribution", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.deepEqual((await s.call("GET", "/api/files", { token })).json.files, []);
  const w = await s.op(token, { type: "customer.save", record: { id: "cus_1", name: "S.E.W Pvt. Ltd." }, baseVersion: null });
  assert.equal(w.status, 200, w.text);
  assert.match(w.json.sha, /^[0-9a-f]{40}$/);
  assert.equal(w.json.prevSha, null);
  assert.match(w.json.commit.url, /\/commit\//);
  assert.deepEqual({ ...w.json.record, createdAt: 0, updatedAt: 0 }, { id: "cus_1", name: "S.E.W Pvt. Ltd.", ownerId: "amar", sharedWith: [], version: 1, createdAt: 0, createdBy: "amar", updatedAt: 0, updatedBy: "amar" });
  const commit = s.gh.commits.at(-1);
  assert.equal(commit.message, "Add customer S.E.W Pvt. Ltd.\n\nSaved by: Amar (via Ledger)");
  assert.deepEqual(commit.author, { name: "Amar", email: "amar@example.com" });
  const files = await s.call("GET", "/api/files", { token });
  assert.deepEqual(files.json.files, [{ path: "data/customers.json", sha: w.json.sha }]);
  const read = await s.doc(token, "data/customers.json");
  assert.equal(read.json.sha, w.json.sha);
  assert.deepEqual(read.json.doc, w.json.doc);
  for (const r of [files, w, read]) assert.ok(!r.text.includes(s.gh.token), "the GitHub token never leaks");
});

test("stale record versions are refused as CONFLICT (no silent overwrite); other records merge", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  await s.op(token, { type: "template.save", record: tplRec("tpl_a", "A"), baseVersion: null });
  await s.op(token, { type: "template.save", record: tplRec("tpl_b", "B"), baseVersion: null });
  const v2 = await s.op(token, { type: "template.save", record: tplRec("tpl_a", "A2"), baseVersion: 1 });
  assert.equal(v2.json.record.version, 2);
  const stale = await s.op(token, { type: "template.save", record: tplRec("tpl_a", "A3"), baseVersion: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, "CONFLICT");
  assert.equal(stale.json.kind, "changed");
  assert.equal(stale.json.current.label, "A2");
  const exists = await s.op(token, { type: "template.save", record: tplRec("tpl_b", "B again"), baseVersion: null });
  assert.equal(exists.json.kind, "exists");
  // Someone else committed the file directly: the operation is re-applied to it.
  const file = JSON.parse(s.gh.read("data/templates.json"));
  file.templates.find((x) => x.id === "tpl_b").label = "B (edited on GitHub)";
  s.gh.seed("data/templates.json", JSON.stringify(file), "Edit on GitHub");
  const merged = await s.op(token, { type: "template.save", record: tplRec("tpl_a", "A3"), baseVersion: 2 });
  assert.equal(merged.status, 200, merged.text);
  const after = JSON.parse(s.gh.read("data/templates.json")).templates;
  assert.deepEqual(after.map((x) => x.label), ["A3", "B (edited on GitHub)"]);
});

test("invalid operations, paths and data are refused with nothing committed", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  assert.equal((await s.doc(token, "README.md")).json.error, "INVALID_PATH");
  assert.equal((await s.doc(token, "data/../x.json")).json.error, "INVALID_PATH");
  assert.equal((await s.op(token, { type: "file.write" })).json.error, "INVALID_OP");
  assert.equal((await s.op(token, { type: "invoice.delete", id: "x", baseVersion: 1 }, "data/other.json")).json.error, "INVALID_PATH");
  assert.equal((await s.op(token, { type: "customer.save", record: { id: "c1", name: "  " }, baseVersion: null })).json.error, "VALIDATION");
  assert.equal((await s.op(token, { type: "template.save", record: { id: "t1", label: "X" }, baseVersion: null })).json.error, "VALIDATION");
  const bad = await s.call("POST", "/api/op", { token, body: "{not json" });
  assert.equal(bad.json.error, "BAD_REQUEST");
  assert.equal(s.gh.commits.length, 0);
});

test("malformed JSON in the repository is reported with the file name", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = await s.login();
  s.gh.seed("data/customers.json", "{ this is not json");
  const r = await s.doc(token, "data/customers.json");
  assert.equal(r.status, 422);
  assert.equal(r.json.error, "INVALID_DATA");
  assert.equal(r.json.path, "data/customers.json");
  const w = await s.op(token, { type: "customer.save", record: { id: "c1", name: "A" }, baseVersion: null });
  assert.equal(w.json.error, "INVALID_DATA");
  assert.equal(s.gh.commits.length, 1, "nothing written over the broken file");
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
  r = await s.op(token, { type: "customer.save", record: { id: "c1", name: "A" }, baseVersion: null });
  assert.equal(r.json.error, "GITHUB_TOKEN_INVALID");

  s.gh.failNext({ pathIncludes: "/contents/", networkError: true });
  r = await s.op(token, { type: "customer.save", record: { id: "c1", name: "A" }, baseVersion: null });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, "GITHUB_UNAVAILABLE");
  assert.equal(s.gh.commits.length, 0);
});

test("a public data repository is refused for every data request", async (t) => {
  const s = await setup({ mock: { owner: "public-co", isPrivate: false } });
  t.after(s.restore);
  s.gh.seed("data/settings.json", JSON.stringify({ schemaVersion: 1, version: 1, locale: "en-IN", dateFormat: "DD/MM/YYYY", fiscalYearStartMonth: 4 }));
  const token = await s.login();
  assert.equal((await s.call("GET", "/api/session", { token })).status, 200);
  for (const r of [
    await s.call("GET", "/api/files", { token }),
    await s.doc(token, "data/settings.json"),
    await s.op(token, { type: "customer.save", record: { id: "c1", name: "A" }, baseVersion: null }),
    await s.call("POST", "/api/next-number", { token, body: { templateId: "x" } }),
  ]) {
    assert.equal(r.status, 503, r.text);
    assert.equal(r.json.error, "DATA_REPO_PUBLIC");
    assert.match(r.json.message, /public-co\/ledger-data is public/);
  }
  assert.equal(s.gh.commits.length, 1, "nothing was written");
  s.gh.setPrivate(true);
  assert.equal((await s.call("GET", "/api/files", { token })).status, 200, "works once private; refusals aren't cached");
});

test("the private-repository check is cached between requests", async (t) => {
  const s = await setup({ mock: { owner: "cache-co" } });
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
});

// ================================================================ roles, sharing, permissions

// Admin with a template + customer; priya and ravi are normal users.
async function team() {
  const s = await setup();
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  const ravi = await s.addUser(admin, "ravi");
  await s.op(admin, { type: "template.save", record: tplRec("tpl_pn"), baseVersion: null });
  await s.op(admin, { type: "customer.save", record: { id: "cus_sew", name: "S.E.W Pvt. Ltd." }, baseVersion: null });
  const first = await s.op(admin, { type: "invoice.save", record: invRec("inv_a1", "tpl_pn", "338"), baseVersion: null });
  assert.equal(first.status, 200, first.text);
  return { s, admin, priya, ravi };
}
const ids = (r, key) => r.json.doc[key].map((x) => x.id);

test("users see only their own records plus what the admin shared; admin sees everything", async (t) => {
  const { s, admin, priya, ravi } = await team();
  t.after(s.restore);
  assert.deepEqual(ids(await s.doc(priya, "data/templates.json"), "templates"), []);
  assert.deepEqual(ids(await s.doc(priya, "data/customers.json"), "customers"), []);
  const hidden = await s.doc(priya, FY);
  assert.deepEqual(hidden.json.doc.invoices, []);
  assert.deepEqual(hidden.json.doc.snapshots, {}, "no frozen template copies of others' invoices");

  const sh = await s.op(admin, { type: "share", kind: "template", id: "tpl_pn", sharedWith: ["priya"] });
  assert.equal(sh.status, 200, sh.text);
  assert.equal(s.gh.commits.at(-1).message.split("\n")[0], "Share PREMNATH template with Priya");
  assert.equal(sh.json.record.version, 1, "sharing doesn't change the record's version");
  await s.op(admin, { type: "share", kind: "customer", id: "cus_sew", sharedWith: ["priya"] });
  assert.deepEqual(ids(await s.doc(priya, "data/templates.json"), "templates"), ["tpl_pn"]);
  assert.deepEqual(ids(await s.doc(priya, "data/customers.json"), "customers"), ["cus_sew"]);
  assert.deepEqual(ids(await s.doc(ravi, "data/templates.json"), "templates"), [], "not shared with ravi");

  // Priya bills with the shared template and customer; her invoice is hers.
  const p1 = await s.op(priya, { type: "invoice.save", record: invRec("inv_p1", "tpl_pn", "339", { customerId: "cus_sew" }), baseVersion: null });
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p1.json.record.ownerId, "priya");
  assert.equal(p1.json.record.book, "amar", "drawn from the template owner's bill book");
  assert.deepEqual(ids(await s.doc(priya, FY), "invoices"), ["inv_p1"]);
  assert.deepEqual(ids(await s.doc(ravi, FY), "invoices"), []);
  assert.deepEqual(ids(await s.doc(admin, FY), "invoices"), ["inv_a1", "inv_p1"]);
  assert.match(s.gh.commits.at(-1).message, /^Create invoice 339\n[\s\S]*Saved by: Priya \(via Ledger\)$/);

  // Admin shares Priya's invoice with Ravi: he can see it (use only).
  await s.op(admin, { type: "share", kind: "invoice", id: "inv_p1", sharedWith: ["ravi"] }, FY);
  const ravis = await s.doc(ravi, FY);
  assert.deepEqual(ids(ravis, "invoices"), ["inv_p1"]);
  assert.deepEqual(Object.keys(ravis.json.doc.snapshots), [p1.json.record.snapshotId]);
  const edit = await s.op(ravi, { type: "invoice.save", record: { ...p1.json.record, notes: "Ravi was here" }, baseVersion: 1 }, FY);
  assert.equal(edit.status, 403);
  assert.match(edit.json.message, /use only/);
  assert.equal((await s.op(ravi, { type: "invoice.delete", id: "inv_p1", baseVersion: 1 }, FY)).status, 403);

  // Unsharing hides it again.
  await s.op(admin, { type: "share", kind: "invoice", id: "inv_p1", sharedWith: [] }, FY);
  assert.deepEqual(ids(await s.doc(ravi, FY), "invoices"), []);
  assert.match(s.gh.commits.at(-1).message, /^Stop sharing invoice 339 with ravi/);
});

test("shared templates and customers are use-only; unshared ones can't be used", async (t) => {
  const { s, admin, priya } = await team();
  t.after(s.restore);
  // Not shared yet: can't bill with them, and the error doesn't reveal them.
  const noTpl = await s.op(priya, { type: "invoice.save", record: invRec("inv_x", "tpl_pn", "1"), baseVersion: null });
  assert.equal(noTpl.json.error, "TEMPLATE_MISSING");
  await s.op(admin, { type: "share", kind: "template", id: "tpl_pn", sharedWith: ["priya"] });
  const noCust = await s.op(priya, { type: "invoice.save", record: invRec("inv_x", "tpl_pn", "500", { customerId: "cus_sew" }), baseVersion: null });
  assert.equal(noCust.status, 403);
  // Shared template: can't edit or delete it.
  const tplEdit = await s.op(priya, { type: "template.save", record: tplRec("tpl_pn", "Hijacked"), baseVersion: 1 });
  assert.equal(tplEdit.status, 403);
  assert.equal((await s.op(priya, { type: "template.delete", id: "tpl_pn", baseVersion: 1 })).status, 403);
  // Records she can't see at all: refused without revealing anything.
  const blind = await s.op(priya, { type: "customer.save", record: { id: "cus_sew", name: "Overwrite" }, baseVersion: null });
  assert.equal(blind.status, 403);
  assert.ok(!blind.text.includes("S.E.W"));
  // Only the admin shares and changes settings.
  assert.equal((await s.op(priya, { type: "share", kind: "template", id: "tpl_pn", sharedWith: ["priya", "ravi"] })).status, 403);
  assert.equal((await s.op(priya, { type: "settings.save", record: { locale: "en-US" }, baseVersion: 0 })).status, 403);
  assert.equal(JSON.parse(s.gh.read("data/templates.json")).templates[0].label, "PREMNATH");
});

test("users own what they create; server-managed fields can't be forged", async (t) => {
  const { s, admin, priya, ravi } = await team();
  t.after(s.restore);
  // Priya creates her own template and customer, trying to forge owner/sharing.
  const own = await s.op(priya, { type: "template.save", record: tplRec("tpl_priya", "Priya Traders", { ownerId: "amar", sharedWith: ["ravi"], book: "amar" }), baseVersion: null });
  assert.equal(own.status, 200, own.text);
  assert.equal(own.json.record.ownerId, "priya");
  assert.deepEqual(own.json.record.sharedWith, []);
  assert.deepEqual(ids(await s.doc(ravi, "data/templates.json"), "templates"), [], "forged sharing ignored");
  await s.op(priya, { type: "customer.save", record: { id: "cus_priya", name: "Her customer" }, baseVersion: null });
  // She can edit and delete her own things.
  assert.equal((await s.op(priya, { type: "customer.save", record: { id: "cus_priya", name: "Her customer Ltd." }, baseVersion: 1 })).status, 200);
  // Her own template has its own bill book.
  const inv = await s.op(priya, { type: "invoice.save", record: invRec("inv_own", "tpl_priya", "001", { customerId: "cus_priya", book: "amar", ownerId: "amar" }), baseVersion: null });
  assert.equal(inv.status, 200, inv.text);
  assert.deepEqual([inv.json.record.ownerId, inv.json.record.book], ["priya", "priya"]);
  // Pointing an update at someone else's frozen template copy is ignored.
  const adminFile = JSON.parse(s.gh.read(FY));
  const otherSnap = adminFile.invoices.find((i) => i.id === "inv_a1").snapshotId;
  const spoof = await s.op(priya, { type: "invoice.save", record: { ...inv.json.record, snapshotId: otherSnap, notes: "x" }, baseVersion: 1 }, FY);
  assert.equal(spoof.status, 200, spoof.text);
  assert.equal(spoof.json.record.snapshotId, inv.json.record.snapshotId);
  // The admin can edit anyone's record; ownership stays with the user.
  const byAdmin = await s.op(admin, { type: "customer.save", record: { id: "cus_priya", name: "Fixed by admin" }, baseVersion: 2 });
  assert.equal(byAdmin.json.record.ownerId, "priya");
  assert.equal(byAdmin.json.record.updatedBy, "amar");
  assert.equal((await s.op(priya, { type: "customer.delete", id: "cus_priya", baseVersion: 3 })).status, 200);
});

test("bill books: shared templates continue the owner's series; clashes don't leak; proposed numbers move on", async (t) => {
  const { s, admin, priya } = await team();
  t.after(s.restore);
  await s.op(admin, { type: "share", kind: "template", id: "tpl_pn", sharedWith: ["priya"] });
  const next = await s.call("POST", "/api/next-number", { token: priya, body: { templateId: "tpl_pn", date: "2026-11-30" } });
  assert.equal(next.json.number, "339", "continues the admin's 338 though she can't see it");
  // She typed a number already used in the book (by an invoice she can't see).
  const typed = await s.op(priya, { type: "invoice.save", record: invRec("inv_p", "tpl_pn", "338"), baseVersion: null });
  assert.equal(typed.json.error, "NUMBER_TAKEN");
  assert.deepEqual(typed.json.clash, { number: "338", hidden: true });
  assert.equal(typed.json.next, "339");
  assert.ok(!typed.text.includes("S.E.W"), "nothing about the other invoice");
  // The admin takes 339 first; Priya's untouched proposed number moves on to 340.
  await s.op(admin, { type: "invoice.save", record: invRec("inv_a2", "tpl_pn", "339"), baseVersion: null });
  const auto = await s.op(priya, { type: "invoice.save", record: invRec("inv_p", "tpl_pn", "339"), baseVersion: null, autoNumber: true });
  assert.equal(auto.status, 200, auto.text);
  assert.equal(auto.json.record.number, "340");
  assert.deepEqual(auto.json.renumbered, { from: "339", to: "340" });
  // Numbering continues from the previous financial year.
  const april = await s.call("POST", "/api/next-number", { token: admin, body: { templateId: "tpl_pn", date: "2027-04-02" } });
  assert.equal(april.json.number, "341");
  // An unshared template gives no number.
  assert.equal((await s.call("POST", "/api/next-number", { token: priya, body: { templateId: "tpl_missing" } })).status, 404);
});

test("records saved before owners existed belong to the first admin", async (t) => {
  const s = await setup();
  t.after(s.restore);
  s.gh.seed("data/customers.json", JSON.stringify({ schemaVersion: 1, customers: [{ id: "cus_old", name: "Old customer", version: 1 }] }));
  const admin = await s.login();
  const priya = await s.addUser(admin, "priya");
  assert.deepEqual(ids(await s.doc(admin, "data/customers.json"), "customers"), ["cus_old"]);
  assert.deepEqual(ids(await s.doc(priya, "data/customers.json"), "customers"), []);
  assert.equal((await s.op(priya, { type: "customer.save", record: { id: "cus_old", name: "Mine now" }, baseVersion: 1 })).status, 403);
  const saved = await s.op(admin, { type: "customer.save", record: { id: "cus_old", name: "Old customer Ltd." }, baseVersion: 1 });
  assert.equal(saved.json.record.ownerId, "amar", "owner filled in on the next save");
});

// ================================================================ helpers

test("password hashes: parameters validated, Workers iteration cap respected", async () => {
  assert.equal(_internal.parseHash("pbkdf2-sha256$200000$AAAA$AAAA"), null);
  assert.equal(_internal.parseHash("md5$1$x$y"), null);
  const h = await makeHash("long enough passphrase", 2000);
  assert.ok(await _internal.verifyPassword("long enough passphrase", h));
  assert.ok(!(await _internal.verifyPassword("long enough passphrasE", h)));
  assert.ok(!(await _internal.verifyPassword("anything", null)));
  const made = await _internal.hashPassword("made by the worker");
  assert.ok(await _internal.verifyPassword("made by the worker", made));
});

test("commit messages are sanitized", () => {
  const m = _internal.sanitizeMessage("Create invoice 7\u0007\n\nCustomer: A\u0000B");
  assert.equal(m.subject, "Create invoice 7");
  assert.equal(m.body, "Customer: A B");
});
