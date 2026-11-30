// In-memory mock of the parts of the GitHub REST API that the Ledger Worker
// uses. Used by the automated tests and by tools/dev.mjs for fully local
// development. Mirrors the semantics that matter:
//   - blob SHAs are real git blob SHA-1s
//   - PUT /contents with a stale `sha` → 409; missing `sha` for an existing file → 422
//   - empty repository → trees endpoint returns 409
//   - GET /repos/{owner}/{repo} reports the repository's visibility
//   - optional failure injection (5xx, rate limits, bad token)
// When `dir` is given, the repository is persisted as plain files plus a
// commit log, so a developer can inspect what the app wrote.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const MOCK_GITHUB_BASE = "https://mock-github.test";

function gitBlobSha(bytes) {
  return crypto.createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export function createMockGitHub({ token = "test-token", owner = "acme", repo = "ledger-data", branch = "main", dir = null, isPrivate = true } = {}) {
  const blobs = new Map(); // sha -> Buffer (all versions ever written)
  const files = new Map(); // path -> sha (current tree)
  const commits = []; // newest last
  const failures = [];
  const requests = [];

  function writeFile(p, bytes, message, author) {
    const sha = gitBlobSha(bytes);
    blobs.set(sha, Buffer.from(bytes));
    files.set(p, sha);
    const commit = { sha: crypto.randomBytes(20).toString("hex"), message, author, path: p, blobSha: sha, date: new Date().toISOString() };
    commits.push(commit);
    if (dir) {
      const target = path.join(dir, ...p.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      fs.appendFileSync(path.join(dir, ".commits.log"), `${JSON.stringify(commit)}\n`);
    }
    return { sha, commit };
  }

  if (dir && fs.existsSync(path.join(dir, "data"))) {
    const walk = (d) =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(path.join(dir, "data")).filter((f) => f.endsWith(".json"))) {
      const rel = path.relative(dir, f).split(path.sep).join("/");
      const bytes = fs.readFileSync(f);
      const sha = gitBlobSha(bytes);
      blobs.set(sha, bytes);
      files.set(rel, sha);
    }
    if (files.size) commits.push({ sha: crypto.randomBytes(20).toString("hex"), message: "Existing files", path: null, date: new Date().toISOString() });
  }

  async function handle(input, init) {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requests.push({ method: request.method, path: url.pathname });

    const failIdx = failures.findIndex((f) => (!f.method || f.method === request.method) && url.pathname.includes(f.pathIncludes || ""));
    if (failIdx !== -1) {
      const f = failures[failIdx];
      if (--f.times <= 0) failures.splice(failIdx, 1);
      if (f.networkError) throw new TypeError("fetch failed");
      return jsonResponse(f.status, f.body || { message: "Injected failure" }, f.headers || {});
    }

    if (request.headers.get("Authorization") !== `Bearer ${token}`) return jsonResponse(401, { message: "Bad credentials" });
    const prefix = `/repos/${owner}/${repo}`;
    if (request.method === "GET" && url.pathname === prefix) {
      return jsonResponse(200, { full_name: `${owner}/${repo}`, private: isPrivate, visibility: isPrivate ? "private" : "public", default_branch: branch });
    }
    if (!url.pathname.startsWith(`${prefix}/`)) return jsonResponse(404, { message: "Not Found" });
    const rest = url.pathname.slice(prefix.length);

    let m;
    if (request.method === "GET" && (m = /^\/git\/trees\/([^/]+)$/.exec(rest))) {
      if (!commits.length) return jsonResponse(409, { message: "Git Repository is empty." });
      if (decodeURIComponent(m[1]) !== branch) return jsonResponse(404, { message: "Not Found" });
      const tree = [...files.entries()].map(([p, sha]) => ({ path: p, mode: "100644", type: "blob", sha, size: blobs.get(sha).length }));
      return jsonResponse(200, { sha: "tree", tree, truncated: false });
    }
    if (request.method === "GET" && (m = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(rest))) {
      const bytes = blobs.get(m[1]);
      if (!bytes) return jsonResponse(404, { message: "Not Found" });
      if ((request.headers.get("Accept") || "").includes("raw")) return new Response(bytes, { status: 200 });
      return jsonResponse(200, { sha: m[1], size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    }
    if (request.method === "PUT" && (m = /^\/contents\/(.+)$/.exec(rest))) {
      const p = m[1].split("/").map(decodeURIComponent).join("/");
      const body = await request.json();
      if (body.branch && body.branch !== branch) return jsonResponse(404, { message: "Branch not found" });
      const current = files.get(p);
      if (current && !body.sha) return jsonResponse(422, { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' });
      if (body.sha && body.sha !== current) return jsonResponse(409, { message: `${p} does not match ${body.sha}` });
      if (!body.message) return jsonResponse(422, { message: "message is required" });
      const bytes = Buffer.from(body.content || "", "base64");
      const { sha, commit } = writeFile(p, bytes, body.message, body.author || null);
      return jsonResponse(current ? 200 : 201, {
        content: { path: p, sha },
        commit: { sha: commit.sha, html_url: `https://github.com/${owner}/${repo}/commit/${commit.sha}` },
      });
    }
    return jsonResponse(404, { message: "Not Found" });
  }

  return {
    base: MOCK_GITHUB_BASE,
    token,
    owner,
    repo,
    branch,
    files,
    blobs,
    commits,
    requests,
    fetch: handle,
    seed(p, text, message = `Seed ${p}`) {
      return writeFile(p, Buffer.from(text), message, { name: "seed", email: "seed@ledger.invalid" });
    },
    read(p) {
      const sha = files.get(p);
      return sha ? blobs.get(sha).toString("utf8") : null;
    },
    // Queue a failure for the next matching request(s).
    failNext(spec) {
      failures.push({ times: 1, ...spec });
    },
    setPrivate(value) {
      isPrivate = Boolean(value);
    },
  };
}

// Routes fetch() calls for MOCK_GITHUB_BASE to the mock; everything else goes
// to the real fetch. Returns a function that restores the original.
export function installMockFetch(mock) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.startsWith(MOCK_GITHUB_BASE) ? mock.fetch(input, init) : realFetch(input, init);
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

// Minimal Workers KV + rate-limiter stand-ins for tests and local dev.
export function createMemoryKV() {
  const map = new Map();
  return {
    map,
    async get(key, type) {
      const e = map.get(key);
      if (!e || (e.exp && Date.now() > e.exp)) return null;
      return type === "json" ? JSON.parse(e.value) : e.value;
    },
    async put(key, value, opts = {}) {
      map.set(key, { value, exp: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0 });
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

export function createMemoryRateLimiter(limit, periodSeconds = 60) {
  const hits = new Map();
  return {
    async limit({ key }) {
      const now = Date.now();
      const arr = (hits.get(key) || []).filter((t) => now - t < periodSeconds * 1000);
      arr.push(now);
      hits.set(key, arr);
      return { success: arr.length <= limit };
    },
  };
}
