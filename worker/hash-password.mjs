#!/usr/bin/env node
// Creates a USERS entry for the Ledger Worker.
//
//   node worker/hash-password.mjs <username> ["Display Name"] [email]
//
// Prompts for the password (hidden), prints a JSON entry. Combine the entries
// for all users into one JSON object and store it as the USERS secret:
//   npx wrangler secret put USERS
// Options: --iterations N (default 30000, max 100000), --password-stdin
import readline from "node:readline";
import { webcrypto } from "node:crypto";

const MIN_LENGTH = 12;
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const fromStdin = args.includes("--password-stdin");
if (fromStdin) args.splice(args.indexOf("--password-stdin"), 1);
const iterations = parseInt(flag("--iterations") || "30000", 10);
const [username, displayName, email] = args;

if (!username || !/^[a-z0-9._-]{1,64}$/i.test(username)) {
  console.error("Usage: node worker/hash-password.mjs <username> [\"Display Name\"] [email]");
  console.error("Username: letters, digits, dot, dash or underscore (case-insensitive).");
  process.exit(1);
}
if (!(iterations >= 1000 && iterations <= 100000)) {
  console.error("--iterations must be between 1000 and 100000 (Cloudflare Workers limit).");
  process.exit(1);
}

function readHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = true;
    rl._writeToOutput = (s) => {
      if (rl.stdoutMuted && !s.startsWith(prompt)) rl.output.write(s.includes("\n") ? "\n" : "*");
      else rl.output.write(s);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

function readStdinLine() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data.split(/\r?\n/)[0]));
  });
}

let password;
if (fromStdin) {
  password = await readStdinLine();
} else {
  password = await readHidden(`Password for ${username}: `);
  const again = await readHidden("Repeat password: ");
  if (password !== again) {
    console.error("Passwords do not match.");
    process.exit(1);
  }
}
if (password.length < MIN_LENGTH) {
  console.error(`Password must be at least ${MIN_LENGTH} characters. A few random words (e.g. "mango-river-lamp-quiet") work well.`);
  process.exit(1);
}

const salt = webcrypto.getRandomValues(new Uint8Array(16));
const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
const hash = `pbkdf2-sha256$${iterations}$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;

const entry = { [username.toLowerCase()]: { name: displayName || username, email: email || "", hash } };
const json = JSON.stringify(entry);
console.log(fromStdin ? json : `\nAdd this entry to your USERS JSON object:\n\n${json.slice(1, -1)}\n`);
