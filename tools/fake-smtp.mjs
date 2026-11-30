// In-memory stand-in for an SMTP server (Gmail-like), used by the tests and by
// tools/dev.mjs. It plugs into the Worker in place of cloudflare:sockets'
// connect(), speaking enough SMTP for Ledger: greeting, EHLO, AUTH PLAIN,
// MAIL, RCPT, DATA, QUIT. With `dir`, every accepted message is saved as an
// .eml file you can open in a mail program.
import fs from "node:fs";
import path from "node:path";

const te = new TextEncoder();
const td = new TextDecoder();

export function createFakeSmtp({ accounts = {}, acceptAnyPassword = false, rejectRecipients = [], dir = null } = {}) {
  const messages = [];
  const sessions = [];

  function connect(address, options = {}) {
    const session = { address, options, commands: [] };
    sessions.push(session);
    let controller;
    let closed = false;
    const readable = new ReadableStream({
      start(c) {
        controller = c;
      },
    });
    const reply = (text) => {
      if (!closed) controller.enqueue(te.encode(`${text}\r\n`));
    };
    const close = () => {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    };
    let pending = "";
    let inData = false;
    let user = null;
    let from = null;
    let rcpt = [];

    function command(line) {
      session.commands.push(/^AUTH /i.test(line) ? "AUTH ***" : line);
      const up = line.toUpperCase();
      if (up.startsWith("EHLO") || up.startsWith("HELO")) {
        reply("250-fake.smtp.test at your service");
        reply("250-AUTH LOGIN PLAIN");
        return reply("250 SIZE 36700160");
      }
      if (up.startsWith("AUTH PLAIN ")) {
        const [, u, p] = atob(line.slice(11)).split("\u0000");
        if (acceptAnyPassword || (accounts[u] !== undefined && accounts[u] === p)) {
          user = u;
          return reply("235 2.7.0 Accepted");
        }
        reply("535-5.7.8 Username and Password not accepted. For more information, go to");
        return reply("535 5.7.8  https://support.google.com/mail/?p=BadCredentials");
      }
      if (up.startsWith("MAIL FROM:")) {
        if (!user) return reply("530 5.7.0 Authentication Required");
        from = line.slice(10).replace(/[<>]/g, "").trim();
        rcpt = [];
        return reply("250 2.1.0 OK");
      }
      if (up.startsWith("RCPT TO:")) {
        const to = line.slice(8).replace(/[<>]/g, "").trim();
        if (rejectRecipients.includes(to)) return reply("550 5.1.1 The email account that you tried to reach does not exist.");
        rcpt.push(to);
        return reply("250 2.1.5 OK");
      }
      if (up === "DATA") {
        inData = true;
        return reply("354 Go ahead");
      }
      if (up === "QUIT") {
        reply("221 2.0.0 closing connection");
        return close();
      }
      return reply("502 5.5.1 Unrecognized command.");
    }

    const writable = new WritableStream({
      write(chunk) {
        pending += td.decode(chunk, { stream: true });
        for (;;) {
          if (inData) {
            const end = pending.indexOf("\r\n.\r\n");
            if (end < 0) return;
            const data = pending.slice(0, end).replace(/(^|\r\n)\.\./g, "$1.");
            pending = pending.slice(end + 5);
            inData = false;
            const msg = { user, from, to: [...rcpt], data, at: new Date().toISOString() };
            messages.push(msg);
            if (dir) {
              fs.mkdirSync(dir, { recursive: true });
              const file = path.join(dir, `${msg.at.replace(/[:.]/g, "-")}.eml`);
              fs.writeFileSync(file, data);
              console.log(`[fake SMTP] ${user} → ${msg.to.join(", ")} (saved ${path.relative(process.cwd(), file)})`);
            }
            reply("250 2.0.0 OK  queued");
            continue;
          }
          const i = pending.indexOf("\r\n");
          if (i < 0) return;
          const line = pending.slice(0, i);
          pending = pending.slice(i + 2);
          command(line);
        }
      },
      close,
    });

    reply("220 fake.smtp.test ESMTP ready");
    return { readable, writable, opened: Promise.resolve({}), closed: Promise.resolve(), close: async () => close() };
  }

  return { connect, messages, sessions };
}
