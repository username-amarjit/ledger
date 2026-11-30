// Sending invoices for the Ledger Worker: mailbox passwords for email
// connections, sending an invoice by email, test emails, and the send log.
//
// SECURITY
//  - Mailbox passwords are encrypted (DATA_KEY) in KV, keyed by connection,
//    write-only: no endpoint ever returns them.
//  - Only people who can see an invoice and a connection can send that invoice
//    through that connection (shared = use only; the owner/admin edits it).
//  - Recipients are validated (max 10), the attachment must be a PDF (max
//    8 MB), and each person can send at most EMAIL_DAILY_LIMIT emails a day.
//  - The PDF only passes through: it is never stored.
import * as M from "../js/model.js";
import { HttpError, readJsonBody, str, requireKV, sealSecret, openSecret, enc } from "./common.js";
import { loadDoc, recordSend } from "./data.js";
import { legacyOwner } from "./auth.js";
import { buildMessage, smtpSend } from "./mail.js";

const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_RECIPIENTS = 10;
const dec = new TextDecoder();

async function getConnection(env, user, id, { edit = false } = {}) {
  const owner = legacyOwner(env);
  const { doc } = await loadDoc(env, M.PATHS.connections);
  const c = doc.connections.find((x) => x.id === str(id, 100));
  if (!c || !M.canSee(user, c, owner)) throw new HttpError(404, "NOT_FOUND", "That connection isn't available to you.");
  if (edit && !M.canEdit(user, c, owner)) throw new HttpError(403, "FORBIDDEN", "This connection was shared with you to use only.");
  return c;
}

async function mailboxPassword(env, c) {
  const sealed = await requireKV(env).get(`conn-secret:${c.id}`);
  if (!sealed) throw new HttpError(400, "NO_PASSWORD", `No app password is saved for “${c.name}”. Add it in Settings → Connections.`);
  return dec.decode(await openSecret(env, sealed, `conn:${c.id}`));
}

function addresses(value, label) {
  const list = Array.isArray(value) ? value : String(value || "").split(/[,;\s]+/);
  const out = [...new Set(list.map((a) => str(a, 200).toLowerCase()).filter(Boolean))];
  const bad = out.find((a) => !M.EMAIL_RE.test(a));
  if (bad) throw new HttpError(400, "BAD_ADDRESS", `${label}: "${bad}" isn't a valid email address.`);
  return out;
}

const today = () => new Date().toISOString().slice(0, 10);
async function checkDailyLimit(env, user) {
  const limit = parseInt(env.EMAIL_DAILY_LIMIT || "100", 10);
  const key = `sendcount:${user.id}:${today()}`;
  const n = parseInt((await requireKV(env).get(key)) || "0", 10);
  if (n >= limit) throw new HttpError(429, "SEND_LIMIT", `You've sent ${limit} emails today, Ledger's daily limit. Try again tomorrow.`);
  return async () => requireKV(env).put(key, String(n + 1), { expirationTtl: 2 * 86400 });
}

// ------------------------------------------------------------ connections

export async function handleConnectionSecret(request, env, user) {
  const body = await readJsonBody(request, 4096);
  const c = await getConnection(env, user, body.id, { edit: true });
  if (c.type !== "email") throw new HttpError(400, "VALIDATION", "Only email connections have a password.");
  // Gmail shows app passwords in groups ("abcd efgh ijkl mnop"); spaces don't count.
  const secret = String(body.secret || "").replace(/\s+/g, "");
  if (secret.length < 8 || secret.length > 200) throw new HttpError(400, "VALIDATION", "Paste the app password (16 letters for Gmail).");
  await requireKV(env).put(`conn-secret:${c.id}`, await sealSecret(env, enc.encode(secret), `conn:${c.id}`));
  return { ok: true };
}

export async function handleTestEmail(request, env, user, connect) {
  const body = await readJsonBody(request, 4096);
  const c = await getConnection(env, user, body.id);
  if (c.type !== "email") throw new HttpError(400, "VALIDATION", "Only email connections can send a test email.");
  const to = addresses(body.to || user.email || c.email.address, "To");
  const done = await checkDailyLimit(env, user);
  const message = buildMessage({
    from: c.email.address,
    fromName: c.email.fromName,
    to,
    replyTo: c.email.replyTo,
    subject: "Ledger test email",
    text: `This is a test from Ledger, sent by ${user.name} through the “${c.name}” connection. If you can read this, sending invoices from ${c.email.address} works.`,
  });
  await smtpSend({ connect, username: c.email.address, password: await mailboxPassword(env, c), from: c.email.address, recipients: to, message });
  await done();
  return { sent: true, to };
}

// ------------------------------------------------------------ sending invoices

async function visibleInvoice(env, user, body) {
  const path = str(body.path, 100);
  if (!M.INVOICE_PATH_RE.test(path)) throw new HttpError(400, "INVALID_PATH", "Unknown invoice file.");
  const { doc } = await loadDoc(env, path);
  const inv = doc.invoices.find((i) => i.id === str(body.invoiceId, 100));
  if (!inv || !M.canSee(user, inv, legacyOwner(env))) throw new HttpError(404, "NOT_FOUND", "That invoice isn't available.");
  if (inv.deletedAt) throw new HttpError(400, "VALIDATION", "Restore this invoice before sending it.");
  return { path, inv };
}

function pdfPayload(b64) {
  const s = String(b64 || "");
  if (!s || s.length > Math.ceil((MAX_PDF_BYTES * 4) / 3) + 4) throw new HttpError(413, "TOO_LARGE", "The PDF is missing or larger than 8 MB.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new HttpError(400, "VALIDATION", "The PDF data is damaged.");
  if (atob(s.slice(0, 8)).slice(0, 5) !== "%PDF-") throw new HttpError(400, "VALIDATION", "The attachment isn't a PDF.");
  return s;
}

export async function handleSendEmail(request, env, user, connect) {
  const body = await readJsonBody(request, 12 * 1024 * 1024);
  const { path, inv } = await visibleInvoice(env, user, body);
  const c = await getConnection(env, user, body.connectionId);
  if (c.type !== "email") throw new HttpError(400, "VALIDATION", "Pick an email connection.");
  const to = addresses(body.to, "To");
  const cc = addresses(body.cc, "CC").filter((a) => !to.includes(a));
  if (!to.length) throw new HttpError(400, "VALIDATION", "Add at least one recipient.");
  if (to.length + cc.length > MAX_RECIPIENTS) throw new HttpError(400, "VALIDATION", `At most ${MAX_RECIPIENTS} recipients per email.`);
  const subject = str(String(body.subject || "").replace(/[\r\n]+/g, " "), 200) || `Invoice ${inv.number}`;
  const text = String(body.text || "").slice(0, 20000);
  const pdf = pdfPayload(body.pdf);
  const done = await checkDailyLimit(env, user);
  const message = buildMessage({ from: c.email.address, fromName: c.email.fromName, to, cc, replyTo: c.email.replyTo, subject, text, pdfBase64: pdf, fileName: body.fileName || `Invoice-${inv.number}` });
  await smtpSend({ connect, username: c.email.address, password: await mailboxPassword(env, c), from: c.email.address, recipients: [...to, ...cc], message });
  await done();
  const entry = { id: M.newId("snd"), at: new Date().toISOString(), by: user.id, channel: "email", connection: { id: c.id, name: c.name }, to, cc, subject };
  const log = `Email invoice ${inv.number} to ${to.join(", ")}\n\nVia: ${c.name} (${c.email.address})${cc.length ? `\nCC: ${cc.join(", ")}` : ""}\nSubject: ${subject}`;
  try {
    const out = await recordSend(env, user, path, inv.id, entry, log);
    return { sent: true, logged: true, commit: out.commit, entry, path: out.path, sha: out.sha, prevSha: out.prevSha };
  } catch (e) {
    return { sent: true, logged: false, entry, warning: `The email was sent, but it couldn't be recorded on the invoice (${e.message}).` };
  }
}

// WhatsApp is sent from the user's own phone/computer; this only records it.
export async function handleSendLog(request, env, user) {
  const body = await readJsonBody(request, 4096);
  const { path, inv } = await visibleInvoice(env, user, body);
  const c = body.connectionId ? await getConnection(env, user, body.connectionId) : null;
  const phone = M.normalizePhone(body.to);
  const entry = { id: M.newId("snd"), at: new Date().toISOString(), by: user.id, channel: "whatsapp", connection: c ? { id: c.id, name: c.name } : null, to: phone ? [`+${phone}`] : [] };
  const log = `Share invoice ${inv.number} on WhatsApp${phone ? ` with +${phone}` : ""}${c ? `\n\nVia: ${c.name}` : ""}`;
  const out = await recordSend(env, user, path, inv.id, entry, log);
  return { logged: true, commit: out.commit, entry, path: out.path, sha: out.sha, prevSha: out.prevSha };
}
