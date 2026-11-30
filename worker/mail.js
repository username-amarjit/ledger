// Email sending for the Ledger Worker: one message with the invoice PDF, sent
// through the user's mailbox (Gmail with an app password) over SMTP + TLS.
//
// SECURITY
//  - Header injection: every header value is reduced to one line, names and
//    subjects are RFC 2047-encoded, and only addresses that pass EMAIL_RE are
//    used. The body and the PDF are base64-encoded, so no line of the message
//    can end the DATA section early.
//  - The app password is only used in the AUTH command; it never appears in
//    errors, logs or responses.
import { HttpError, enc, bytesToB64 } from "./common.js";
import { EMAIL_RE } from "../js/model.js";

const STEP_TIMEOUT_MS = 20000;
const dec = new TextDecoder();

const oneLine = (s, max = 300) => String(s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);

// RFC 2047 encoded words, each short enough for a folded header line.
function encodeHeaderText(s) {
  if (isAscii(s)) return foldAtSpaces(s);
  const words = [];
  let chunk = "";
  for (const ch of s) {
    if (enc.encode(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${bytesToB64(enc.encode(w))}?=`).join("\r\n ");
}

// Plain-text header value broken at spaces; unfolding (dropping the CRLF)
// gives back the original text.
function foldAtSpaces(s) {
  const lines = [];
  let cur = "";
  for (const word of s.split(" ")) {
    if (cur && cur.length + 1 + word.length > 66) {
      lines.push(cur);
      cur = word;
    } else cur = cur ? `${cur} ${word}` : word;
  }
  lines.push(cur);
  return lines.join("\r\n ");
}

function mailbox(address, name) {
  if (!EMAIL_RE.test(address)) throw new HttpError(400, "BAD_ADDRESS", `"${oneLine(address, 80)}" isn't a valid email address.`);
  const n = oneLine(name, 100);
  if (!n) return `<${address}>`;
  return isAscii(n) ? `"${n.replace(/["\\]/g, "")}" <${address}>` : `${encodeHeaderText(n)} <${address}>`;
}

const wrap76 = (b64) => b64.replace(/.{1,76}/g, "$&\r\n");

export function safeAttachmentName(name) {
  const base = String(name || "invoice").replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/[-.]*-[-.]*/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "invoice";
  return `${base}.pdf`;
}

// The complete message (RFC 5322 + MIME). The PDF part is optional (test emails).
export function buildMessage({ from, fromName, to, cc = [], replyTo = "", subject, text, pdfBase64 = "", fileName, date = new Date(), messageId }) {
  const boundary = `ledger-${crypto.randomUUID()}`;
  const name = safeAttachmentName(fileName);
  // Long headers are folded (RFC 5322 §2.2.3) so no line passes 78 characters.
  const headers = [
    `From: ${mailbox(from, fromName)}`,
    `To: ${to.map((a) => mailbox(a)).join(",\r\n ")}`,
    ...(cc.length ? [`Cc: ${cc.map((a) => mailbox(a)).join(",\r\n ")}`] : []),
    ...(replyTo ? [`Reply-To: ${mailbox(replyTo)}`] : []),
    `Subject: ${encodeHeaderText(oneLine(subject, 200) || "Invoice")}`,
    `Date: ${date.toUTCString().replace(/GMT$/, "+0000")}`,
    `Message-ID: <${messageId || crypto.randomUUID()}@${from.split("@")[1]}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed;\r\n boundary="${boundary}"`,
  ];
  const body = String(text || "").replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
  return [
    ...headers,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(bytesToB64(enc.encode(body))).trimEnd(),
    ...(pdfBase64
      ? [
          `--${boundary}`,
          `Content-Type: application/pdf; name="${name}"`,
          `Content-Disposition: attachment; filename="${name}"`,
          "Content-Transfer-Encoding: base64",
          "",
          wrap76(pdfBase64).trimEnd(),
        ]
      : []),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

// Lines starting with "." get an extra "." (RFC 5321 §4.5.2). Base64 never
// starts a line with "." but headers are checked too.
const dotStuff = (msg) => msg.replace(/(^|\r\n)\./g, "$1..");

function smtpError(step, reply, address) {
  const text = oneLine(reply.text, 200);
  if (step === "AUTH") return new HttpError(400, "SMTP_AUTH", `The mail server didn't accept the sign-in for ${address}. For Gmail, create a new app password (Google Account → Security → App passwords) and save it in the connection.`);
  if (step === "RCPT") return new HttpError(400, "SMTP_RECIPIENT", `The mail server refused a recipient: ${text}`);
  return new HttpError(502, "SMTP_FAILED", `The mail server refused the message (${step}): ${text}`);
}

// Sends `message` via SMTP over TLS. `connect` is cloudflare:sockets' connect
// (or a stand-in in tests).
export async function smtpSend({ connect, host = "smtp.gmail.com", port = 465, username, password, from, recipients, message }) {
  let socket;
  try {
    socket = connect({ hostname: host, port }, { secureTransport: "on" });
  } catch {
    throw new HttpError(502, "SMTP_UNREACHABLE", `Couldn't connect to the mail server ${host}.`);
  }
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  let buf = "";
  async function withTimeout(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new HttpError(504, "SMTP_TIMEOUT", "The mail server didn't answer in time. Nothing was sent.")), STEP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function reply() {
    for (;;) {
      const lines = buf.split("\r\n");
      const complete = lines.slice(0, -1);
      const last = complete[complete.length - 1];
      if (last && /^\d{3}(?: |$)/.test(last)) {
        buf = lines[lines.length - 1];
        return { code: Number(last.slice(0, 3)), text: complete.join(" ") };
      }
      const { value, done } = await withTimeout(reader.read());
      if (done) throw new HttpError(502, "SMTP_FAILED", "The mail server closed the connection. Nothing was sent.");
      buf += dec.decode(value, { stream: true });
    }
  }
  async function step(name, line, ok) {
    if (line !== null) await withTimeout(writer.write(enc.encode(`${line}\r\n`)));
    const r = await reply();
    if (!ok.includes(r.code)) throw smtpError(name, r, from);
    return r;
  }

  try {
    await step("CONNECT", null, [220]);
    await step("EHLO", "EHLO ledger.invalid", [250]);
    await step("AUTH", `AUTH PLAIN ${bytesToB64(enc.encode(`\u0000${username}\u0000${password}`))}`, [235]);
    await step("MAIL", `MAIL FROM:<${from}>`, [250]);
    for (const r of recipients) await step("RCPT", `RCPT TO:<${r}>`, [250, 251]);
    await step("DATA", "DATA", [354]);
    await withTimeout(writer.write(enc.encode(`${dotStuff(message)}\r\n.\r\n`)));
    await step("SEND", null, [250]);
    try {
      await step("QUIT", "QUIT", [221]);
    } catch {
      /* the message was accepted; a missing goodbye doesn't matter */
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, "SMTP_UNREACHABLE", "Couldn't talk to the mail server. Nothing was sent.");
  } finally {
    try {
      writer.releaseLock();
      reader.releaseLock();
      await socket.close();
    } catch {
      /* already closed */
    }
  }
}
