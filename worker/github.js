// GitHub access for the Ledger Worker: the only module that talks to GitHub.
import { HttpError, utf8ToBase64 } from "./common.js";

export const DATA_PATH_RE = /^data\/(?:settings|templates|customers|connections)\.json$|^data\/invoices\/\d{4}(?:-\d{2})?\.json$/;
// Ledger files uploaded to the wrong place (e.g. the repository root).
const STRAY_DATA_RE = /(?:^|\/)(?:settings|templates|customers)\.json$|(?:^|\/)invoices\/\d{4}(?:-\d{2})?\.json$/;
const REPO_CHECK_MS = 5 * 60 * 1000;
const GITHUB_TIMEOUT_MS = 15000;

export function repoBase(env) {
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

export async function assertPrivateRepo(env) {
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

// All Ledger data files with their current blob SHAs.
export async function listFiles(env) {
  const res = await github(env, `${repoBase(env)}/git/trees/${encodeURIComponent(branchOf(env))}?recursive=1`);
  if (!res.ok) {
    const err = await githubError(res, "list");
    if (err) throw err;
    return [];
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
  return files;
}

// Content is addressed by blob SHA, so it is immutable.
export async function getBlobText(env, sha) {
  const res = await github(env, `${repoBase(env)}/git/blobs/${sha}`, { headers: { Accept: "application/vnd.github.raw+json" } });
  if (!res.ok) throw await githubError(res, "blob");
  return res.text();
}

export function sanitizeMessage(raw) {
  let msg = String(raw || "");
  msg = msg.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim().slice(0, 2000);
  const [subject, ...rest] = msg.split("\n");
  return { subject: subject.trim().slice(0, 120), body: rest.join("\n").trim() };
}

// CONCURRENCY: the write only succeeds if the file's current blob SHA equals
// baseSha (GitHub returns 409 otherwise) — no write can be based on stale data.
export async function putFile(env, user, path, text, baseSha, rawMessage) {
  if (!DATA_PATH_RE.test(path)) throw new HttpError(400, "INVALID_PATH", "That file can't be written.");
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
