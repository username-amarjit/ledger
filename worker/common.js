// Shared helpers for the Ledger Worker modules.

export const SHA_RE = /^[0-9a-f]{40}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const USERNAME_RE = /^[a-z0-9._-]{1,64}$/;
export const MIN_PASSWORD = 12;

export const enc = new TextEncoder();

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function b64url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlToBytes(s) {
  const b64 = String(s).replace(/-/g, "+").replace(/_/g, "/");
  return b64ToBytes(b64 + "===".slice((b64.length + 3) % 4));
}

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Base64 of UTF-8 text, chunked so large files don't overflow the call stack.
export function utf8ToBase64(text) {
  return bytesToB64(enc.encode(text));
}

export async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export function requireKV(env) {
  if (!env.SESSIONS) throw new HttpError(500, "CONFIG_ERROR", "Server is not configured: SESSIONS is missing.");
  return env.SESSIONS;
}

export async function rateLimit(limiter, key) {
  if (!limiter) return true; // binding not configured (local dev)
  const { success } = await limiter.limit({ key });
  return success;
}

export async function readJsonBody(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, "TOO_LARGE", "Request too large.");
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v;
  } catch {
    throw new HttpError(400, "BAD_REQUEST", "Request body must be a JSON object.");
  }
}

export const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
