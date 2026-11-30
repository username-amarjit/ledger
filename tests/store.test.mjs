// Integration tests: two browsers (stores) → real Worker code → mock GitHub.
import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../worker/worker.js";
import { createStore } from "../js/store.js";
import * as M from "../js/model.js";
import { premnathStarterTemplate } from "../js/layouts.js";
import { createMockGitHub, installMockFetch, createMemoryKV, MOCK_GITHUB_BASE } from "../tools/mock-github.mjs";

async function makeHash(password) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await webcrypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 1000 }, key, 256));
  return `pbkdf2-sha256$1000$${Buffer.from(salt).toString("base64")}$${Buffer.from(bits).toString("base64")}`;
}

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

async function setup() {
  const gh = createMockGitHub();
  const restore = installMockFetch(gh);
  const env = {
    GITHUB_TOKEN: gh.token, GITHUB_OWNER: gh.owner, GITHUB_REPO: gh.repo, GITHUB_BRANCH: "main", GITHUB_API: MOCK_GITHUB_BASE,
    ALLOWED_ORIGINS: "https://app.test",
    REQUIRE_ADMIN_MFA: "false",
    USERS: JSON.stringify({ amar: { name: "Amar", hash: await makeHash("amar passphrase 1") }, priya: { name: "Priya", hash: await makeHash("priya passphrase 1") } }),
    SESSIONS: createMemoryKV(),
  };
  const net = { down: false, dropNextOpResponse: false };
  const fetchImpl = async (url, init) => {
    if (net.down) throw new TypeError("Failed to fetch");
    const res = await worker.fetch(new Request(url, { ...init, headers: { ...init.headers, Origin: "https://app.test" } }), env);
    if (String(url).endsWith("/api/op") && net.dropNextOpResponse) {
      net.dropNextOpResponse = false;
      throw new TypeError("Failed to fetch"); // committed on GitHub, but the browser never hears back
    }
    return res;
  };
  const browser = async (username, password) => {
    const store = createStore({ apiBase: "https://api.test", fetchImpl, storage: { session: memoryStorage(), local: memoryStorage() } });
    await store.login(username, password, false);
    return store;
  };
  const A = await browser("amar", "amar passphrase 1");
  const B = await browser("priya", "priya passphrase 1");
  let n = 0;
  const tpl = premnathStarterTemplate((p) => `${p}_t${++n}`);
  return { gh, env, net, A, B, tpl, restore };
}

function newInvoice(store, tpl, overrides = {}) {
  return {
    id: M.newId("inv"),
    number: store.suggestInvoiceNumber(tpl.id),
    templateId: tpl.id,
    customerId: null,
    date: "2026-11-30",
    period: "November 2026",
    duedate: "2026-11-30",
    client: { name: "S.E.W Pvt. Ltd.", address: "Ghaziabad", email: "", taxid: "" },
    items: [{ code: "P01", name: "Areca palm", qty: 4, rate: 850, tax: 0 }],
    customValues: {},
    notes: "",
    ...overrides,
  };
}

async function seeded() {
  const s = await setup();
  assert.deepEqual(await s.A.loadAll(), { empty: true });
  await s.A.setupRepository({ starterTemplate: s.tpl });
  await s.B.loadAll();
  return s;
}

test("first run: empty repository is set up with meaningful commits", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  assert.deepEqual(s.gh.commits.map((c) => c.message.split("\n")[0]), ["Create Ledger settings", "Add PREMNATH template"]);
  assert.equal(s.B.templates()[0].label, "PREMNATH");
  assert.equal(s.B.settings().dateFormat, "DD/MM/YYYY");
});

test("customers: create, edit, delete — each one commit", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const c = { id: M.newId("cus"), name: "S.E.W Pvt. Ltd.", address: "Plot 12", email: "", taxid: "09AAACS1234K1Z2" };
  const r1 = await s.A.saveCustomer(c, null);
  assert.match(r1.commit.url, /commit/);
  const r2 = await s.A.saveCustomer({ ...r1.record, address: "Plot 14" }, 1);
  await s.A.deleteCustomer(c.id, r2.record.version);
  const subjects = s.gh.commits.slice(-3).map((x) => x.message.split("\n")[0]);
  assert.deepEqual(subjects, ["Add customer S.E.W Pvt. Ltd.", "Update customer S.E.W Pvt. Ltd.", "Delete customer S.E.W Pvt. Ltd."]);
  assert.match(s.gh.commits.at(-1).message, /Saved by: Amar \(via Ledger\)$/);
});

test("invoices persist per financial year and survive a different browser session", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const inv = newInvoice(s.A, s.tpl);
  assert.equal(inv.number, "001");
  const res = await s.A.saveInvoice({ record: inv, baseVersion: null });
  assert.ok(s.gh.files.has("data/invoices/2026-27.json"));
  assert.equal(s.gh.commits.at(-1).message.split("\n")[0], "Create invoice 001");
  assert.match(s.gh.commits.at(-1).message, /Total: ₹3,400\.00/);
  // A completely fresh browser (new store, new login) sees the same data.
  const C = createStore({ apiBase: "https://api.test", fetchImpl: (u, i) => worker.fetch(new Request(u, i), s.env), storage: { session: memoryStorage(), local: memoryStorage() } });
  await C.login("priya", "priya passphrase 1", true);
  await C.loadAll();
  const loaded = C.invoice(inv.id);
  assert.equal(loaded.number, "001");
  assert.equal(C.snapshotOf(loaded).business.name, "PREMNATH");
  assert.equal(res.record.version, 1);
});

test("conflict: User B saves first, User A's stale save is refused (no overwrite)", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const inv = newInvoice(s.A, s.tpl);
  await s.A.saveInvoice({ record: inv, baseVersion: null });
  await s.B.refreshIfChanged();
  // Both open version 1.
  const aCopy = structuredClone(s.A.invoice(inv.id));
  const bCopy = structuredClone(s.B.invoice(inv.id));
  await s.B.saveInvoice({ record: { ...bCopy, notes: "Priya's change" }, baseVersion: 1, originalNumber: bCopy.number });
  const commitsBefore = s.gh.commits.length;
  await assert.rejects(
    s.A.saveInvoice({ record: { ...aCopy, notes: "Amar's change" }, baseVersion: 1, originalNumber: aCopy.number }),
    (e) => e.code === "CONFLICT" && e.details.kind === "changed" && e.details.current.updatedBy === "priya" && e.details.current.notes === "Priya's change",
  );
  assert.equal(s.gh.commits.length, commitsBefore);
  assert.equal(JSON.parse(s.gh.read("data/invoices/2026-27.json")).invoices[0].notes, "Priya's change");
  // A's cache now holds B's version, so an explicit "keep mine" can be based on it.
  assert.equal(s.A.invoice(inv.id).version, 2);
  const keep = await s.A.saveInvoice({ record: { ...aCopy, notes: "Amar's change" }, baseVersion: 2, originalNumber: aCopy.number });
  assert.equal(keep.record.version, 3);
});

test("different records edited concurrently are merged, not conflicted", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const x = newInvoice(s.A, s.tpl);
  await s.A.saveInvoice({ record: x, baseVersion: null });
  const y = newInvoice(s.A, s.tpl);
  await s.A.saveInvoice({ record: y, baseVersion: null });
  await s.B.refreshIfChanged();
  await s.B.saveInvoice({ record: { ...s.B.invoice(y.id), notes: "B edits Y" }, baseVersion: 1, originalNumber: y.number });
  // A still has the old file, edits X → STALE → automatic re-apply on latest.
  await s.A.saveInvoice({ record: { ...s.A.invoice(x.id), notes: "A edits X" }, baseVersion: 1, originalNumber: x.number });
  const doc = JSON.parse(s.gh.read("data/invoices/2026-27.json"));
  assert.equal(doc.invoices.find((i) => i.id === x.id).notes, "A edits X");
  assert.equal(doc.invoices.find((i) => i.id === y.id).notes, "B edits Y");
});

test("invoice-number race: second user gets NUMBER_TAKEN and the next number", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const a = newInvoice(s.A, s.tpl);
  const b = newInvoice(s.B, s.tpl);
  assert.equal(a.number, b.number);
  await s.A.saveInvoice({ record: a, baseVersion: null });
  await assert.rejects(s.B.saveInvoice({ record: b, baseVersion: null }), (e) => e.code === "NUMBER_TAKEN" && e.details.clash.id === a.id);
  assert.equal(s.B.suggestInvoiceNumber(s.tpl.id), "002");
  await s.B.saveInvoice({ record: { ...b, number: "002" }, baseVersion: null });
  assert.equal(JSON.parse(s.gh.read("data/invoices/2026-27.json")).invoices.length, 2);
});

test("delete, restore and permanent delete", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const inv = newInvoice(s.A, s.tpl);
  await s.A.saveInvoice({ record: inv, baseVersion: null });
  await s.A.deleteInvoice(inv.id, 1);
  assert.equal(s.A.invoices({ deleted: true }).length, 1);
  await s.A.restoreInvoice(inv.id, 2);
  assert.equal(s.A.invoices().length, 1);
  await s.A.purgeInvoice(inv.id, 3);
  assert.equal(s.A.invoices({ all: true }).length, 0);
  assert.deepEqual(s.gh.commits.slice(-3).map((c) => c.message.split("\n")[0]), ["Delete invoice 001", "Restore invoice 001", "Permanently delete invoice 001"]);
  assert.deepEqual(JSON.parse(s.gh.read("data/invoices/2026-27.json")).snapshots, {});
});

test("historical invoices keep their template snapshot until explicitly updated", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const inv = newInvoice(s.A, s.tpl);
  await s.A.saveInvoice({ record: inv, baseVersion: null });
  const tpl = s.A.template(s.tpl.id);
  await s.A.saveTemplate({ ...tpl, business: { ...tpl.business, address: "New shop address", taxid: "09NEW" } }, tpl.version);
  const saved = s.A.invoice(inv.id);
  assert.match(s.A.snapshotOf(saved).business.address, /^18\/2/);
  await s.A.saveInvoice({ record: { ...saved, notes: "edited" }, baseVersion: 1, originalNumber: saved.number });
  assert.match(s.A.snapshotOf(s.A.invoice(inv.id)).business.address, /^18\/2/);
  await s.A.saveInvoice({ record: s.A.invoice(inv.id), baseVersion: 2, originalNumber: saved.number, useCurrentTemplate: true });
  assert.equal(s.A.snapshotOf(s.A.invoice(inv.id)).business.address, "New shop address");
  assert.equal(Object.keys(JSON.parse(s.gh.read("data/invoices/2026-27.json")).snapshots).length, 1);
});

test("lost response after a successful commit is detected as saved; retry is idempotent", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const c = { id: M.newId("cus"), name: "Lost Response Ltd." };
  s.net.dropNextOpResponse = true;
  const r = await s.A.saveCustomer(c, null);
  assert.equal(r.record.name, "Lost Response Ltd.");
  assert.equal(s.gh.commits.filter((x) => x.message.startsWith("Add customer Lost")).length, 1);
  const again = await s.A.saveCustomer(c, null); // user presses Save again
  assert.equal(again.alreadySaved, true);
  assert.equal(s.gh.commits.filter((x) => x.message.startsWith("Add customer Lost")).length, 1);
});

test("offline, expired session, GitHub outage and FY move are reported, nothing committed", async (t) => {
  const s = await seeded();
  t.after(s.restore);
  const states = [];
  s.A.on("status", (e) => states.push(e.state));
  const before = s.gh.commits.length;

  s.net.down = true;
  await assert.rejects(s.A.saveCustomer({ id: M.newId("cus"), name: "X" }, null), (e) => e.code === "UNCERTAIN" || e.code === "OFFLINE");
  s.net.down = false;
  assert.ok(states.includes("offline") || states.includes("error"));

  s.gh.failNext({ method: "PUT", pathIncludes: "/contents/", status: 502 });
  await assert.rejects(s.A.saveCustomer({ id: M.newId("cus"), name: "Y" }, null), (e) => e.code === "GITHUB_UNAVAILABLE");

  const inv = newInvoice(s.A, s.tpl);
  const created = await s.A.saveInvoice({ record: inv, baseVersion: null });
  await assert.rejects(s.A.saveInvoice({ record: { ...created.record, date: "2027-04-02" }, baseVersion: 1, originalNumber: inv.number }), (e) => e.code === "FY_CHANGE");

  let authEvents = 0;
  s.A.on("auth", () => authEvents++);
  s.env.SESSIONS.map.clear();
  await assert.rejects(s.A.saveCustomer({ id: M.newId("cus"), name: "Z" }, null), (e) => e.code === "AUTH_REQUIRED");
  assert.equal(authEvents, 1);
  assert.equal(s.A.hasSession(), false);
  assert.equal(s.gh.commits.length, before + 1); // only the invoice
  assert.equal(s.A.invoices().length, 1); // in-memory data kept
});

test("malformed JSON in the repository is reported with the file name", async (t) => {
  const s = await setup();
  t.after(s.restore);
  s.gh.seed("data/customers.json", "{ this is not json");
  await assert.rejects(s.A.loadAll(), (e) => e.code === "INVALID_DATA" && e.details.path === "data/customers.json");
});
