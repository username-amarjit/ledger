import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { _internal } from "../worker/worker.js";
import { createMockGitHub, installMockFetch, createMemoryKV, createMemoryRateLimiter, MOCK_GITHUB_BASE } from "../tools/mock-github.mjs";

const subtle = webcrypto.subtle;
const ORIGIN = "https://amar.github.io";
const RP_ID = "amar.github.io";
const ADMIN_PW = "correct horse battery";
const b64url = (b) => Buffer.from(b).toString("base64url");
const fromB64url = (s) => new Uint8Array(Buffer.from(s, "base64url"));
const sha256 = async (b) => new Uint8Array(await subtle.digest("SHA-256", typeof b === "string" ? new TextEncoder().encode(b) : b));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};

// ---------------------------------------------------------------- minimal CBOR encoder (test side)
function cbor(v) {
  const head = (mt, n) => {
    if (n < 24) return Uint8Array.of((mt << 5) | n);
    if (n < 256) return Uint8Array.of((mt << 5) | 24, n);
    if (n < 65536) return Uint8Array.of((mt << 5) | 25, n >> 8, n & 255);
    return Uint8Array.of((mt << 5) | 26, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  };
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (v instanceof Uint8Array) return concat(head(2, v.length), v);
  if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    return concat(head(3, b.length), b);
  }
  if (Array.isArray(v)) return concat(head(4, v.length), ...v.map(cbor));
  const entries = v instanceof Map ? [...v] : Object.entries(v);
  return concat(head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)]));
}

// P1363 (r||s) → DER, as real authenticators send ECDSA signatures.
function rawToDer(raw) {
  const int = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.subarray(i);
    if (v[0] & 0x80) v = concat(Uint8Array.of(0), v);
    return concat(Uint8Array.of(2, v.length), v);
  };
  const body = concat(int(raw.subarray(0, 32)), int(raw.subarray(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

// ---------------------------------------------------------------- software authenticator
async function makeAuthenticator(alg = -7) {
  let keys;
  let cose;
  if (alg === -7) {
    keys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const j = await subtle.exportKey("jwk", keys.publicKey);
    cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(j.x)], [-3, fromB64url(j.y)]]);
  } else if (alg === -257) {
    keys = await subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" }, true, ["sign", "verify"]);
    const j = await subtle.exportKey("jwk", keys.publicKey);
    cose = new Map([[1, 3], [3, -257], [-1, fromB64url(j.n)], [-2, fromB64url(j.e)]]);
  } else {
    keys = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const j = await subtle.exportKey("jwk", keys.publicKey);
    cose = new Map([[1, 1], [3, -8], [-1, 6], [-2, fromB64url(j.x)]]);
  }
  const credId = webcrypto.getRandomValues(new Uint8Array(16));
  let counter = 0;
  const flagsFor = (uv) => 0x01 | (uv ? 0x04 : 0);
  return {
    id: b64url(credId),
    counter: () => counter,
    setCounter: (n) => (counter = n),
    async create({ challenge, rpId = RP_ID, origin = ORIGIN, uv = true }) {
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
      const authData = concat(await sha256(rpId), Uint8Array.of(flagsFor(uv) | 0x40), Uint8Array.of(0, 0, 0, 0), new Uint8Array(16), Uint8Array.of(credId.length >> 8, credId.length & 255), credId, cbor(cose));
      const attestationObject = cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return { id: b64url(credId), rawId: b64url(credId), type: "public-key", response: { clientDataJSON: b64url(clientDataJSON), attestationObject: b64url(attestationObject), transports: ["internal", "hybrid"] } };
    },
    async get({ challenge, rpId = RP_ID, origin = ORIGIN, uv = true, userHandle = "amar", bump = 1 }) {
      counter += bump;
      const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin }));
      const authData = concat(await sha256(rpId), Uint8Array.of(flagsFor(uv)), Uint8Array.of((counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255));
      const data = concat(authData, await sha256(clientDataJSON));
      let sig;
      if (alg === -7) sig = rawToDer(new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, data)));
      else if (alg === -257) sig = new Uint8Array(await subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keys.privateKey, data));
      else sig = new Uint8Array(await subtle.sign({ name: "Ed25519" }, keys.privateKey, data));
      return { id: b64url(credId), rawId: b64url(credId), type: "public-key", response: { clientDataJSON: b64url(clientDataJSON), authenticatorData: b64url(authData), signature: b64url(sig), userHandle: b64url(new TextEncoder().encode(userHandle)) } };
    },
  };
}

// ================================================================ TOTP + helpers

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function fromBase32(s) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

test("TOTP matches the RFC 6238 test vectors; base32 matches RFC 4648", async () => {
  const secret = new TextEncoder().encode("12345678901234567890");
  for (const [t, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]]) {
    assert.equal(await _internal.hotp(secret, Math.floor(t / 30)), code, `T=${t}`);
  }
  assert.equal(_internal.base32(new TextEncoder().encode("foobar")), "MZXW6YTBOI");
  assert.deepEqual(fromBase32(_internal.base32(secret)), secret);
});

test("TOTP accepts ±30 s, refuses older codes and replays", async () => {
  const secret = webcrypto.getRandomValues(new Uint8Array(20));
  const now = 1_800_000_000_000;
  const step = Math.floor(now / 30000);
  for (const d of [-1, 0, 1]) assert.equal(await _internal.totpVerify(secret, await _internal.hotp(secret, step + d), 0, now), step + d);
  assert.equal(await _internal.totpVerify(secret, await _internal.hotp(secret, step - 2), 0, now), null, "too old");
  assert.equal(await _internal.totpVerify(secret, await _internal.hotp(secret, step), step, now), null, "already used");
  assert.equal(await _internal.totpVerify(secret, "12345", 0, now), null);
});

// ================================================================ WebAuthn verification

for (const [alg, name] of [[-7, "ES256"], [-257, "RS256"], [-8, "Ed25519"]]) {
  test(`passkeys (${name}): registration and sign-in verify; tampering is refused`, async () => {
    const auth = await makeAuthenticator(alg);
    const exp = { challenge: b64url(webcrypto.getRandomValues(new Uint8Array(32))), origin: ORIGIN, rpId: RP_ID };
    const reg = await _internal.verifyRegistration(await auth.create(exp), exp);
    assert.equal(reg.id, auth.id);
    assert.equal(reg.alg, alg);
    assert.deepEqual(reg.transports, ["internal", "hybrid"]);
    const stored = { ...reg };
    const ex2 = { ...exp, challenge: b64url(webcrypto.getRandomValues(new Uint8Array(32))) };
    const ok = await _internal.verifyAssertion(await auth.get(ex2), ex2, stored);
    assert.equal(ok.signCount, 1);
    stored.signCount = 1;
    const refuse = async (cred, expected, re) => assert.rejects(_internal.verifyAssertion(cred, expected, stored), (e) => e.code === "PASSKEY_INVALID" && re.test(e.message));
    await refuse(await auth.get(ex2), { ...ex2, challenge: "x".repeat(43) }, /expired/);
    await refuse(await auth.get({ ...ex2, origin: "https://evil.example" }), ex2, /another site/);
    await refuse(await auth.get({ ...ex2, rpId: "evil.example" }), ex2, /different site/);
    await refuse(await auth.get({ ...ex2, uv: false }), ex2, /unlocked/);
    const tampered = await auth.get(ex2);
    const sig = fromB64url(tampered.response.signature);
    sig[sig.length - 5] ^= 1;
    tampered.response.signature = b64url(sig);
    await refuse(tampered, ex2, /signature|malformed/);
    stored.signCount = auth.counter() + 10;
    await refuse(await auth.get(ex2), ex2, /cloned/);
    // Registration checks too.
    await assert.rejects(_internal.verifyRegistration(await auth.create({ ...exp, origin: "https://evil.example" }), exp), /another site/);
    await assert.rejects(_internal.verifyRegistration(await auth.create({ ...exp, uv: false }), exp), /unlocked/);
  });
}

test("CBOR decoder handles WebAuthn structures and rejects truncated data", () => {
  const encoded = cbor(new Map([["fmt", "none"], ["n", -257], ["b", Uint8Array.of(1, 2, 3)], ["a", [1, "x"]]]));
  const { value } = _internal.cborDecode(encoded);
  assert.equal(value.get("fmt"), "none");
  assert.equal(value.get("n"), -257);
  assert.deepEqual([...value.get("b")], [1, 2, 3]);
  assert.deepEqual(value.get("a"), [1, "x"]);
  assert.throws(() => _internal.cborDecode(encoded.subarray(0, encoded.length - 2)), /ended early/);
});

// ================================================================ end to end through the Worker

async function makeHash(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
  return `pbkdf2-sha256$1000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

async function setup() {
  const gh = createMockGitHub();
  const restore = installMockFetch(gh);
  const env = {
    GITHUB_TOKEN: gh.token, GITHUB_OWNER: gh.owner, GITHUB_REPO: gh.repo, GITHUB_BRANCH: "main", GITHUB_API: MOCK_GITHUB_BASE,
    ALLOWED_ORIGINS: ORIGIN,
    USERS: JSON.stringify({ amar: { name: "Amar", email: "amar@example.com", hash: await makeHash(ADMIN_PW) } }),
    SESSIONS: createMemoryKV(),
    LOGIN_LIMITER: createMemoryRateLimiter(100),
    DATA_KEY: Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64"),
  };
  const call = async (method, path, { body, token, origin = ORIGIN } = {}) => {
    const h = {};
    if (origin) h.Origin = origin;
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };
  const password = (username = "amar", pw = ADMIN_PW) => call("POST", "/api/login", { body: { username, password: pw } });
  return { gh, env, call, password, restore };
}

async function addPasskey(s, token, auth, name = "Phone") {
  const opts = await s.call("POST", "/api/me/passkeys/options", { token });
  assert.equal(opts.status, 200, opts.text);
  assert.equal(opts.json.publicKey.rp.id, RP_ID);
  assert.equal(opts.json.publicKey.authenticatorSelection.userVerification, "required");
  const cred = await auth.create({ challenge: opts.json.publicKey.challenge });
  const reg = await s.call("POST", "/api/me/passkeys/register", { token, body: { challengeId: opts.json.challengeId, credential: cred, name } });
  assert.equal(reg.status, 200, reg.text);
  return reg.json;
}

async function passkeySignIn(s, auth, extra = {}) {
  const opts = await s.call("POST", "/api/passkey/options", { body: {} });
  assert.equal(opts.status, 200, opts.text);
  assert.deepEqual(opts.json.publicKey.allowCredentials, []);
  const cred = await auth.get({ challenge: opts.json.publicKey.challenge, ...extra });
  return { res: await s.call("POST", "/api/passkey/login", { body: { challengeId: opts.json.challengeId, credential: cred } }), cred, challengeId: opts.json.challengeId };
}

test("admins must add a passkey or Authenticator before using Ledger", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const login = await s.password();
  assert.equal(login.status, 200);
  const token = login.json.token;
  const sess = await s.call("GET", "/api/session", { token });
  assert.equal(sess.json.mfa.setupRequired, true);
  for (const [m, p] of [["GET", "/api/files"], ["GET", "/api/users"], ["POST", "/api/op"], ["POST", "/api/me/password"]]) {
    const r = await s.call(m, p, { token, body: m === "POST" ? {} : undefined });
    assert.equal(r.status, 403, p);
    assert.equal(r.json.error, "MFA_SETUP_REQUIRED");
  }
  const auth = await makeAuthenticator();
  const added = await addPasskey(s, token, auth);
  assert.equal(added.recoveryCodes.length, 10);
  assert.match(added.recoveryCodes[0], /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  assert.deepEqual(added.mfa.passkeys.map((p) => p.name), ["Phone"]);
  assert.equal((await s.call("GET", "/api/files", { token })).status, 200, "unlocked once a factor exists");
  const stored = JSON.stringify([...s.env.SESSIONS.map.values()].map((v) => v.value));
  for (const c of added.recoveryCodes) assert.ok(!stored.includes(c), "recovery codes are stored hashed");
});

test("passkey sign-in: no password needed; challenges are single-use; unknown passkeys refused", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = (await s.password()).json.token;
  const auth = await makeAuthenticator();
  await addPasskey(s, token, auth);
  const { res, cred, challengeId } = await passkeySignIn(s, auth);
  assert.equal(res.status, 200, res.text);
  assert.equal((await s.call("GET", "/api/session", { token: res.json.token })).json.mfa.setupRequired, false);
  const replay = await s.call("POST", "/api/passkey/login", { body: { challengeId, credential: cred } });
  assert.equal(replay.status, 400);
  assert.match(replay.json.message, /expired/);
  const stranger = await makeAuthenticator();
  const unknown = (await passkeySignIn(s, stranger)).res;
  assert.equal(unknown.status, 401);
  assert.equal(unknown.json.error, "PASSKEY_UNKNOWN");
  const wrongSite = (await passkeySignIn(s, auth, { origin: "https://evil.example" })).res;
  assert.equal(wrongSite.status, 400);
  const noOrigin = await s.call("POST", "/api/passkey/options", { body: {}, origin: null });
  assert.equal(noOrigin.status, 400);
});

test("password sign-in asks for the second step; recovery codes work once", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = (await s.password()).json.token;
  const { recoveryCodes } = await addPasskey(s, token, await makeAuthenticator());
  const step = await s.password();
  assert.equal(step.status, 200);
  assert.equal(step.json.mfaRequired, true);
  assert.equal(step.json.token, undefined, "no session yet");
  assert.deepEqual(step.json.methods, { totp: false, passkey: true, recovery: true });
  const ok = await s.call("POST", "/api/login/code", { body: { mfaToken: step.json.mfaToken, code: recoveryCodes[0].toUpperCase() } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.recoveryLeft, 9);
  const again = await s.password();
  const reused = await s.call("POST", "/api/login/code", { body: { mfaToken: again.json.mfaToken, code: recoveryCodes[0] } });
  assert.equal(reused.json.error, "INVALID_CODE");
  const spent = await s.call("POST", "/api/login/code", { body: { mfaToken: step.json.mfaToken, code: recoveryCodes[1] } });
  assert.equal(spent.json.error, "MFA_EXPIRED", "the second-step token is single use");
});

test("Authenticator app: setup, encrypted at rest, sign-in, replay refused, attempts limited", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = (await s.password()).json.token;
  const setupRes = await s.call("POST", "/api/me/totp/setup", { token });
  assert.equal(setupRes.status, 200, setupRes.text);
  assert.match(setupRes.json.uri, /^otpauth:\/\/totp\/Ledger%3Aamar\?secret=[A-Z2-7]+&issuer=Ledger/);
  const secret = fromBase32(setupRes.json.secret);
  const code = async (offset = 0) => _internal.hotp(secret, Math.floor(Date.now() / 30000) + offset);
  assert.equal((await s.call("POST", "/api/me/totp/confirm", { token, body: { code: "000000" } })).json.error, "INVALID_CODE");
  const confirmed = await s.call("POST", "/api/me/totp/confirm", { token, body: { code: await code(-1) } });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.mfa.totp, true);
  assert.equal(confirmed.json.recoveryCodes.length, 10);
  const kvText = JSON.stringify([...s.env.SESSIONS.map.values()].map((v) => v.value));
  assert.ok(!kvText.includes(setupRes.json.secret), "the Authenticator key is encrypted in KV");

  const step = await s.password();
  assert.deepEqual(step.json.methods, { totp: true, passkey: false, recovery: true });
  const ok = await s.call("POST", "/api/login/code", { body: { mfaToken: step.json.mfaToken, code: await code(0) } });
  assert.equal(ok.status, 200, ok.text);
  // The same code can't be used again (even within its 30 seconds).
  const step2 = await s.password();
  assert.equal((await s.call("POST", "/api/login/code", { body: { mfaToken: step2.json.mfaToken, code: await code(0) } })).json.error, "INVALID_CODE");
  // Five wrong codes end the attempt.
  for (let i = 0; i < 4; i++) await s.call("POST", "/api/login/code", { body: { mfaToken: step2.json.mfaToken, code: "111111" } });
  assert.equal((await s.call("POST", "/api/login/code", { body: { mfaToken: step2.json.mfaToken, code: await code(1) } })).json.error, "MFA_EXPIRED");
});

test("an admin can't remove their last second factor; can with another in place", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const token = (await s.password()).json.token;
  const a1 = await makeAuthenticator();
  await addPasskey(s, token, a1, "Phone");
  const last = await s.call("POST", "/api/me/passkeys/remove", { token, body: { id: a1.id } });
  assert.equal(last.json.error, "MFA_REQUIRED");
  const a2 = await makeAuthenticator(-8);
  await addPasskey(s, token, a2, "Laptop");
  const removed = await s.call("POST", "/api/me/passkeys/remove", { token, body: { id: a1.id } });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json.mfa.passkeys.map((p) => p.name), ["Laptop"]);
  assert.equal((await passkeySignIn(s, a1)).res.json.error, "PASSKEY_UNKNOWN", "removed passkeys stop working");
  assert.equal((await passkeySignIn(s, a2)).res.status, 200);
});

test("users may add factors (optional); admin reset signs them out; a reset link doesn't bypass the second factor", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const adminToken = (await s.password()).json.token;
  await addPasskey(s, adminToken, await makeAuthenticator());
  const fullAdmin = adminToken; // unrestricted as soon as a factor exists
  const created = await s.call("POST", "/api/users/create", { token: fullAdmin, body: { id: "priya", name: "Priya" } });
  const accepted = await s.call("POST", "/api/invite/accept", { body: { token: created.json.invite.token, password: "priya long passphrase" } });
  const priyaToken = accepted.json.token;
  assert.equal((await s.call("GET", "/api/session", { token: priyaToken })).json.mfa.setupRequired, false, "optional for users");
  const pk = await makeAuthenticator();
  const priyaPk = async () => {
    const opts = await s.call("POST", "/api/passkey/options", { body: {} });
    const cred = await pk.get({ challenge: opts.json.publicKey.challenge, userHandle: "priya" });
    return s.call("POST", "/api/passkey/login", { body: { challengeId: opts.json.challengeId, credential: cred } });
  };
  await addPasskey(s, priyaToken, pk);
  assert.equal((await priyaPk()).status, 200);
  // A password reset link for someone with a passkey still needs the passkey.
  const reset = await s.call("POST", "/api/users/reset", { token: fullAdmin, body: { id: "priya" } });
  const viaLink = await s.call("POST", "/api/invite/accept", { body: { token: reset.json.invite.token, password: "priya new passphrase" } });
  assert.equal(viaLink.json.mfaRequired, true);
  assert.equal(viaLink.json.token, undefined);
  // Lost phone: the admin resets her factors; old sessions end; password alone works again.
  const r = await s.call("POST", "/api/users/reset-mfa", { token: fullAdmin, body: { id: "priya" } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.user.mfa, { passkeys: 0, totp: false });
  assert.equal((await s.call("GET", "/api/session", { token: priyaToken })).status, 401);
  assert.equal((await priyaPk()).json.error, "PASSKEY_UNKNOWN");
  const back = await s.password("priya", "priya new passphrase");
  assert.match(back.json.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await s.call("POST", "/api/users/reset-mfa", { token: back.json.token, body: { id: "amar" } })).status, 403, "only admins");
});
