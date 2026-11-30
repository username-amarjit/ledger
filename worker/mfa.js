// Second factors for the Ledger Worker: passkeys (WebAuthn), Authenticator
// app codes (TOTP) and single-use recovery codes.
//
// SECURITY
//  - Passkeys: only the public key is stored. Every sign-in checks the
//    signature, the one-time challenge, the page origin (an allowed Ledger
//    site), the site the passkey belongs to (RP ID) and that the user unlocked
//    it (user verification); the signature counter catches cloned keys.
//  - Authenticator: the shared key is stored encrypted (DATA_KEY); codes are
//    accepted ±30 s and a code can't be used twice.
//  - Recovery codes: stored as SHA-256 hashes, each works once.
//  - Challenges and second-step tokens are random, stored hashed, short-lived
//    and single-use.
import { HttpError, enc, b64url, b64urlToBytes, sha256, timingSafeEqual, randomToken, requireKV, readJsonBody, rateLimit, str, sealSecret, openSecret } from "./common.js";
import { getUser, putUser, createSession, requireAdmin, hasMfa, targetUser, adminView } from "./auth.js";

const CHALLENGE_TTL = 300;
const MAX_PASSKEYS = 10;
const RECOVERY_COUNT = 10;
const dec = new TextDecoder();

const bad = (msg, code = "PASSKEY_INVALID") => new HttpError(400, code, msg);

// ================================================================ TOTP (RFC 6238)

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export async function hotp(secret, counter) {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c % 256;
    c = Math.floor(c / 256);
  }
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[19] & 0xf;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 1e6).padStart(6, "0");
}

// The time step the code belongs to (now ±1), or null. Steps up to lastStep
// were already used and are refused (no replay).
export async function totpVerify(secret, code, lastStep = 0, now = Date.now()) {
  if (!/^\d{6}$/.test(code)) return null;
  const step = Math.floor(now / 1000 / 30);
  for (const s of [step - 1, step, step + 1]) {
    if (s <= lastStep) continue;
    if (timingSafeEqual(enc.encode(await hotp(secret, s)), enc.encode(code))) return s;
  }
  return null;
}

// ================================================================ recovery codes

const RC_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const normalizeCode = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const codeHash = async (c) => b64url(await sha256(`recovery:${normalizeCode(c)}`));

export function newRecoveryCodes() {
  const codes = [];
  while (codes.length < RECOVERY_COUNT) {
    let s = "";
    while (s.length < 10) {
      const [b] = crypto.getRandomValues(new Uint8Array(1));
      if (b < 248) s += RC_ALPHABET[b % RC_ALPHABET.length]; // no modulo bias
    }
    codes.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return codes;
}

async function issueRecoveryCodes(user) {
  const codes = newRecoveryCodes();
  user.mfa = { ...(user.mfa || {}), recovery: await Promise.all(codes.map(codeHash)) };
  return codes;
}

// ================================================================ CBOR (the subset WebAuthn uses)

export function cborDecode(bytes, start = 0) {
  if (bytes.length > 65536) throw new Error("CBOR data too large");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = start;
  const need = (n) => {
    if (p + n > bytes.length) throw new Error("CBOR data ended early");
  };
  function len(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return need(1), bytes[p++];
    if (ai === 25) return need(2), (p += 2), view.getUint16(p - 2);
    if (ai === 26) return need(4), (p += 4), view.getUint32(p - 4);
    if (ai === 27) {
      need(8);
      const v = view.getUint32(p) * 2 ** 32 + view.getUint32(p + 4);
      p += 8;
      return v;
    }
    throw new Error("Unsupported CBOR length");
  }
  function item(depth) {
    if (depth > 16) throw new Error("CBOR nested too deeply");
    need(1);
    const ib = bytes[p++];
    const mt = ib >> 5;
    const ai = ib & 31;
    switch (mt) {
      case 0:
        return len(ai);
      case 1:
        return -1 - len(ai);
      case 2: {
        const n = len(ai);
        need(n);
        p += n;
        return bytes.slice(p - n, p);
      }
      case 3: {
        const n = len(ai);
        need(n);
        p += n;
        return dec.decode(bytes.subarray(p - n, p));
      }
      case 4: {
        const n = len(ai);
        if (n > 1000) throw new Error("CBOR array too long");
        const a = [];
        for (let i = 0; i < n; i++) a.push(item(depth + 1));
        return a;
      }
      case 5: {
        const n = len(ai);
        if (n > 1000) throw new Error("CBOR map too long");
        const m = new Map();
        for (let i = 0; i < n; i++) {
          const k = item(depth + 1);
          m.set(k, item(depth + 1));
        }
        return m;
      }
      case 6:
        len(ai);
        return item(depth + 1); // tags are ignored
      default:
        if (ai === 20) return false;
        if (ai === 21) return true;
        if (ai === 22) return null;
        if (ai === 23) return undefined;
        if (ai === 26) return need(4), (p += 4), view.getFloat32(p - 4);
        if (ai === 27) return need(8), (p += 8), view.getFloat64(p - 8);
        throw new Error("Unsupported CBOR value");
    }
  }
  const value = item(0);
  return { value, offset: p };
}

// ================================================================ WebAuthn

const ALGS = {
  [-7]: { import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  [-257]: { import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  [-8]: { import: { name: "Ed25519" }, verify: { name: "Ed25519" } },
};
export const PUBKEY_ALGS = [-8, -7, -257];

function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw bad("The passkey's public key is missing.");
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (k, n) => {
    const v = cose.get(k);
    if (!(v instanceof Uint8Array) || (n && v.length !== n)) throw bad("The passkey's public key is malformed.");
    return b64url(v);
  };
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) return { alg, jwk: { kty: "EC", crv: "P-256", x: bytes(-2, 32), y: bytes(-3, 32) } };
  if (kty === 3 && alg === -257) return { alg, jwk: { kty: "RSA", n: bytes(-1), e: bytes(-2), alg: "RS256" } };
  if (kty === 1 && alg === -8 && cose.get(-1) === 6) return { alg, jwk: { kty: "OKP", crv: "Ed25519", x: bytes(-2, 32) } };
  throw bad("This kind of passkey isn't supported. Try a different device or browser.");
}

const importJwk = (jwk, alg) => crypto.subtle.importKey("jwk", jwk, ALGS[alg].import, false, ["verify"]);

// ECDSA signatures from authenticators are DER; WebCrypto wants r||s.
export function derToRaw(sig) {
  let p = 0;
  const fail = () => {
    throw bad("The passkey's signature is malformed.");
  };
  if (sig[p++] !== 0x30) fail();
  if (sig[p] & 0x80) p += 1 + (sig[p] & 0x7f);
  else p += 1;
  const int = () => {
    if (sig[p++] !== 0x02) fail();
    const n = sig[p++];
    let v = sig.subarray(p, p + n);
    p += n;
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32 || v.length === 0) fail();
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = int();
  const s = int();
  const raw = new Uint8Array(64);
  raw.set(r, 0);
  raw.set(s, 32);
  return raw;
}

function parseAuthData(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 37) throw bad("The passkey's data is malformed.");
  const flags = bytes[32];
  const out = {
    rpIdHash: bytes.subarray(0, 32),
    up: !!(flags & 0x01),
    uv: !!(flags & 0x04),
    be: !!(flags & 0x08),
    at: !!(flags & 0x40),
    signCount: new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0),
  };
  if (out.at) {
    let p = 37 + 16; // skip AAGUID
    if (bytes.length < p + 2) throw bad("The passkey's data is malformed.");
    const n = (bytes[p] << 8) | bytes[p + 1];
    p += 2;
    if (n === 0 || n > 1023 || bytes.length < p + n) throw bad("The passkey's data is malformed.");
    out.credentialId = bytes.slice(p, p + n);
    try {
      out.cose = cborDecode(bytes, p + n).value;
    } catch {
      throw bad("The passkey's public key is malformed.");
    }
  }
  return out;
}

function checkClientData(b64, type, expected) {
  let bytes;
  let cd;
  try {
    bytes = b64urlToBytes(b64);
    cd = JSON.parse(dec.decode(bytes));
  } catch {
    throw bad("The passkey's response is malformed.");
  }
  if (cd.type !== type) throw bad("Unexpected passkey response.");
  if (cd.challenge !== expected.challenge) throw bad("This passkey request expired. Try again.");
  if (cd.origin !== expected.origin || cd.crossOrigin === true) throw bad("This passkey response came from another site.");
  return bytes;
}

async function checkRp(ad, rpId) {
  if (!timingSafeEqual(ad.rpIdHash, await sha256(rpId))) throw bad("This passkey belongs to a different site.");
  if (!ad.up || !ad.uv) throw bad("The passkey wasn't unlocked (fingerprint, face or screen lock). Try again.");
}

export async function verifyRegistration(credential, expected) {
  const r = (credential && credential.response) || {};
  checkClientData(r.clientDataJSON, "webauthn.create", expected);
  let att;
  try {
    att = cborDecode(b64urlToBytes(r.attestationObject)).value;
  } catch {
    throw bad("The passkey's response is malformed.");
  }
  if (!(att instanceof Map)) throw bad("The passkey's response is malformed.");
  const ad = parseAuthData(att.get("authData"));
  await checkRp(ad, expected.rpId);
  if (!ad.at || !ad.credentialId) throw bad("The passkey didn't include its public key.");
  const id = b64url(ad.credentialId);
  if (str(credential.rawId || credential.id, 2000) !== id) throw bad("The passkey's ID doesn't match.");
  const { jwk, alg } = coseToJwk(ad.cose);
  try {
    await importJwk(jwk, alg);
  } catch {
    throw bad("The passkey's public key can't be used.");
  }
  const transports = (Array.isArray(r.transports) ? r.transports : []).filter((t) => /^[a-z-]{2,20}$/.test(String(t))).slice(0, 8);
  return { id, jwk, alg, signCount: ad.signCount, synced: ad.be, transports };
}

export async function verifyAssertion(credential, expected, stored) {
  const r = (credential && credential.response) || {};
  const clientData = checkClientData(r.clientDataJSON, "webauthn.get", expected);
  let authData;
  let signature;
  try {
    authData = b64urlToBytes(r.authenticatorData);
    signature = b64urlToBytes(r.signature);
  } catch {
    throw bad("The passkey's response is malformed.");
  }
  const ad = parseAuthData(authData);
  await checkRp(ad, expected.rpId);
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData, 0);
  signed.set(await sha256(clientData), authData.length);
  let ok = false;
  try {
    const key = await importJwk(stored.jwk, stored.alg);
    ok = await crypto.subtle.verify(ALGS[stored.alg].verify, key, stored.alg === -7 ? derToRaw(signature) : signature, signed);
  } catch (e) {
    if (e instanceof HttpError) throw e;
  }
  if (!ok) throw bad("The passkey's signature didn't check out.");
  // A counter that goes backwards means two copies of the same key exist.
  if ((ad.signCount > 0 || stored.signCount > 0) && ad.signCount <= stored.signCount) {
    throw bad("This passkey looks cloned (its counter went backwards). Remove it and add it again.");
  }
  return { signCount: ad.signCount };
}

// ---------------------------------------------------------------- challenges

function originOf(request) {
  const origin = request.headers.get("Origin");
  if (!origin) throw bad("Passkeys only work from the Ledger site.");
  return { origin, rpId: new URL(origin).hostname };
}

async function chalKey(id) {
  return `chal:${b64url(await sha256(id))}`;
}

async function newChallenge(env, request, data) {
  const { origin, rpId } = originOf(request);
  const challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challengeId = randomToken();
  await requireKV(env).put(await chalKey(challengeId), JSON.stringify({ ...data, challenge, origin, rpId }), { expirationTtl: CHALLENGE_TTL });
  return { challengeId, challenge, rpId };
}

// Single use: read and delete.
async function takeChallenge(env, challengeId, type) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(String(challengeId || ""))) throw bad("This passkey request expired. Try again.");
  const key = await chalKey(challengeId);
  const c = await requireKV(env).get(key, "json");
  if (c) await requireKV(env).delete(key);
  if (!c || c.type !== type) throw bad("This passkey request expired. Try again.");
  return c;
}

// ================================================================ views

export function mfaView(env, user) {
  const m = user.mfa || {};
  return {
    passkeys: (m.passkeys || []).map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null, synced: !!p.synced })),
    totp: !!m.totp,
    recoveryLeft: (m.recovery || []).length,
  };
}

// Admins must keep at least one second factor.
function keepsRequiredFactor(env, user, next) {
  if (user.role === "admin" && String(env.REQUIRE_ADMIN_MFA || "true") !== "false" && hasMfa(user) && !hasMfa(next)) {
    throw new HttpError(400, "MFA_REQUIRED", "Admins need a passkey or an Authenticator app. Add another one before removing this.");
  }
}

// ================================================================ passkey sign-in (no password)

export async function handlePasskeyLoginOptions(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await rateLimit(env.LOGIN_LIMITER, `ip:${ip}`))) throw new HttpError(429, "RATE_LIMITED", "Too many attempts. Wait a minute and try again.", { retryAfter: 60 });
  const { challengeId, challenge, rpId } = await newChallenge(env, request, { type: "get" });
  return { challengeId, publicKey: { challenge, rpId, timeout: 120000, userVerification: "required", allowCredentials: [] } };
}

export async function handlePasskeyLogin(request, env) {
  const body = await readJsonBody(request, 16384);
  const c = await takeChallenge(env, body.challengeId, "get");
  const cred = body.credential || {};
  let userId = "";
  try {
    userId = dec.decode(b64urlToBytes((cred.response || {}).userHandle || ""));
  } catch {
    /* handled below */
  }
  const user = await getUser(env, userId);
  const stored = user && ((user.mfa && user.mfa.passkeys) || []).find((p) => p.id === str(cred.id, 2000));
  if (!user || !stored) throw new HttpError(401, "PASSKEY_UNKNOWN", "This passkey isn't registered with Ledger (or it was removed). Sign in with your password.");
  if (user.status !== "active") throw new HttpError(403, "ACCOUNT_DISABLED", "This account is disabled. Ask the admin.");
  const { signCount } = await verifyAssertion(cred, c, stored);
  stored.signCount = signCount;
  stored.lastUsedAt = new Date().toISOString();
  await putUser(env, { ...user, lastLoginAt: stored.lastUsedAt });
  return createSession(env, user, body.remember === true);
}

// ================================================================ password + second step

export async function handleLoginCode(request, env) {
  const body = await readJsonBody(request, 2048);
  const kv = requireKV(env);
  const key = `mfa:${b64url(await sha256(String(body.mfaToken || "")))}`;
  const pending = /^[A-Za-z0-9_-]{43}$/.test(String(body.mfaToken || "")) ? await kv.get(key, "json") : null;
  if (!pending) throw new HttpError(401, "MFA_EXPIRED", "That took too long. Sign in again.");
  const user = await getUser(env, pending.u);
  if (!user || user.status !== "active") throw new HttpError(401, "MFA_EXPIRED", "Sign in again.");
  if (!(await rateLimit(env.LOGIN_LIMITER, `user:${user.id}`))) throw new HttpError(429, "RATE_LIMITED", "Too many attempts. Wait a minute and try again.", { retryAfter: 60 });
  const input = String(body.code || "").trim();
  const m = user.mfa || {};
  let ok = false;
  if (/^\d{6}$/.test(input.replace(/\s/g, "")) && m.totp) {
    const secret = await openSecret(env, m.totp.secret, `totp:${user.id}`);
    const step = await totpVerify(secret, input.replace(/\s/g, ""), m.totp.lastStep || 0);
    if (step) {
      user.mfa = { ...m, totp: { ...m.totp, lastStep: step } };
      ok = true;
    }
  } else if (normalizeCode(input).length === 10) {
    const h = await codeHash(input);
    const left = (m.recovery || []).filter((x) => x !== h);
    if (left.length < (m.recovery || []).length) {
      user.mfa = { ...m, recovery: left };
      ok = true;
    }
  }
  if (!ok) {
    const attempts = (pending.attempts || 0) + 1;
    if (attempts >= 5) await kv.delete(key);
    else await kv.put(key, JSON.stringify({ ...pending, attempts }), { expirationTtl: CHALLENGE_TTL });
    throw new HttpError(401, "INVALID_CODE", attempts >= 5 ? "Too many wrong codes. Sign in again." : "That code isn't right. Try the current code from your Authenticator app, or a recovery code.");
  }
  await kv.delete(key);
  user.lastLoginAt = new Date().toISOString();
  await putUser(env, user);
  const session = await createSession(env, user, pending.remember === true);
  return { ...session, recoveryLeft: (user.mfa.recovery || []).length };
}

// ================================================================ managing your own factors

export async function handlePasskeyRegisterOptions(request, env, user) {
  const passkeys = (user.mfa && user.mfa.passkeys) || [];
  if (passkeys.length >= MAX_PASSKEYS) throw bad(`You already have ${MAX_PASSKEYS} passkeys. Remove one first.`, "TOO_MANY");
  const { challengeId, challenge, rpId } = await newChallenge(env, request, { type: "create", u: user.id });
  return {
    challengeId,
    publicKey: {
      rp: { id: rpId, name: "Ledger" },
      user: { id: b64url(enc.encode(user.id)), name: user.id, displayName: user.name },
      challenge,
      pubKeyCredParams: PUBKEY_ALGS.map((alg) => ({ type: "public-key", alg })),
      timeout: 120000,
      attestation: "none",
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      excludeCredentials: passkeys.map((p) => ({ type: "public-key", id: p.id, transports: p.transports || [] })),
    },
  };
}

export async function handlePasskeyRegister(request, env, user) {
  const body = await readJsonBody(request, 16384);
  const c = await takeChallenge(env, body.challengeId, "create");
  if (c.u !== user.id) throw bad("This passkey request expired. Try again.");
  const cred = await verifyRegistration(body.credential, c);
  const passkeys = (user.mfa && user.mfa.passkeys) || [];
  if (passkeys.some((p) => p.id === cred.id)) throw bad("This passkey is already added.", "DUPLICATE");
  const now = new Date().toISOString();
  const name = str(body.name, 60) || `Passkey ${passkeys.length + 1}`;
  const next = { ...user, mfa: { ...(user.mfa || {}), passkeys: [...passkeys, { ...cred, name, createdAt: now, lastUsedAt: null }] } };
  const recoveryCodes = (next.mfa.recovery || []).length ? null : await issueRecoveryCodes(next);
  await putUser(env, next);
  return { mfa: mfaView(env, next), recoveryCodes };
}

export async function handlePasskeyRemove(request, env, user) {
  const body = await readJsonBody(request, 4096);
  const passkeys = (user.mfa && user.mfa.passkeys) || [];
  const next = { ...user, mfa: { ...(user.mfa || {}), passkeys: passkeys.filter((p) => p.id !== str(body.id, 2000)) } };
  if (next.mfa.passkeys.length === passkeys.length) throw new HttpError(404, "NOT_FOUND", "That passkey isn't on your account.");
  keepsRequiredFactor(env, user, next);
  await putUser(env, next);
  return { mfa: mfaView(env, next) };
}

export async function handleTotpSetup(env, user) {
  const secret = crypto.getRandomValues(new Uint8Array(20));
  await requireKV(env).put(`totp-pending:${user.id}`, await sealSecret(env, secret, `totp-pending:${user.id}`), { expirationTtl: 600 });
  const key = base32(secret);
  const label = encodeURIComponent(`Ledger:${user.id}`);
  return { secret: key, uri: `otpauth://totp/${label}?secret=${key}&issuer=Ledger&algorithm=SHA1&digits=6&period=30` };
}

export async function handleTotpConfirm(request, env, user) {
  const body = await readJsonBody(request, 1024);
  const sealed = await requireKV(env).get(`totp-pending:${user.id}`);
  if (!sealed) throw new HttpError(400, "TOTP_EXPIRED", "Setup took too long. Start again.");
  const secret = await openSecret(env, sealed, `totp-pending:${user.id}`);
  const step = await totpVerify(secret, String(body.code || "").replace(/\s/g, ""));
  if (!step) throw new HttpError(400, "INVALID_CODE", "That code isn't right. Check the time on your phone is set automatically, then try the current code.");
  await requireKV(env).delete(`totp-pending:${user.id}`);
  const next = { ...user, mfa: { ...(user.mfa || {}), totp: { secret: await sealSecret(env, secret, `totp:${user.id}`), createdAt: new Date().toISOString(), lastStep: step } } };
  const recoveryCodes = (next.mfa.recovery || []).length ? null : await issueRecoveryCodes(next);
  await putUser(env, next);
  return { mfa: mfaView(env, next), recoveryCodes };
}

export async function handleTotpRemove(env, user) {
  const next = { ...user, mfa: { ...(user.mfa || {}), totp: null } };
  keepsRequiredFactor(env, user, next);
  await putUser(env, next);
  return { mfa: mfaView(env, next) };
}

export async function handleRecoveryRegenerate(env, user) {
  if (!hasMfa(user)) throw new HttpError(400, "NO_MFA", "Add a passkey or an Authenticator app first.");
  const next = { ...user };
  const recoveryCodes = await issueRecoveryCodes(next);
  await putUser(env, next);
  return { mfa: mfaView(env, next), recoveryCodes };
}

// Admin: someone lost their phone. Their factors are removed and they are
// signed out everywhere; an admin must set one up again at next sign-in.
export async function handleResetMfa(request, env, admin) {
  requireAdmin(admin);
  const body = await readJsonBody(request, 1024);
  const user = await targetUser(env, admin, body.id, { allowBootstrap: true });
  const next = { ...user, mfa: {}, epoch: (user.epoch || 0) + 1 };
  await putUser(env, next);
  return { user: adminView(next) };
}
