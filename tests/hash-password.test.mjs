import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _internal } from "../worker/worker.js";

const WORKER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "worker");
const SCRIPT = path.join(WORKER_DIR, "hash-password.mjs");
// Keep only flags the sandboxed test environment may need (not --test ones).
const NODE_FLAGS = process.execArgv.filter((a) => a.startsWith("--preserve-symlinks"));

function run(args, input, env = process.env) {
  const r = spawnSync(process.execPath, [...NODE_FLAGS, SCRIPT, "--iterations", "1000", ...args], { input, env, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// The one-line USERS value printed by the tool.
const usersLine = (out) => {
  const lines = out.split(/\r?\n/).filter((l) => l.startsWith("{"));
  assert.equal(lines.length, 1, out);
  return lines[0];
};

const PW_A = "plum-harbor-violet-seven";
const PW_B = "another long passphrase";

test("hash-password --password-stdin prints one user's entry as a JSON object", async () => {
  const r = run(["--password-stdin", "Amar", "Amar Singh", "amar@example.com"], `${PW_A}\n`);
  assert.equal(r.code, 0, r.err);
  const users = JSON.parse(r.out);
  assert.deepEqual(Object.keys(users), ["amar"]);
  assert.equal(users.amar.name, "Amar Singh");
  assert.equal(users.amar.email, "amar@example.com");
  assert.ok(await _internal.verifyPassword(PW_A, users.amar.hash));
  assert.equal(run(["--password-stdin", "amar"], "short\n").code, 1);
});

test("hash-password builds the complete USERS list as one line, re-asking invalid answers", async () => {
  const answers = [
    "bad name!", // invalid username → asked again
    "amar",
    "Amar",
    "not-an-email", // invalid email → asked again
    "amar@example.com",
    "short", // too short → asked again
    PW_A,
    "different password", // repeat doesn't match → both asked again
    PW_A,
    PW_A,
    "y", // add another person
    "AMAR", // duplicate (usernames are case-insensitive) → asked again
    "priya",
    "", // display name defaults to the username
    "", // no email
    PW_B,
    PW_B,
    "n", // no more people
    "n", // don't save on Cloudflare
  ];
  const r = run([], `${answers.join("\n")}\n`);
  assert.equal(r.code, 0, r.err + r.out);
  const users = JSON.parse(usersLine(r.out));
  assert.deepEqual(Object.keys(users), ["amar", "priya"]);
  assert.deepEqual({ ...users.amar, hash: "" }, { name: "Amar", email: "amar@example.com", hash: "" });
  assert.deepEqual({ ...users.priya, hash: "" }, { name: "priya", email: "", hash: "" });
  assert.ok(await _internal.verifyPassword(PW_A, users.amar.hash));
  assert.ok(await _internal.verifyPassword(PW_B, users.priya.hash));
  assert.ok(!(await _internal.verifyPassword(PW_A, users.priya.hash)));
  assert.match(r.out, /Use letters, digits/);
  assert.match(r.out, /doesn't look like an email/);
  assert.match(r.out, /At least 12 characters/);
  assert.match(r.out, /passwords don't match/);
  assert.match(r.out, /already in the list/);
  assert.match(r.out, /Not saved\. .*npx wrangler secret put USERS/s);
  assert.ok(!r.out.includes(PW_A) && !r.out.includes(PW_B), "passwords are never printed");
});

test("hash-password prefills the first person from the command line and stops when input ends", () => {
  const r = run(["amar", "Amar", "amar@example.com"], `${PW_A}\n${PW_A}\nn\nn\n`);
  assert.equal(r.code, 0, r.err);
  const users = JSON.parse(usersLine(r.out));
  assert.deepEqual({ ...users.amar, hash: "" }, { name: "Amar", email: "amar@example.com", hash: "" });
  const cut = run([], "amar\nAmar\n");
  assert.equal(cut.code, 1);
  assert.match(cut.err, /Nothing was saved/);
});

test("hash-password saves USERS through Wrangler via stdin, in the worker folder", (t) => {
  // A fake `npx` first on PATH records how it was called.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-fake-npx-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, "called.json");
  const fakeJs = path.join(dir, "fake-npx.cjs");
  fs.writeFileSync(
    fakeJs,
    `const fs = require("fs");
fs.writeFileSync(process.env.FAKE_NPX_RECORD, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), stdin: fs.readFileSync(0, "utf8") }));
process.exit(Number(process.env.FAKE_NPX_EXIT || 0));
`,
  );
  const nodeCmd = [`"${process.execPath}"`, ...NODE_FLAGS, `"${fakeJs}"`].join(" ");
  if (process.platform === "win32") fs.writeFileSync(path.join(dir, "npx.cmd"), `@${nodeCmd} %*\r\n`);
  else fs.writeFileSync(path.join(dir, "npx"), `#!/bin/sh\nexec ${nodeCmd} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, FAKE_NPX_RECORD: record };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  env[pathKey] = `${dir}${path.delimiter}${env[pathKey] || ""}`;
  const input = `amar\nAmar\n\n${PW_A}\n${PW_A}\nn\ny\n`;

  const r = run([], input, env);
  assert.equal(r.code, 0, r.err + r.out);
  const called = JSON.parse(fs.readFileSync(record, "utf8"));
  assert.deepEqual(called.args, ["--yes", "wrangler", "secret", "put", "USERS"]);
  assert.equal(fs.realpathSync(called.cwd).toLowerCase(), fs.realpathSync(WORKER_DIR).toLowerCase());
  assert.equal(called.stdin, usersLine(r.out));
  assert.match(r.out, /Saved\./);

  const failed = run([], input, { ...env, FAKE_NPX_EXIT: "1" });
  assert.equal(failed.code, 1);
  assert.match(failed.out, /Wrangler couldn't save it.*npx wrangler secret put USERS/s);
});
