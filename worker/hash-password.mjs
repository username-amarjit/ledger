#!/usr/bin/env node
// Creates the USERS secret for the Ledger Worker: the emergency admins (usually
// just you), as ONE line of JSON. Everyone else is invited from the app
// (Settings → People) and doesn't belong here.
//
//   node hash-password.mjs              (run in the worker folder)
//
// Asks for each admin's username, name, email and password, prints the USERS
// line and offers to store it on Cloudflare (runs `npx wrangler secret put
// USERS` in this folder). USERS always replaces the whole list, so to add or
// remove an emergency admin or change their password, run this again and
// enter all of them.
//
//   node hash-password.mjs amar "Amar" amar@example.com
//       same, with the first person's details filled in
//   node hash-password.mjs --password-stdin amar ["Amar"] [email]
//       for scripts: reads one password from stdin, prints {"amar":{...}} only
// Options: --iterations N (default 30000, max 100000)
import readline from "node:readline";
import { spawn } from "node:child_process";
import { webcrypto } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_LENGTH = 12;
const USERNAME_RE = /^[a-z0-9._-]{1,64}$/i;
const EMAIL_RE = /^[^\s@"]+@[^\s@"]+$/;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const passwordFromStdin = args.includes("--password-stdin");
if (passwordFromStdin) args.splice(args.indexOf("--password-stdin"), 1);
const iterations = parseInt(flag("--iterations") || "30000", 10);
const [cliUsername, cliName, cliEmail] = args;

function usage(message) {
  if (message) console.error(message);
  console.error('Usage: node hash-password.mjs  [username ["Display Name"] [email]]  [--iterations N]');
  console.error("       node hash-password.mjs --password-stdin <username> [\"Display Name\"] [email]");
  process.exit(1);
}
if (!(iterations >= 1000 && iterations <= 100000)) usage("--iterations must be between 1000 and 100000 (Cloudflare Workers limit).");
if (cliUsername !== undefined && !USERNAME_RE.test(cliUsername)) usage("Username: letters, digits, dot, dash or underscore (case-insensitive).");
if (cliEmail && !EMAIL_RE.test(cliEmail)) usage(`"${cliEmail}" doesn't look like an email address.`);
if (passwordFromStdin && cliUsername === undefined) usage("--password-stdin needs a username.");

// ------------------------------------------------------------ input

const tty = Boolean(process.stdin.isTTY);
let pipedLines = null;

// Without a terminal (scripts, tests) every answer is one line of stdin.
async function pipedLine() {
  if (!pipedLines) {
    let data = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) data += chunk;
    pipedLines = data.split(/\r?\n/);
  }
  if (!pipedLines.length) {
    console.error("\nInput ended before every question was answered. Nothing was saved.");
    process.exit(1);
  }
  return pipedLines.shift();
}

async function ask(question, { hidden = false } = {}) {
  if (!tty) {
    process.stdout.write(question);
    const answer = await pipedLine();
    process.stdout.write("\n");
    return hidden ? answer : answer.trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 });
  if (hidden) {
    // SECURITY: show "*" for every typed character. Readline also redraws the
    // whole line (prompt + text) after Backspace and similar keys, so mask
    // that too rather than only single keystrokes.
    rl._writeToOutput = (s) => {
      if (s.startsWith(question)) s = question + "*".repeat([...s.slice(question.length)].length);
      else if (!/^[\r\n]+$/.test(s)) s = "*".repeat([...s].length);
      rl.output.write(s);
    };
  }
  rl.on("SIGINT", () => {
    rl.close();
    process.stdout.write("\nCancelled. Nothing was saved.\n");
    process.exit(130);
  });
  try {
    const answer = await new Promise((resolve) => rl.question(question, resolve));
    return hidden ? answer : answer.trim();
  } finally {
    rl.close();
  }
}

// Asks until check(answer) returns "" (valid); otherwise shows the problem.
async function askValid(question, check, options) {
  for (;;) {
    const answer = await ask(question, options);
    const problem = check(answer);
    if (!problem) return answer;
    console.log(`    ${problem}`);
  }
}

async function askYesNo(question, defaultYes) {
  for (;;) {
    const a = (await ask(question)).toLowerCase();
    if (!a) return defaultYes;
    if (a === "y" || a === "yes") return true;
    if (a === "n" || a === "no") return false;
  }
}

// ------------------------------------------------------------ hashing

// Format read by worker.js: pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>
async function hashPassword(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
  return `pbkdf2-sha256$${iterations}$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

const tooShort = (p) => (p.length < MIN_LENGTH ? `At least ${MIN_LENGTH} characters, please. A few random words (e.g. "mango-river-lamp-quiet") work well.` : "");

// ------------------------------------------------------------ scripted mode

if (passwordFromStdin) {
  const password = await pipedLine();
  if (tooShort(password)) usage(tooShort(password));
  const entry = { [cliUsername.toLowerCase()]: { name: cliName || cliUsername, email: cliEmail || "", hash: await hashPassword(password) } };
  console.log(JSON.stringify(entry));
  process.exit(0);
}

// ------------------------------------------------------------ interactive mode

console.log("Ledger emergency admins (the USERS secret)");
console.log("Enter yourself (and any other emergency admin). USERS always holds the complete list of them.");
console.log("Everyone else is invited from the app: Settings → People → Invite someone.");

const users = {};
for (let n = 1; ; n++) {
  console.log(`\nPerson ${n}`);
  const prefilled = n === 1 && cliUsername !== undefined;
  const username = prefilled
    ? cliUsername.toLowerCase()
    : (
        await askValid("  Username (used to sign in): ", (v) =>
          !USERNAME_RE.test(v) ? "Use letters, digits, dot, dash or underscore." : users[v.toLowerCase()] ? "That username is already in the list." : "",
        )
      ).toLowerCase();
  const name = prefilled ? cliName || username : (await ask(`  Display name [${username}]: `)) || username;
  const email = prefilled
    ? cliEmail || ""
    : await askValid("  Email (optional, shown as the Git commit author): ", (v) => (v && !EMAIL_RE.test(v) ? "That doesn't look like an email address." : ""));
  if (prefilled) console.log(`  Username: ${username}   Name: ${name}${email ? `   Email: ${email}` : ""}`);

  let password;
  for (;;) {
    password = await askValid(`  Password for ${username}: `, tooShort, { hidden: true });
    if ((await ask("  Repeat the password: ", { hidden: true })) === password) break;
    console.log("    The passwords don't match. Try again.");
  }
  users[username] = { name, email, hash: await hashPassword(password) };
  if (!(await askYesNo("\nAdd another emergency admin? [y/N]: ", false))) break;
}

const line = JSON.stringify(users);
const count = Object.keys(users).length;
console.log(`\nUSERS for ${count} ${count === 1 ? "person" : "people"} (${Object.keys(users).join(", ")}): one line, copy all of it if you save it yourself.\n`);
console.log(line);
console.log("\nThe hashes aren't passwords, but keep this line private.");

const manualHelp = "In the worker folder run:  npx wrangler secret put USERS\nand when it asks for the value, paste the whole line above and press Enter.";

// In a terminal the default is to save; scripts must answer "y" explicitly.
if (!(await askYesNo(`\nSave it as the USERS secret on Cloudflare now? [${tty ? "Y/n" : "y/N"}]: `, tty))) {
  console.log(`\nNot saved. ${manualHelp}`);
  process.exit(0);
}

const workerDir = path.dirname(fileURLToPath(import.meta.url));
console.log(`\nRunning "npx wrangler secret put USERS" in ${workerDir}\n`);
const exitCode = await new Promise((resolve) => {
  // A fixed command with no user input; the shell is needed to find npx on
  // Windows. The value goes in on stdin (Wrangler reads it from there when
  // stdin isn't a terminal), so it never appears in a command line.
  const child = spawn("npx --yes wrangler secret put USERS", { cwd: workerDir, shell: true, stdio: ["pipe", "inherit", "inherit"] });
  child.on("error", () => resolve(-1));
  child.on("close", (code) => resolve(code));
  child.stdin.on("error", () => {});
  child.stdin.end(line);
});
if (exitCode === 0) {
  console.log("\nSaved. Sign-in uses the new list right away; the admins listed sign in again with the password entered here. People invited from the app aren't affected.");
} else {
  console.log(`\nWrangler couldn't save it (see the message above). Fix that (for example run "npx wrangler login"), then:\n${manualHelp}`);
  process.exit(1);
}
