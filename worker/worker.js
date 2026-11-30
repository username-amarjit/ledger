// Ledger API — Cloudflare Worker (entry point and router).
//
// The ONLY server-side component. It exists because writing to a private
// GitHub repository needs a credential, and no credential may reach the
// browser — and because who may see which data must be enforced somewhere the
// user can't tamper with. Modules:
//   auth.js    users (USERS secret admins + invited users in KV), sessions, invites
//   data.js    per-user filtered reads and server-side operations on the data files
//   github.js  the only code that talks to GitHub; private-repository check
//
// Bindings / config (see wrangler.toml.example):
//   secrets: GITHUB_TOKEN, USERS, DATA_KEY (encrypts stored second-factor and
//            mail secrets)
//   vars:    GITHUB_OWNER, GITHUB_REPO, GITHUB_BRANCH, ALLOWED_ORIGINS,
//            SESSION_TTL_HOURS, REMEMBER_TTL_DAYS, LEGACY_OWNER (optional),
//            REQUIRE_ADMIN_MFA ("true" unless set to "false"),
//            EMAIL_DAILY_LIMIT (per person, default 100),
//            GITHUB_API (tests only)
//   KV:      SESSIONS (sessions, users, invites, sign-in challenges)
//   rate limiters (optional but recommended): LOGIN_LIMITER, API_LIMITER
import { HttpError, b64url, utf8ToBase64, readJsonBody, rateLimit, requireKV } from "./common.js";
import { DATA_PATH_RE, sanitizeMessage, assertPrivateRepo } from "./github.js";
import { buildMessage } from "./mail.js";
import * as auth from "./auth.js";
import * as data from "./data.js";
import * as mfa from "./mfa.js";
import * as send from "./send.js";

export const API_VERSION = 2;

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
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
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

// ------------------------------------------------------------ router

const MAX_OP_BYTES = 2 * 1024 * 1024;

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const ok = (body) => json(request, env, 200, body);

  // ---- public
  if (method === "GET" && path === "/api/health") return ok({ ok: true, service: "ledger-api", api: API_VERSION });
  if (method === "POST" && path === "/api/login") return ok(await auth.handleLogin(request, env));
  if (method === "POST" && path === "/api/login/code") return ok(await mfa.handleLoginCode(request, env));
  if (method === "POST" && path === "/api/passkey/options") return ok(await mfa.handlePasskeyLoginOptions(request, env));
  if (method === "POST" && path === "/api/passkey/login") return ok(await mfa.handlePasskeyLogin(request, env));
  if (method === "POST" && path === "/api/invite/inspect") return ok(await auth.handleInviteInspect(request, env));
  if (method === "POST" && path === "/api/invite/accept") return ok(await auth.handleInviteAccept(request, env));
  if (method === "POST" && path === "/api/logout") {
    const token = auth.bearer(request);
    if (token) await requireKV(env).delete(await auth.sessionKey(token));
    return ok({ ok: true });
  }

  // ---- signed in
  const { user, session, setupRequired } = await auth.authenticate(request, env);
  if (!(await rateLimit(env.API_LIMITER, `user:${user.id}`))) {
    throw new HttpError(429, "RATE_LIMITED", "Too many requests. Slow down for a moment.", { retryAfter: 60 });
  }
  if (method === "GET" && path === "/api/session") {
    return ok({
      user: auth.publicUser(user),
      expiresAt: new Date(session.exp).toISOString(),
      legacyOwner: auth.legacyOwner(env),
      bootstrap: !!user.bootstrap,
      mfa: { ...mfa.mfaView(env, user), setupRequired },
      api: API_VERSION,
    });
  }
  // ---- your own second factors (allowed while an admin still has to set one up)
  if (method === "POST" && path === "/api/me/passkeys/options") return ok(await mfa.handlePasskeyRegisterOptions(request, env, user));
  if (method === "POST" && path === "/api/me/passkeys/register") return ok(await mfa.handlePasskeyRegister(request, env, user));
  if (method === "POST" && path === "/api/me/passkeys/remove") return ok(await mfa.handlePasskeyRemove(request, env, user));
  if (method === "POST" && path === "/api/me/totp/setup") return ok(await mfa.handleTotpSetup(env, user));
  if (method === "POST" && path === "/api/me/totp/confirm") return ok(await mfa.handleTotpConfirm(request, env, user));
  if (method === "POST" && path === "/api/me/totp/remove") return ok(await mfa.handleTotpRemove(env, user));
  if (method === "POST" && path === "/api/me/signout-all") return ok(await auth.handleSignOutEverywhere(env, user));
  if (setupRequired) {
    throw new HttpError(403, "MFA_SETUP_REQUIRED", "Admins need a passkey or an Authenticator app. Set one up to continue.");
  }
  if (method === "POST" && path === "/api/me/recovery") return ok(await mfa.handleRecoveryRegenerate(env, user));
  if (method === "POST" && path === "/api/me/password") return ok(await auth.handleChangePassword(request, env, user));

  // ---- admin: users
  if (method === "GET" && path === "/api/users") return ok(await auth.handleListUsers(env, user));
  if (method === "POST" && path === "/api/users/create") return ok(await auth.handleCreateUser(request, env, user));
  if (method === "POST" && path === "/api/users/update") return ok(await auth.handleUpdateUser(request, env, user));
  if (method === "POST" && path === "/api/users/reset") return ok(await auth.handleResetUser(request, env, user));
  if (method === "POST" && path === "/api/users/reset-mfa") return ok(await mfa.handleResetMfa(request, env, user));
  if (method === "POST" && path === "/api/users/delete") return ok(await auth.handleDeleteUser(request, env, user));

  // ---- business data (every endpoint below reads or writes it)
  const DATA_ROUTES = ["/api/files", "/api/doc", "/api/op", "/api/next-number", "/api/connections/secret", "/api/connections/test", "/api/send/email", "/api/send/log"];
  if (!DATA_ROUTES.includes(path)) throw new HttpError(404, "NOT_FOUND", "Unknown endpoint.");
  await assertPrivateRepo(env);
  if (method === "GET" && path === "/api/files") return ok(await data.handleFiles(env));
  if (method === "GET" && path === "/api/doc") return ok(await data.handleDoc(env, user, url));
  if (method === "POST" && path === "/api/op") return ok(await data.handleOp(env, user, await readJsonBody(request, MAX_OP_BYTES)));
  if (method === "POST" && path === "/api/next-number") return ok(await data.handleNextNumber(env, user, await readJsonBody(request, 4096)));
  if (method === "POST" && path === "/api/connections/secret") return ok(await send.handleConnectionSecret(request, env, user));
  if (method === "POST" && path === "/api/connections/test") return ok(await send.handleTestEmail(request, env, user, await smtpConnect(env)));
  if (method === "POST" && path === "/api/send/email") return ok(await send.handleSendEmail(request, env, user, await smtpConnect(env)));
  if (method === "POST" && path === "/api/send/log") return ok(await send.handleSendLog(request, env, user));
  throw new HttpError(405, "NOT_ALLOWED", "Method not allowed.");
}

// Outbound TCP for SMTP. Tests and the local dev server pass a stand-in.
async function smtpConnect(env) {
  if (typeof env.SMTP_CONNECT === "function") return env.SMTP_CONNECT;
  return (await import("cloudflare:sockets")).connect;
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
export const _internal = {
  parseHash: auth.parseHash,
  verifyPassword: auth.verifyPassword,
  hashPassword: auth.hashPassword,
  pbkdf2: auth.pbkdf2,
  b64url,
  utf8ToBase64,
  sanitizeMessage,
  DATA_PATH_RE,
  visibleDoc: data.visibleDoc,
  hotp: mfa.hotp,
  totpVerify: mfa.totpVerify,
  base32: mfa.base32,
  cborDecode: mfa.cborDecode,
  derToRaw: mfa.derToRaw,
  verifyRegistration: mfa.verifyRegistration,
  verifyAssertion: mfa.verifyAssertion,
  buildMessage,
};
