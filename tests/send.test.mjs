import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker, { _internal } from "../worker/worker.js";
import * as M from "../js/model.js";
import { createMockGitHub, installMockFetch, createMemoryKV, createMemoryRateLimiter, MOCK_GITHUB_BASE } from "../tools/mock-github.mjs";
import { createFakeSmtp } from "../tools/fake-smtp.mjs";

const ORIGIN = "https://amar.github.io";
const FY = "data/invoices/2026-27.json";
const GMAIL = "premnath.invoices@gmail.com";
const APP_PW = "abcd efgh ijkl mnop";
const PDF = Buffer.from("%PDF-1.4\n% Ledger test PDF\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n").toString("base64");

async function makeHash(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
  return `pbkdf2-sha256$1000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

async function setup({ dailyLimit } = {}) {
  const gh = createMockGitHub();
  const restore = installMockFetch(gh);
  const smtp = createFakeSmtp({ accounts: { [GMAIL]: "abcdefghijklmnop" }, rejectRecipients: ["nobody@example.com"] });
  const env = {
    GITHUB_TOKEN: gh.token, GITHUB_OWNER: gh.owner, GITHUB_REPO: gh.repo, GITHUB_BRANCH: "main", GITHUB_API: MOCK_GITHUB_BASE,
    ALLOWED_ORIGINS: ORIGIN,
    USERS: JSON.stringify({ amar: { name: "Amar", email: "amar@example.com", hash: await makeHash("correct horse battery") } }),
    SESSIONS: createMemoryKV(),
    LOGIN_LIMITER: createMemoryRateLimiter(100),
    REQUIRE_ADMIN_MFA: "false",
    DATA_KEY: Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    SMTP_CONNECT: smtp.connect,
    ...(dailyLimit ? { EMAIL_DAILY_LIMIT: String(dailyLimit) } : {}),
  };
  const call = async (method, path, { body, token } = {}) => {
    const h = { Origin: ORIGIN };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };
  const admin = (await call("POST", "/api/login", { body: { username: "amar", password: "correct horse battery" } })).json.token;
  const op = (token, o, path) => call("POST", "/api/op", { token, body: { op: o, path } });
  // A template, an invoice and a Gmail connection with its app password.
  await op(admin, { type: "template.save", record: { id: "tpl_pn", label: "PREMNATH", business: { name: "PREMNATH" }, currency: "₹", numbering: { prefix: "" }, customFields: [], layout: "<p>x</p>" }, baseVersion: null });
  const inv = await op(admin, { type: "invoice.save", record: { id: "inv_1", number: "339", templateId: "tpl_pn", customerId: null, date: "2026-11-30", client: { name: "S.E.W Pvt. Ltd." }, items: [{ code: "", name: "Areca palm", qty: 1, rate: 850, tax: 0 }], customValues: {}, notes: "" }, baseVersion: null });
  assert.equal(inv.status, 200, inv.text);
  const conn = await op(admin, { type: "connection.save", record: { id: "con_gmail", type: "email", name: "PREMNATH Gmail", email: { address: GMAIL, fromName: "PREMNATH", replyTo: "" } }, baseVersion: null });
  assert.equal(conn.status, 200, conn.text);
  const secret = await call("POST", "/api/connections/secret", { token: admin, body: { id: "con_gmail", secret: APP_PW } });
  assert.equal(secret.status, 200, secret.text);
  const sendBody = (extra = {}) => ({ path: FY, invoiceId: "inv_1", connectionId: "con_gmail", to: ["accounts@sew.example"], cc: ["boss@sew.example"], subject: "Invoice 339 from PREMNATH", text: "Dear S.E.W,\n.\nPlease find attached.", pdf: PDF, fileName: "Invoice-339", ...extra });
  return { gh, env, smtp, call, op, admin, sendBody, restore };
}

const mimePart = (data, type) => {
  const i = data.indexOf(`Content-Type: ${type}`);
  const body = data.slice(data.indexOf("\r\n\r\n", i) + 4);
  return Buffer.from(body.slice(0, body.indexOf("\r\n--")).replace(/\r\n/g, ""), "base64");
};

test("MIME message: headers encoded, no header injection, attachment wrapped", () => {
  const bigPdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3000, 65)]).toString("base64");
  const msg = _internal.buildMessage({
    from: GMAIL,
    fromName: "PREMNATH \r\nBcc: victim@example.com",
    to: ["a@example.com"],
    cc: ["b@example.com"],
    subject: "Invoice 339 — ₹850\r\nBcc: evil@example.com",
    text: "Hello\n.\nBye",
    pdfBase64: bigPdf,
    fileName: "../Invoice 339",
    date: new Date("2026-11-30T06:00:00Z"),
    messageId: "fixed",
  });
  const [head] = msg.split("\r\n\r\n");
  assert.ok(!/^Bcc:/im.test(head), "no injected Bcc header");
  assert.match(head, /^From: "PREMNATH Bcc: victim@example.com" <premnath\.invoices@gmail\.com>$/m);
  assert.match(head, /^Subject: =\?UTF-8\?B\?/m);
  const subject = head.match(/^Subject: ([\s\S]*?)\r\n(?=\S)/m)[1].split("\r\n ").map((w) => Buffer.from(w.replace(/^=\?UTF-8\?B\?|\?=$/g, ""), "base64").toString("utf8")).join("");
  assert.equal(subject, "Invoice 339 — ₹850 Bcc: evil@example.com");
  assert.match(head, /^Date: Mon, 30 Nov 2026 06:00:00 \+0000$/m);
  assert.match(msg, /filename="Invoice-339\.pdf"/);
  for (const line of msg.split("\r\n")) assert.ok(line.length <= 998, "SMTP line limit");
  assert.equal(mimePart(msg, "text/plain").toString("utf8"), "Hello\r\n.\r\nBye");
  assert.equal(mimePart(msg, "application/pdf").toString("base64"), bigPdf);
  assert.ok(msg.split("\r\n").filter((l) => /^[A-Za-z0-9+/=]{76}$/.test(l)).length > 40, "base64 wrapped at 76 characters");
  assert.throws(() => _internal.buildMessage({ from: GMAIL, to: ["not an address"], subject: "x", text: "" }), /valid email/);

  // Long headers are folded under 78 characters and unfold to the original.
  const many = Array.from({ length: 10 }, (_, i) => `accounts.department.${i}@some-long-company-name.example`);
  const long = _internal.buildMessage({ from: GMAIL, to: many, cc: many.slice(0, 3), subject: `Invoice 339 from PREMNATH ${"for the period ending 30/11/2026 ".repeat(4)}`.trim(), text: "x" });
  const [longHead] = long.split("\r\n\r\n");
  for (const line of longHead.split("\r\n")) assert.ok(line.length <= 78, `header line too long: ${line}`);
  const unfolded = longHead.replace(/\r\n(?=[ \t])/g, "");
  assert.match(unfolded, new RegExp(`^To: ${many.map((a) => `<${a.replace(/\./g, "\\.")}>`).join(", ")}$`, "m"));
  assert.match(unfolded, /^Subject: Invoice 339 from PREMNATH for the period ending 30\/11\/2026 for the period .* 30\/11\/2026$/m);
  assert.match(unfolded, /^Content-Type: multipart\/mixed; boundary="ledger-[0-9a-f-]+"$/m);
});

test("connections: app password encrypted in KV, never in Git or responses; record fields whitelisted", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const doc = await s.call("GET", `/api/doc?path=${encodeURIComponent(M.PATHS.connections)}`, { token: s.admin });
  assert.equal(doc.json.doc.connections[0].secretSet, true);
  const gitFile = s.gh.read(M.PATHS.connections);
  assert.ok(!gitFile.includes("abcd") && !gitFile.includes("secretSet"));
  const kv = JSON.stringify([...s.env.SESSIONS.map.values()].map((v) => v.value));
  assert.ok(!kv.includes("abcdefghijklmnop") && !kv.includes(APP_PW), "encrypted at rest");
  assert.equal(s.gh.commits.find((c) => c.message.startsWith("Add email connection")).message.split("\n")[0], "Add email connection PREMNATH Gmail");
  // Smuggled fields are dropped.
  const sneaky = await s.op(s.admin, { type: "connection.save", record: { id: "con_x", type: "email", name: "X", email: { address: "x@example.com" }, password: "hunter22", secret: "s3cret", secretSet: true }, baseVersion: null });
  assert.equal(sneaky.status, 200, sneaky.text);
  assert.deepEqual(sneaky.json.doc.connections.map((c) => [c.id, c.secretSet]), [["con_gmail", true], ["con_x", false]], "save responses report stored passwords too");
  assert.ok(!s.gh.read(M.PATHS.connections).includes("hunter22") && !s.gh.read(M.PATHS.connections).includes("s3cret"));
  assert.equal((await s.op(s.admin, { type: "connection.save", record: { id: "con_bad", type: "email", name: "Bad", email: { address: "nope" } }, baseVersion: null })).json.error, "VALIDATION");
  // Deleting a connection deletes its password.
  assert.equal((await s.op(s.admin, { type: "connection.delete", id: "con_gmail", baseVersion: 1 })).status, 200);
  assert.equal(await s.env.SESSIONS.get("conn-secret:con_gmail"), null);
});

test("send an invoice by email: SMTP over TLS, PDF attached, logged as a commit without changing the invoice version", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const before = JSON.parse(s.gh.read(FY)).invoices[0];
  const r = await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody() });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.logged, true);
  const session = s.smtp.sessions.at(-1);
  assert.deepEqual(session.address, { hostname: "smtp.gmail.com", port: 465 });
  assert.equal(session.options.secureTransport, "on");
  assert.deepEqual(session.commands.slice(0, 3), ["EHLO ledger.invalid", "AUTH ***", `MAIL FROM:<${GMAIL}>`]);
  const m = s.smtp.messages.at(-1);
  assert.equal(m.user, GMAIL, "signed in with the app password (spaces removed)");
  assert.deepEqual(m.to, ["accounts@sew.example", "boss@sew.example"]);
  assert.match(m.data, /^To: <accounts@sew\.example>$/m);
  assert.match(m.data, /^Cc: <boss@sew\.example>$/m);
  assert.equal(mimePart(m.data, "application/pdf").toString("base64"), PDF);
  assert.equal(mimePart(m.data, "text/plain").toString("utf8"), "Dear S.E.W,\r\n.\r\nPlease find attached.");
  const after = JSON.parse(s.gh.read(FY)).invoices[0];
  assert.equal(after.version, before.version, "sending doesn't conflict with someone editing the invoice");
  assert.deepEqual(after.sends.map((x) => [x.channel, x.by, x.to, x.cc, x.connection.name]), [["email", "amar", ["accounts@sew.example"], ["boss@sew.example"], "PREMNATH Gmail"]]);
  const commit = s.gh.commits.at(-1).message;
  assert.match(commit, /^Email invoice 339 to accounts@sew\.example\n\nVia: PREMNATH Gmail \(premnath\.invoices@gmail\.com\)\nCC: boss@sew\.example\nSubject: Invoice 339 from PREMNATH/);
  assert.ok(!commit.includes("abcd"), "no password in the commit");
  // Editing the invoice afterwards keeps the log.
  const edited = await s.op(s.admin, { type: "invoice.save", record: { ...after, notes: "edited", sends: [] }, baseVersion: after.version }, FY);
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.json.record.sends.length, 1, "the send log is server-managed");
});

test("sending refuses bad input, bad PDFs, unknown connections and missing passwords; nothing is sent", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const send = async (extra) => (await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody(extra) })).json;
  assert.equal((await send({ to: ["not-an-email"] })).error, "BAD_ADDRESS");
  assert.equal((await send({ to: [] })).error, "VALIDATION");
  assert.equal((await send({ to: Array.from({ length: 11 }, (_, i) => `p${i}@x.example`) })).error, "VALIDATION");
  assert.equal((await send({ pdf: Buffer.from("<html>not a pdf</html>").toString("base64") })).error, "VALIDATION");
  assert.equal((await send({ pdf: "%%%" })).error, "VALIDATION");
  assert.equal((await send({ connectionId: "con_missing" })).error, "NOT_FOUND");
  assert.equal((await send({ invoiceId: "inv_missing" })).error, "NOT_FOUND");
  await s.op(s.admin, { type: "connection.save", record: { id: "con_nopw", type: "email", name: "No password", email: { address: "other@gmail.com" } }, baseVersion: null });
  assert.equal((await send({ connectionId: "con_nopw" })).error, "NO_PASSWORD");
  assert.equal(s.smtp.messages.length, 0);
  assert.ok(!JSON.parse(s.gh.read(FY)).invoices[0].sends, "nothing logged");
});

test("mail server errors are explained: wrong app password, refused recipient", async (t) => {
  const s = await setup();
  t.after(s.restore);
  await s.call("POST", "/api/connections/secret", { token: s.admin, body: { id: "con_gmail", secret: "wrongwrongwrong1" } });
  const auth = await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody() });
  assert.equal(auth.json.error, "SMTP_AUTH");
  assert.match(auth.json.message, /app password/);
  assert.ok(!auth.text.includes("wrongwrong"), "the password never appears in errors");
  await s.call("POST", "/api/connections/secret", { token: s.admin, body: { id: "con_gmail", secret: APP_PW } });
  const rcpt = await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody({ to: ["nobody@example.com"] }) });
  assert.equal(rcpt.json.error, "SMTP_RECIPIENT");
  assert.equal(s.smtp.messages.length, 0);
});

test("daily email limit per person", async (t) => {
  const s = await setup({ dailyLimit: 1 });
  t.after(s.restore);
  assert.equal((await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody() })).status, 200);
  const again = await s.call("POST", "/api/send/email", { token: s.admin, body: s.sendBody() });
  assert.equal(again.status, 429);
  assert.equal(again.json.error, "SEND_LIMIT");
});

test("sharing: users send through a shared connection (use only) but can't see its password or change it", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const created = await s.call("POST", "/api/users/create", { token: s.admin, body: { id: "priya", name: "Priya", email: "priya@example.com" } });
  const priya = (await s.call("POST", "/api/invite/accept", { body: { token: created.json.invite.token, password: "priya long passphrase" } })).json.token;
  // Nothing shared yet.
  assert.deepEqual((await s.call("GET", `/api/doc?path=${encodeURIComponent(M.PATHS.connections)}`, { token: priya })).json.doc.connections, []);
  assert.equal((await s.call("POST", "/api/send/email", { token: priya, body: s.sendBody() })).json.error, "NOT_FOUND", "the invoice isn't hers");
  await s.op(s.admin, { type: "share", kind: "connection", id: "con_gmail", sharedWith: ["priya"] });
  await s.op(s.admin, { type: "share", kind: "invoice", id: "inv_1", sharedWith: ["priya"] }, FY);
  assert.equal(s.gh.commits.find((c) => c.message.startsWith("Share connection")).message.split("\n")[0], "Share connection PREMNATH Gmail with Priya");
  const visible = (await s.call("GET", `/api/doc?path=${encodeURIComponent(M.PATHS.connections)}`, { token: priya })).json.doc.connections;
  assert.deepEqual(visible.map((c) => [c.id, c.secretSet]), [["con_gmail", true]]);
  assert.ok(!JSON.stringify(visible).includes("abcd"));
  const sent = await s.call("POST", "/api/send/email", { token: priya, body: s.sendBody() });
  assert.equal(sent.status, 200, sent.text);
  assert.match(s.gh.commits.at(-1).message, /Saved by: Priya \(via Ledger\)$/);
  assert.equal((await s.call("POST", "/api/connections/secret", { token: priya, body: { id: "con_gmail", secret: "attackerpassword" } })).status, 403);
  assert.equal((await s.op(priya, { type: "connection.save", record: { id: "con_gmail", type: "email", name: "Mine", email: { address: "evil@example.com" } }, baseVersion: 1 })).status, 403);
  assert.equal((await s.op(priya, { type: "connection.delete", id: "con_gmail", baseVersion: 1 })).status, 403);
  // Her own connection is hers to manage.
  const own = await s.op(priya, { type: "connection.save", record: { id: "con_priya", type: "email", name: "Priya Gmail", email: { address: "priya.sends@gmail.com" } }, baseVersion: null });
  assert.equal(own.json.record.ownerId, "priya");
  assert.equal((await s.call("POST", "/api/connections/secret", { token: priya, body: { id: "con_priya", secret: "her own app password" } })).status, 200);
});

test("test email and WhatsApp send log", async (t) => {
  const s = await setup();
  t.after(s.restore);
  const testMail = await s.call("POST", "/api/connections/test", { token: s.admin, body: { id: "con_gmail", to: "amar@example.com" } });
  assert.equal(testMail.status, 200, testMail.text);
  assert.deepEqual(s.smtp.messages.at(-1).to, ["amar@example.com"]);
  assert.ok(!s.smtp.messages.at(-1).data.includes("application/pdf"));
  const wa = await s.call("POST", "/api/send/log", { token: s.admin, body: { path: FY, invoiceId: "inv_1", channel: "whatsapp", to: "98765 43210" } });
  assert.equal(wa.status, 200, wa.text);
  assert.equal(s.gh.commits.at(-1).message.split("\n")[0], "Share invoice 339 on WhatsApp with +919876543210");
  assert.deepEqual(JSON.parse(s.gh.read(FY)).invoices[0].sends.map((x) => [x.channel, x.to]), [["whatsapp", ["+919876543210"]]]);
});

test("model: email lists, phone numbers, customer contacts, send defaults", () => {
  assert.deepEqual(M.parseEmailList("a@x.com, b@y.co.in; bad,  c@z.org"), { ok: ["a@x.com", "b@y.co.in", "c@z.org"], bad: ["bad"] });
  assert.equal(M.normalizePhone("98765 43210"), "919876543210");
  assert.equal(M.normalizePhone("+91-98765-43210"), "919876543210");
  assert.equal(M.normalizePhone("+1 (415) 555-0100"), "14155550100");
  assert.equal(M.normalizePhone("12345"), "");
  assert.deepEqual(M.validateCustomer({ name: "A", sendTo: "a@x.com, nope", whatsapp: "123" }), ['invoice email "nope" doesn\'t look right', "WhatsApp number should be like +91 98765 43210"]);
  const d = M.sendDefaults({ send: { emailConnectionId: "con_1", emailSubject: "Bill {{ invoice.number }}" } }, { email: "main@x.com", sendTo: "", sendCc: "cc@x.com", whatsapp: "+91 98765 43210" }, {});
  assert.deepEqual([d.emailConnectionId, d.emailTo, d.emailCc, d.emailSubject, d.whatsappTo], ["con_1", ["main@x.com"], ["cc@x.com"], "Bill {{ invoice.number }}", "+91 98765 43210"]);
  assert.equal(M.sendDefaults(null, null, { client: { email: "c@x.com" } }).emailBody, M.DEFAULT_SEND.emailBody);
});
