// Users, passwords, sessions and invites for the Ledger Worker.
//
// Users come from two places:
//  - the USERS secret: break-glass admins (always admin, always active; their
//    password can only be changed by updating the secret);
//  - Cloudflare KV: everyone invited from the app.
//
// KV layout (binding SESSIONS):
//   sess:<sha256(token)>     {u, iat, exp, pwf, ep}             one per sign-in
//   user:<id>                user record (KV users; extras for USERS admins)
//   users:index              ["id", …] of KV users
//   invite:<sha256(token)>   {u}                                 7-day, single use
//
// SECURITY: tokens (sessions, invites) are random 256-bit values; KV stores only
// their SHA-256, so a KV dump yields nothing usable.
import { HttpError, USERNAME_RE, MIN_PASSWORD, enc, b64url, b64ToBytes, sha256, timingSafeEqual, randomToken, requireKV, rateLimit, readJsonBody, str, TOKEN_RE } from "./common.js";

const INVITE_TTL = 7 * 24 * 3600;
const HASH_ITERATIONS = 30000;

// ------------------------------------------------------------ passwords

// Hash format: pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>
// (Workers caps PBKDF2 at 100k iterations and the Free plan allows 10 ms CPU,
//  so hashes default to 30k iterations; see worker/hash-password.mjs.)
export function parseHash(stored) {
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

export async function pbkdf2(password, salt, iterations, bytes) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, bytes * 8));
}

const DUMMY = { iterations: HASH_ITERATIONS, salt: new Uint8Array(16), hash: new Uint8Array(32) };

// Unknown users are checked against a dummy hash so response time doesn't
// reveal which usernames exist.
export async function verifyPassword(password, stored) {
  const parsed = (stored && parseHash(stored)) || null;
  const h = parsed || DUMMY;
  const derived = await pbkdf2(password, h.salt, h.iterations, h.hash.length);
  return !!parsed && timingSafeEqual(derived, h.hash);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, HASH_ITERATIONS, 32);
  const b64 = (b) => btoa(String.fromCharCode(...b));
  return `pbkdf2-sha256$${HASH_ITERATIONS}$${b64(salt)}$${b64(bits)}`;
}

function checkNewPassword(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD) {
    throw new HttpError(400, "WEAK_PASSWORD", `Use at least ${MIN_PASSWORD} characters. A few random words (e.g. "mango-river-lamp-quiet") work well.`);
  }
  if (password.length > 256) throw new HttpError(400, "BAD_REQUEST", "That password is too long.");
}

// ------------------------------------------------------------ users

let bootstrapCache = { raw: null, users: null };

// Break-glass admins from the USERS secret.
export function bootstrapUsers(env) {
  if (bootstrapCache.raw === env.USERS && bootstrapCache.users) return bootstrapCache.users;
  let parsed;
  try {
    parsed = JSON.parse(env.USERS || "");
  } catch {
    throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: USERS secret is missing or invalid JSON.");
  }
  const users = {};
  for (const [name, u] of Object.entries(parsed || {})) {
    const id = name.trim().toLowerCase();
    if (u && typeof u.hash === "string") users[id] = { id, name: u.name || name, email: u.email || "", hash: u.hash, role: "admin", status: "active", bootstrap: true };
  }
  if (!Object.keys(users).length) throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: USERS has no users.");
  bootstrapCache = { raw: env.USERS, users };
  return users;
}

// Owner of records saved before users had owners: the first USERS admin.
export function legacyOwner(env) {
  return str(env.LEGACY_OWNER, 64).toLowerCase() || Object.keys(bootstrapUsers(env))[0];
}

export async function getUser(env, id) {
  if (!id || !USERNAME_RE.test(id)) return null;
  const boot = bootstrapUsers(env)[id];
  const rec = await requireKV(env).get(`user:${id}`, "json");
  if (boot) return { epoch: 0, ...(rec || {}), ...boot }; // secret wins for identity, role and password
  if (!rec || rec.id !== id) return null;
  return { epoch: 0, ...rec };
}

async function putUser(env, user) {
  const { bootstrap, ...rec } = user;
  if (bootstrap) {
    // Only extras are stored for USERS admins; identity stays in the secret.
    const { id, epoch, lastLoginAt, mfa } = rec;
    await requireKV(env).put(`user:${id}`, JSON.stringify({ id, epoch, lastLoginAt, mfa }));
  } else {
    await requireKV(env).put(`user:${user.id}`, JSON.stringify(rec));
  }
}
export { putUser };

export const hasMfa = (user) => !!(user && user.mfa && ((user.mfa.passkeys || []).length || user.mfa.totp));

// SECURITY: admins must have a passkey or an Authenticator app. Until they
// add one, their session can only be used to set one up.
export function mfaSetupRequired(env, user) {
  return String(env.REQUIRE_ADMIN_MFA || "true") !== "false" && user.role === "admin" && !hasMfa(user);
}

async function userIndex(env) {
  const ids = await requireKV(env).get("users:index", "json");
  return Array.isArray(ids) ? ids : [];
}

async function setUserIndex(env, ids) {
  await requireKV(env).put("users:index", JSON.stringify([...new Set(ids)].sort()));
}

export async function allUsers(env) {
  const boot = Object.keys(bootstrapUsers(env));
  const ids = [...boot, ...(await userIndex(env)).filter((id) => !boot.includes(id))];
  return (await Promise.all(ids.map((id) => getUser(env, id)))).filter(Boolean);
}

export const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email || "", role: u.role });

export function adminView(u) {
  return {
    ...publicUser(u),
    status: u.status,
    bootstrap: !!u.bootstrap,
    hasPassword: !!u.hash,
    mfa: { passkeys: (u.mfa && u.mfa.passkeys ? u.mfa.passkeys.length : 0), totp: !!(u.mfa && u.mfa.totp) },
    createdAt: u.createdAt || null,
    createdBy: u.createdBy || null,
    lastLoginAt: u.lastLoginAt || null,
  };
}

// ------------------------------------------------------------ sessions

function sessionTtlSeconds(env, remember) {
  const hours = remember ? (parseFloat(env.REMEMBER_TTL_DAYS) || 30) * 24 : parseFloat(env.SESSION_TTL_HOURS) || 12;
  return Math.max(60, Math.round(hours * 3600));
}

export async function sessionKey(token) {
  return `sess:${b64url(await sha256(token))}`;
}

// A session is bound to the password hash it was created with and the user's
// epoch; changing either (password change, "sign out everywhere", disabling)
// ends every existing session.
export async function passwordFingerprint(hash) {
  return b64url((await sha256(`pwf:${hash || ""}`)).subarray(0, 12));
}

export function bearer(request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") || "");
  return m && TOKEN_RE.test(m[1]) ? m[1] : null;
}

export async function createSession(env, user, remember) {
  const token = randomToken();
  const ttl = sessionTtlSeconds(env, remember);
  const now = Date.now();
  const record = { u: user.id, iat: now, exp: now + ttl * 1000, pwf: await passwordFingerprint(user.hash), ep: user.epoch || 0 };
  await requireKV(env).put(await sessionKey(token), JSON.stringify(record), { expirationTtl: ttl });
  return { token, user: publicUser(user), expiresAt: new Date(record.exp).toISOString() };
}

export async function authenticate(request, env) {
  const token = bearer(request);
  if (!token) throw new HttpError(401, "AUTH_REQUIRED", "Sign in required.");
  const kv = requireKV(env);
  const key = await sessionKey(token);
  const sess = await kv.get(key, "json");
  if (!sess || !sess.u || Date.now() > sess.exp) {
    if (sess) await kv.delete(key);
    throw new HttpError(401, "AUTH_REQUIRED", "Your session has expired. Please sign in again.");
  }
  const user = await getUser(env, sess.u);
  if (!user || user.status !== "active" || sess.pwf !== (await passwordFingerprint(user.hash)) || (sess.ep || 0) !== (user.epoch || 0)) {
    await kv.delete(key);
    throw new HttpError(401, "AUTH_REQUIRED", "Your session is no longer valid. Please sign in again.");
  }
  return { user, key, session: sess, setupRequired: mfaSetupRequired(env, user) };
}

export function requireAdmin(user) {
  if (user.role !== "admin") throw new HttpError(403, "FORBIDDEN", "Only an admin can do that.");
}

async function loginRateLimit(request, env, username) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const okIp = await rateLimit(env.LOGIN_LIMITER, `ip:${ip}`);
  const okUser = username ? await rateLimit(env.LOGIN_LIMITER, `user:${username}`) : true;
  if (!okIp || !okUser) throw new HttpError(429, "RATE_LIMITED", "Too many attempts. Wait a minute and try again.", { retryAfter: 60 });
}

async function recordLogin(env, user) {
  try {
    await putUser(env, { ...user, lastLoginAt: new Date().toISOString() });
  } catch {
    /* not essential */
  }
}

export async function handleLogin(request, env) {
  const body = await readJsonBody(request, 4096);
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  const remember = body.remember === true;
  if (!username || !password || username.length > 64 || password.length > 256) {
    throw new HttpError(400, "BAD_REQUEST", "Enter your username and password.");
  }
  await loginRateLimit(request, env, username);
  const user = USERNAME_RE.test(username) ? await getUser(env, username) : null;
  const ok = await verifyPassword(password, user ? user.hash : null);
  if (!user || !ok) throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid username or password.");
  if (user.status !== "active") throw new HttpError(403, "ACCOUNT_DISABLED", "This account is disabled. Ask the admin.");
  if (hasMfa(user)) {
    // Password was right; a second step is still needed (see mfa.js).
    const mfaToken = randomToken();
    await requireKV(env).put(`mfa:${b64url(await sha256(mfaToken))}`, JSON.stringify({ u: user.id, remember, attempts: 0 }), { expirationTtl: 300 });
    const m = user.mfa;
    return { mfaRequired: true, mfaToken, methods: { totp: !!m.totp, passkey: (m.passkeys || []).length > 0, recovery: (m.recovery || []).length > 0 } };
  }
  await recordLogin(env, user);
  return createSession(env, user, remember);
}

// ------------------------------------------------------------ invites

async function inviteKey(token) {
  return `invite:${b64url(await sha256(token))}`;
}

async function createInvite(env, user) {
  const token = randomToken();
  await requireKV(env).put(await inviteKey(token), JSON.stringify({ u: user.id }), { expirationTtl: INVITE_TTL });
  return { token, expiresAt: new Date(Date.now() + INVITE_TTL * 1000).toISOString() };
}

async function readInvite(request, env, token) {
  await loginRateLimit(request, env, null);
  if (!TOKEN_RE.test(String(token || ""))) throw new HttpError(400, "INVITE_INVALID", "This link isn't valid. Ask the admin for a new one.");
  const key = await inviteKey(token);
  const inv = await requireKV(env).get(key, "json");
  const user = inv ? await getUser(env, inv.u) : null;
  if (!user || user.bootstrap || user.status === "disabled") {
    throw new HttpError(410, "INVITE_INVALID", "This link has expired or was already used. Ask the admin for a new one.");
  }
  return { key, user };
}

export async function handleInviteInspect(request, env) {
  const body = await readJsonBody(request, 1024);
  const { user } = await readInvite(request, env, body.token);
  return { user: publicUser(user), resetting: !!user.hash };
}

export async function handleInviteAccept(request, env) {
  const body = await readJsonBody(request, 2048);
  const { key, user } = await readInvite(request, env, body.token);
  checkNewPassword(body.password);
  // Single use: the link is gone before the account changes.
  await requireKV(env).delete(key);
  const next = { ...user, hash: await hashPassword(body.password), status: "active", epoch: (user.epoch || 0) + 1, updatedAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
  await putUser(env, next);
  if (hasMfa(next)) {
    // SECURITY: a reset link replaces the password, not the second factor.
    const mfaToken = randomToken();
    await requireKV(env).put(`mfa:${b64url(await sha256(mfaToken))}`, JSON.stringify({ u: next.id, remember: body.remember === true, attempts: 0 }), { expirationTtl: 300 });
    const m = next.mfa;
    return { mfaRequired: true, mfaToken, methods: { totp: !!m.totp, passkey: (m.passkeys || []).length > 0, recovery: (m.recovery || []).length > 0 } };
  }
  return createSession(env, next, body.remember === true);
}

// ------------------------------------------------------------ account (self)

export async function handleChangePassword(request, env, user) {
  if (user.bootstrap) throw new HttpError(400, "MANAGED_BY_SECRET", "Your password is set in the USERS secret. Change it with worker/hash-password.mjs (see the README).");
  const body = await readJsonBody(request, 2048);
  if (!(await verifyPassword(String(body.current || ""), user.hash))) throw new HttpError(400, "WRONG_PASSWORD", "Your current password isn't right.");
  checkNewPassword(body.password);
  const next = { ...user, hash: await hashPassword(body.password), epoch: (user.epoch || 0) + 1, updatedAt: new Date().toISOString() };
  await putUser(env, next);
  // Every other session ends; this device gets a fresh one.
  return createSession(env, next, body.remember === true);
}

export async function handleSignOutEverywhere(env, user) {
  await putUser(env, { ...user, epoch: (user.epoch || 0) + 1 });
  return { ok: true };
}

// ------------------------------------------------------------ user admin

export async function handleListUsers(env, admin) {
  requireAdmin(admin);
  return { users: (await allUsers(env)).map(adminView) };
}

function cleanProfile(body) {
  const name = str(body.name, 80);
  const email = str(body.email, 200);
  if (email && !/^[^\s@"<>]+@[^\s@"<>]+\.[^\s@"<>]+$/.test(email)) throw new HttpError(400, "VALIDATION", "That email address doesn't look right.");
  return { name, email };
}

export async function handleCreateUser(request, env, admin) {
  requireAdmin(admin);
  const body = await readJsonBody(request, 4096);
  const id = str(body.id, 64).toLowerCase();
  if (!USERNAME_RE.test(id)) throw new HttpError(400, "VALIDATION", "Username: letters, digits, dot, dash or underscore.");
  const { name, email } = cleanProfile(body);
  const role = body.role === "admin" ? "admin" : "user";
  if (await getUser(env, id)) throw new HttpError(409, "USER_EXISTS", `The username "${id}" is already taken.`);
  const now = new Date().toISOString();
  const user = { id, name: name || id, email, role, status: "invited", hash: null, epoch: 0, createdAt: now, createdBy: admin.id, updatedAt: now };
  await putUser(env, user);
  await setUserIndex(env, [...(await userIndex(env)), id]);
  return { user: adminView(user), invite: await createInvite(env, user) };
}

export async function targetUser(env, admin, id, { allowBootstrap = false, allowSelf = false } = {}) {
  const user = await getUser(env, str(id, 64).toLowerCase());
  if (!user) throw new HttpError(404, "NOT_FOUND", "No such user.");
  if (user.bootstrap && !allowBootstrap) throw new HttpError(400, "MANAGED_BY_SECRET", `${user.name} is an emergency admin from the USERS secret; change them there.`);
  if (user.id === admin.id && !allowSelf) throw new HttpError(400, "NOT_YOURSELF", "You can't do that to your own account here.");
  return user;
}

export async function handleUpdateUser(request, env, admin) {
  requireAdmin(admin);
  const body = await readJsonBody(request, 4096);
  const user = await targetUser(env, admin, body.id, { allowSelf: true });
  const next = { ...user, ...cleanProfile({ name: body.name ?? user.name, email: body.email ?? user.email }) };
  next.name = next.name || user.id;
  if (user.id !== admin.id) {
    if (body.role) next.role = body.role === "admin" ? "admin" : "user";
    if (body.status === "disabled" && user.status !== "disabled") {
      next.status = "disabled";
      next.epoch = (user.epoch || 0) + 1; // ends their sessions
    } else if (body.status === "active" && user.status === "disabled") {
      next.status = user.hash ? "active" : "invited";
    }
  } else if ((body.role && body.role !== user.role) || (body.status && body.status !== user.status)) {
    throw new HttpError(400, "NOT_YOURSELF", "You can't change your own role or disable yourself.");
  }
  next.updatedAt = new Date().toISOString();
  await putUser(env, next);
  return { user: adminView(next) };
}

// New single-use link: first sign-in for invited users, password reset for others.
// The old password keeps working until the link is used.
export async function handleResetUser(request, env, admin) {
  requireAdmin(admin);
  const body = await readJsonBody(request, 1024);
  const user = await targetUser(env, admin, body.id);
  return { user: adminView(user), invite: await createInvite(env, user) };
}

// Removes the account; everything they created stays (still owned by them) and
// can be shared with others.
export async function handleDeleteUser(request, env, admin) {
  requireAdmin(admin);
  const body = await readJsonBody(request, 1024);
  const user = await targetUser(env, admin, body.id);
  await requireKV(env).delete(`user:${user.id}`);
  await setUserIndex(env, (await userIndex(env)).filter((id) => id !== user.id));
  return { ok: true };
}
