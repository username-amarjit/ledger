# Ledger

A small invoice app for a business and a few trusted people. The app is a static site on **GitHub Pages**, data is plain JSON in a **private GitHub repository** (every save is a Git commit), and a tiny **Cloudflare Worker** handles sign-in, decides who may see what, sends invoice emails, and holds the GitHub credential so it never reaches the browser.

Templates use Jinja-style (Nunjucks) designs, invoices are rendered on demand, and PDFs are generated on your device: downloaded, printed, emailed or shared on WhatsApp, and never stored.

An **admin** sees everything, invites people from the app and shares templates, customers, invoices and sending connections with them; everyone else sees only their own data and what's shared with them. Admins sign in with a **passkey** or an **Authenticator app** code as a second step.

---

## Contents

1. [How it works](#how-it-works)
2. [What you need](#what-you-need)
3. [Setting up a new installation](#setting-up-a-new-installation)
4. [Upgrading an installation from before users and sending](#upgrading-an-installation-from-before-users-and-sending)
5. [Moving from the old Ledger (migration)](#moving-from-the-old-ledger-migration)
6. [Secrets and settings reference](#secrets-and-settings-reference)
7. [People, roles and sharing](#people-roles-and-sharing)
8. [Sign-in security: passkeys, Authenticator, recovery codes](#sign-in-security-passkeys-authenticator-recovery-codes)
9. [Sending invoices by email and WhatsApp](#sending-invoices-by-email-and-whatsapp)
10. [Data files](#data-files)
11. [How invoice templates work](#how-invoice-templates-work)
12. [How custom fields work](#how-custom-fields-work)
13. [Saving, commits and conflicts](#saving-commits-and-conflicts)
14. [Finding invoices and GST totals](#finding-invoices-and-gst-totals)
15. [Backup and recovery using Git](#backup-and-recovery-using-git)
16. [Local development and tests](#local-development-and-tests)
17. [Deploying updates](#deploying-updates)
18. [Security notes](#security-notes)
19. [Free-tier limits](#free-tier-limits)
20. [Troubleshooting](#troubleshooting)
21. [Project structure](#project-structure)

---

## How it works

```
 Browser (admin + invited people)        Cloudflare (free)                    GitHub
┌──────────────────────────────┐ HTTPS  ┌─────────────────────────────┐    ┌──────────────────────────┐
│ GitHub Pages  (this repo)    │session │ Worker "ledger-api"         │PAT │ ledger-data  (PRIVATE)   │
│  index.html, js/, styles     │───────▶│  sign-in, passkeys, codes   │───▶│  data/settings.json      │
│  store.js   — data layer     │        │  who sees what; applies     │    │  data/templates.json     │
│  render worker — Nunjucks    │◀───────│  every change; numbering    │◀───│  data/customers.json     │
│  sandboxed preview, PDF      │  JSON  │  KV: users, sessions        │    │  data/connections.json   │
└──────────────────────────────┘        │  Gmail SMTP (TLS) for email │    │  data/invoices/<FY>.json │
                                        └─────────────────────────────┘    └──────────────────────────┘
```

- **Two repositories.** This one (the app — can be public) and a separate **private** data repository. GitHub Pages sites are always public, so business data must never live in the Pages repository.
- **The Worker is the only server piece.** It checks passwords and second steps, keeps sessions, and is the only thing that reads and writes the data files, using a GitHub token only it knows. The browser asks for changes ("save this invoice", "share this customer with Priya"); the Worker checks the person may do that, applies it to the latest file and commits it. Each person only ever receives the records they're allowed to see.
- **Every save is one commit** with a readable message (`Create invoice 332`, `Add customer S.E.W Pvt. Ltd.`, `Update PREMNATH template`, `Share customer S.E.W Pvt. Ltd. with Priya`, `Email invoice 332 to accounts@sew.example` …) authored by the person who saved. Git history is the audit trail and the backup.
- **No silent overwrites.** Every record has a version. A change based on an older version is refused with a conflict dialog; changes to *different* records simply both go through.
- **Old invoices never change.** When an invoice is first saved, the template's details and design are frozen into it. Later edits to the template, customer, GSTIN, bank details or layout don't alter issued invoices.
- **Templates are isolated.** Designs run in a background worker and are displayed in a sandboxed frame where scripts can't run, so a design can't reach your session or break the app.

## What you need

- A **GitHub** account (the free plan is fine).
- A **Cloudflare** account (free plan): <https://dash.cloudflare.com/sign-up>.
- **Node.js 20 or newer** on your computer (for the Cloudflare CLI, the password tool and the migration tool): <https://nodejs.org>.
- About 30 minutes.

## Setting up a new installation

Throughout, replace `YOUR-GITHUB-USERNAME` with your GitHub username.

### 1. Create the two repositories

1. **App repository** — create a new repository named `ledger` (public is recommended; it contains no data and no secrets) and push the contents of this folder to its `main` branch.
2. **Data repository** — create a new repository named `ledger-data`, set it to **Private**, and tick **"Add a README file"** (this creates the `main` branch). Leave it otherwise empty.

### 2. Create the GitHub access token for the Worker

The token lets the Worker read and write **only** the data repository.

1. GitHub → your avatar → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Token name:** `ledger-worker`. **Expiration:** 1 year (put a reminder in your calendar to rotate it).
3. **Resource owner:** you. **Repository access:** *Only select repositories* → `ledger-data`.
4. **Permissions → Repository permissions → Contents: Read and write.** (Metadata: Read-only is added automatically.) Nothing else.
5. Generate and copy the token. You'll paste it in step 3; don't save it anywhere else.

### 3. Deploy the Worker (Cloudflare)

In a terminal, go into the `worker` folder and run **every command in this step from there**. Wrangler reads `wrangler.toml` from the current folder; anywhere else, `secret put` and `deploy` fail with *"Required Worker name missing"*.

```bash
cd worker
npx wrangler login                          # opens the browser to authorise Wrangler
npx wrangler kv namespace create SESSIONS   # prints an id = "…"; copy it
cp wrangler.toml.example wrangler.toml      # Windows: copy wrangler.toml.example wrangler.toml (copy, don't rename)
```

Edit `worker/wrangler.toml`:

| Setting | Value |
|---|---|
| `GITHUB_OWNER` | `YOUR-GITHUB-USERNAME` |
| `GITHUB_REPO` | `ledger-data` |
| `ALLOWED_ORIGINS` | `https://YOUR-GITHUB-USERNAME.github.io` (no path, no trailing slash) |
| `[[kv_namespaces]] id` | the id printed above |

Then store the secrets and deploy. Each `secret put` asks *"Enter a secret value"*: paste the value (it isn't shown) and press Enter. The first time, Wrangler says there's no Worker called "ledger-api" yet and offers to create it. Answer **Y**.

```bash
npx wrangler secret put GITHUB_TOKEN        # paste the token from step 2
node hash-password.mjs                      # your admin account; saves USERS, see step 4
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put DATA_KEY
npx wrangler deploy                          # prints https://ledger-api.<something>.workers.dev
```

`DATA_KEY` is a random key the Worker uses to encrypt Authenticator secrets and Gmail app passwords. The command above makes one and stores it without showing it. You never need to see it, but **don't replace it later**: a new key makes the stored Authenticator apps and app passwords unreadable, and they'd have to be set up again (passkeys and recovery codes aren't affected).

Open `https://ledger-api.<something>.workers.dev/api/health` — it should show `{"ok":true,"service":"ledger-api"}`.

`wrangler.toml` contains no secrets but is git-ignored because it's specific to your installation; keep a copy somewhere safe.

### 4. Create your admin account

From the `worker` folder run:

```bash
node hash-password.mjs
```

This creates the **emergency admin** account(s) in the `USERS` secret: normally just you. Everyone else is invited from the app later ([People, roles and sharing](#people-roles-and-sharing)), so they choose their own passwords and you never handle them.

It asks for a username (used to sign in), a display name, an optional email (used as the Git commit author; use your GitHub account's email if you want commits linked to your profile) and a password, typed twice and shown as `*` (at least 12 characters; four random words work well). Answer **N** to *"Add another emergency admin?"* unless a second person should be able to recover the installation from the command line.

It then prints the `USERS` value, **one line** of JSON, for example:

```
{"amar":{"name":"Amar","email":"amar@example.com","hash":"pbkdf2-sha256$30000$…"}}
```

and offers to save it on Cloudflare. Press **Enter** (yes) and it runs `npx wrangler secret put USERS` for you; wait for *"Success! Uploaded secret USERS"*. To save it yourself instead, run `npx wrangler secret put USERS` and paste that whole line: Wrangler keeps only the first line of whatever you paste, so it must be one line.

The passwords never leave your computer; only the hashes are stored.

### 5. Publish the app on GitHub Pages

In the **`ledger`** repository on GitHub:

1. **Settings → Pages → Build and deployment → Source: GitHub Actions.** Until this is set, the workflow fails with *"Get Pages site failed … Not Found"*.
2. **Settings → Secrets and variables → Actions → Variables → New repository variable**: name `LEDGER_API_URL`, value `https://ledger-api.<something>.workers.dev` (from step 3, no trailing slash).
3. **Actions → Deploy to GitHub Pages → Run workflow** (or push any commit to `main`).

The workflow runs the tests, copies only the app files, writes your API URL into `config.js` and the Content-Security-Policy, and publishes to `https://YOUR-GITHUB-USERNAME.github.io/ledger/`.

### 6. First sign-in

Open the site and sign in with the account from step 4. Because you're an admin, Ledger first asks you to **set up a second sign-in step**: add a passkey on this device (fingerprint, face or screen lock) and/or scan a QR code with Google Authenticator or a similar app. You then get **10 recovery codes**: print them or save them somewhere safe away from your phone. See [Sign-in security](#sign-in-security-passkeys-authenticator-recovery-codes).

Then you'll see **"Set up your data repository"**:

- **New installation:** click *Set up data repository* (optionally with the PREMNATH starter template). Ledger creates `data/settings.json` and `data/templates.json` with a commit each.
- **Coming from the old Ledger:** don't click it — follow [the migration](#moving-from-the-old-ledger-migration) first.

### 7. Check everything works

- [ ] `ledger-data` is private: open `https://github.com/YOUR-GITHUB-USERNAME/ledger-data` in a private/incognito window and you get *404*. (The Worker also refuses to read or write while it's public.)
- [ ] You can sign in with password + passkey or Authenticator code; a wrong password or code is refused.
- [ ] Add a customer → a commit `Add customer …` appears in `ledger-data` on GitHub.
- [ ] Create and save an invoice → commit `Create invoice …`; the file `data/invoices/<year>.json` appears.
- [ ] Download PDF and Print both work; nothing new appears in the repository.
- [ ] **Settings → People:** invite someone, open the link in a private window, choose a password. They see none of your data until you share something with them.
- [ ] Optional: add a Gmail connection and use **Send test email** ([Sending invoices](#sending-invoices-by-email-and-whatsapp)).
- [ ] Log out → the sign-in screen returns.

## Upgrading an installation from before users and sending

If your Ledger was set up before people, passkeys and sending existed (the Worker's `/api/health` works but the app has no **Settings** tab), upgrade like this. Your data needs no changes: everything already in the repository becomes yours (the first admin in `USERS`), and only you see it until you share it.

1. Get the new code (`git pull` in your copy of the `ledger` repository, or download it).
2. In `worker/`, add the encryption key (once, see [step 3](#3-deploy-the-worker-cloudflare)):
   ```bash
   node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put DATA_KEY
   ```
3. Optional: if `USERS` lists other people besides you, they can stay (they become emergency admins), or you can remove them by running `node hash-password.mjs` with just yourself and invite them from the app instead, as ordinary users or admins.
4. Deploy the Worker **and** the app together: `npx wrangler deploy` in `worker/`, then push to `main` (the Pages workflow publishes the app). Until both are updated the app says *"The Ledger server (Cloudflare Worker) is older than this app"*, and nothing is saved.
5. Sign in: you'll be asked to set up a passkey or Authenticator app and to keep your recovery codes. Then invite people and set up sending.

Your `wrangler.toml` keeps working as it is; the new settings are optional (see `wrangler.toml.example`).

## Moving from the old Ledger (migration)

The old single-file app stored everything as one JSON blob — in Supabase (table `app_data`, column `data`) or in the browser (`localStorage["invoice-app-data-v2"]`).

1. **Export the old data** (leave the old app untouched until you've verified the new one):
   - *Supabase:* Dashboard → Table Editor → `app_data` → select the row and copy it as SQL or JSON (or SQL Editor → `select user_id, data from app_data;` → copy the result) and save it as `old-data.json`. The tool reads a SQL `INSERT` statement, JSON or CSV.
   - *Browser (local mode):* open the old app, press F12 → Console → `copy(localStorage.getItem('invoice-app-data-v2'))` → paste into a file `old-data.json`.
2. **Convert** (from this folder):
   ```bash
   node tools/migrate-from-v2.mjs old-data.json --dry-run     # shows what will be imported
   node tools/migrate-from-v2.mjs old-data.json --out migration
   ```
   Several files can be given at once (they're merged by record id). The tool keeps all ids, keeps your **templates' designs** (including your own PREMNATH edits), splits invoices into financial-year files, freezes each invoice against its template as it is today, and reports anything odd (duplicate invoice numbers, invoices whose template was deleted, missing dates, stored totals that don't match the items). It also makes two corrections and lists them:
   - **Item rows:** designs that printed the items column by column (the original PREMNATH design and copies of it) are rewritten to one table row per item. Before, a description that wrapped onto two lines pushed every later description out of line with its quantity, rate and amount. The rest of each design is left as it was.
   - **Prefix "."**: the old app couldn't save an empty number prefix, so "." was used instead; it becomes "no prefix" (so the next PREMNATH bill after 338 is suggested as 339).
3. **Commit the result** to the private `ledger-data` repository — either with Git:
   ```bash
   git clone https://github.com/YOUR-GITHUB-USERNAME/ledger-data.git
   cp -r migration/data ledger-data/        # Windows: xcopy /E /I migration\data ledger-data\data
   cd ledger-data && git add data && git commit -m "Import data from Ledger v2" && git push
   ```
   or on GitHub: *Add file → Upload files* and drag the `data` folder itself in (not the files inside it).

   Either way, the repository must end up with `data/settings.json`, `data/templates.json`, `data/customers.json` and `data/invoices/2026-27.json` (one file per financial year). Files anywhere else are ignored, and the app tells you so instead of loading.
4. **Delete** `old-data.json` and the `migration` folder from your computer (they contain customer data; both names are git-ignored).
5. Sign in to the new app and check templates, customers, history and a few PDFs.
6. When you're satisfied, pause or delete the old Supabase project.

> The old app kept no template history, so migrated invoices are frozen against each template **as it is at migration time** (with the item-row correction above).

## Secrets and settings reference

| Name | Where | Secret? | Purpose |
|---|---|---|---|
| `GITHUB_TOKEN` | Cloudflare Worker secret | **Yes** | Fine-grained token: `ledger-data` only, Contents read & write |
| `USERS` | Cloudflare Worker secret | **Yes** | Emergency admins: usernames, display names, emails, password hashes |
| `DATA_KEY` | Cloudflare Worker secret | **Yes** | 32 random bytes (base64) that encrypt Authenticator secrets and Gmail app passwords stored in KV |
| `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH` | `worker/wrangler.toml` | No | Which repository holds the data |
| `ALLOWED_ORIGINS` | `worker/wrangler.toml` | No | Site(s) allowed to call the API, e.g. `https://you.github.io`; passkeys are tied to this host name |
| `SESSION_TTL_HOURS` / `REMEMBER_TTL_DAYS` | `worker/wrangler.toml` | No | Session length (12 h / 30 days with "Keep me signed in") |
| `REQUIRE_ADMIN_MFA` | `worker/wrangler.toml` (optional) | No | `"true"` (default): admins must use a passkey or Authenticator app. `"false"` turns the requirement off (not recommended) |
| `EMAIL_DAILY_LIMIT` | `worker/wrangler.toml` (optional) | No | Emails each person may send per day (default 100) |
| `LEGACY_OWNER` | `worker/wrangler.toml` (optional) | No | Who owns records saved before Ledger had users (default: the first admin in `USERS`) |
| `SESSIONS` (KV) | `worker/wrangler.toml` | No | Sessions, invited people, invites, passkeys, sign-in challenges, encrypted app passwords |
| `LOGIN_LIMITER`, `API_LIMITER` | `worker/wrangler.toml` | No | Sign-in brute-force protection, API throttle |
| `LEDGER_API_URL` | App repo → Actions **variable** | No | Worker URL written into `config.js` + CSP |

Nothing secret is stored in either repository, in the app's JavaScript, or in the browser. The browser only keeps a random session token (in `sessionStorage`, or `localStorage` if "Keep me signed in on this device" is ticked).

**Rotating the GitHub token** (yearly, or if it may have leaked): create a new token as in step 2, run `npx wrangler secret put GITHUB_TOKEN` in `worker/`, then delete the old token on GitHub. No redeploy needed. If the token expires, the app shows *"The server's GitHub token is invalid or expired"* and nothing is saved until it's replaced.

## People, roles and sharing

Everyone signs in with their own username and password. There are two roles:

| | **Admin** | **User** |
|---|---|---|
| Sees | everything | their own templates, customers, invoices and connections, plus what an admin shared with them |
| Changes | everything | only their own records |
| Shared records | | can **use** them (bill from a shared template, pick a shared customer, view, print or send a shared invoice, send through a shared connection) but not change or delete them |
| People and sharing | invites people, shares records, resets passwords and 2-step sign-in | — |
| 2-step sign-in | required | optional |

**Invite someone:** *Settings → People → Invite someone*: name, username, optional email (their Git commit author) and role → **Create invite link**. Send the link to them (WhatsApp, email…). It works once and expires after 7 days; they open it, choose their own password (12+ characters) and are signed in. Until then they're listed as *invite not used yet* (use *New invite link* if it expired).

**Share (assign) records:** every template, customer, invoice (History) and connection has a **Share…** button for admins. Tick the people who should be able to use it. This works for anyone's records: share your own, or one person's customer with another person. Sharing is recorded as a commit (`Share customer S.E.W Pvt. Ltd. with Priya`) and doesn't change the record itself. Untick to stop sharing.

**Who owns what:** whoever creates a record owns it. Admins see an owner label on other people's records and can filter History by person. Records saved before Ledger had users belong to the first admin in `USERS`.

**Invoice numbers with shared templates:** a template's owner keeps one **bill book** per financial year. Everyone invoicing from that template draws the next number from it, so a shared PREMNATH template continues 339, 340 … whoever creates the bill. The Worker suggests the number and refuses a number already used in that book (even one the person can't see), offering the next free one.

**Manage people** (*Settings → People*, admins only):

- **Password reset link:** a new single-use link to choose a new password (the old one keeps working until the link is used). If they use 2-step sign-in, it's still asked.
- **Reset 2-step:** removes their passkeys, Authenticator app and recovery codes and signs them out everywhere (lost phone).
- **Make admin / Make user**, **Disable / Enable** (signed out at once; their data stays) and **Remove** (can't sign in any more; everything they created stays in Ledger and can be shared with others).

**Your own account:** *Settings → Your account* changes your password and has **Sign out on all devices**.

**Emergency admins (`USERS`):** the accounts in the `USERS` secret are always admins and can't be disabled or removed from the app, so you can't lock yourself out by mistake. Their passwords are changed only with `node hash-password.mjs` in `worker/`, which always rewrites the whole `USERS` list (enter every emergency admin again) and signs them out everywhere. Keep this to yourself, or one more trusted person; invite everyone else.

## Sign-in security: passkeys, Authenticator, recovery codes

Admins must set up at least one second step (passkey or Authenticator app) at their first sign-in; until then their session can do nothing else. Users can add them too in *Settings → Sign-in security*, and then they're asked for them as well.

- **Passkeys:** *Add a passkey on this device* uses the phone's or laptop's fingerprint, face or screen lock. Android and Chrome keep it in **Google Password Manager** (available on your other devices signed in to the same Google account), iPhone and Mac in **iCloud Keychain**, Windows in **Windows Hello**. To sign in, click **Sign in with a passkey** on the sign-in screen: no password needed, since the passkey itself needs your fingerprint or PIN. A passkey can also be used as the second step after a password.
- **Authenticator app:** *Set up an Authenticator app* shows a QR code for **Google Authenticator** (or Microsoft Authenticator, 1Password …). Scan it, type the 6-digit code to confirm, and from then on sign in with your password plus the current code. Each code works once.
- **Recovery codes:** with your first passkey or Authenticator you get 10 one-time codes like `k7mqz-4tw2p`. Print them or keep them somewhere safe that isn't your phone. Each one replaces a passkey or Authenticator code once: type it into the code box at the second step. *Make new recovery codes* replaces the whole set.

Passkeys belong to the site's address (`YOUR-GITHUB-USERNAME.github.io`). If you ever move Ledger to another domain, add them again there.

**Lost phone:**

1. Sign in with your password and a **recovery code**. In *Settings → Sign-in security*, add a new passkey or set up the Authenticator again first, then remove the lost passkey (an admin always keeps at least one), and click **Sign out on all devices**.
2. No recovery code? **Another admin** can use *Settings → People → Reset 2-step* for you.
3. The only admin, with no recovery codes: from the `worker` folder, clear your stored second steps and set a new password (this also signs out every device):
   ```bash
   npx wrangler kv key delete "user:YOUR-USERNAME" --binding SESSIONS --remote
   node hash-password.mjs
   ```
   Then sign in and set up a passkey or Authenticator again. (Only emergency admins can be recovered this way; their identity lives in `USERS`, and the KV record only holds sign-in extras.)

## Sending invoices by email and WhatsApp

Invoices can be emailed as a PDF attachment from a Gmail account or shared on WhatsApp. Sending is always manual, and the PDF is made on your device for that send and never stored.

### Connections

*Settings → Connections* lists where invoices are sent from. Admins can share a connection like any other record. People it's shared with can send through it but never see or change its password.

**Email (Gmail).** Use a Gmail account just for sending invoices (for example `premnath.invoices@gmail.com`): an app password can also read that mailbox, so don't use your personal one.

1. Sign in to that Google account and turn on **2-Step Verification** (Google Account → Security).
2. Open <https://myaccount.google.com/apppasswords>, create an app password named `Ledger` and copy the 16 letters.
3. In Ledger: *Add a connection* → **Email (Gmail)**, a name (e.g. `PREMNATH Gmail`), the Gmail address, a sender name (e.g. `PREMNATH`), optionally a different reply-to address, and paste the app password → **Save connection**.
4. **Send test email** (sent to your own email address by default) to check it works.

The app password is encrypted with `DATA_KEY` and stored in Cloudflare KV, never in Git, and it's never sent back to the browser (the list only shows *app password saved*). To change it, *Edit* the connection and paste a new one; deleting the connection deletes it. If Google stops accepting it (password changed, app password revoked), sending says so: create a new app password and paste it in. Sent emails appear in that Gmail account's *Sent* folder.

**WhatsApp.** A WhatsApp connection is just a name and a note (e.g. *PREMNATH WhatsApp Business on Amar's phone*); the actual sending happens in WhatsApp on your phone or computer, because automatic WhatsApp sending needs Meta's paid Business API.

### Defaults: template picks how, customer picks who

- **Template → Sending:** the email connection, the email subject and message, the WhatsApp connection and message used for invoices from that template. Texts use the same fields and filters as the design, e.g. `Bill {{ invoice.number }} from {{ business.name }} — {{ totals.grand | money }}`. Leave a text empty for the standard wording:
  - Subject: `Invoice {{ invoice.number }} from {{ business.name }}`
  - Message: *Dear {{ client.name }}, Please find attached invoice {{ invoice.number }} dated {{ invoice.date | date }} for {{ totals.grand | money }}. Thank you, {{ business.name }}*
  - WhatsApp: `Invoice {{ invoice.number }} from {{ business.name }} for {{ totals.grand | money }}. The PDF is attached.`
- **Customer:** *Send invoices to (email)* (several addresses separated by commas; empty = the customer's Email), *CC* and *WhatsApp number* (a 10-digit number is taken as Indian, +91).

### Sending

Save the invoice, then click **Send…** in the editor (or *Send…* on the invoice in History). Everything is filled in from the defaults and can be changed for this one send: another connection, other or extra recipients, a different subject or message.

- **Email tab:** check From, To, CC, Subject and Message → **Send email**. The status shows *Sent to … · commit …* only after Gmail accepted the message. At most 10 recipients per email.
- **WhatsApp tab:**
  - **Share PDF…** (phones, and browsers that support sharing files): opens the share sheet with the PDF and message; choose WhatsApp and the chat.
  - **Open chat:** opens WhatsApp (app or web) with the customer's number and the message, and downloads the PDF. Attach the PDF in the chat, send it, then click **Mark as sent** so it's recorded.

Every send is recorded on the invoice and as a commit, e.g. `Email invoice 339 to accounts@sew.example` (with sender, CC and subject in the commit details) or `Share invoice 339 on WhatsApp with +919876543210`. History shows *emailed 30/11/2026* or *sent on WhatsApp …* on the invoice (point at it for the full list), and the Send dialog lists earlier sends. Recording a send doesn't change the invoice or its version.

**Limits:** each person can send up to `EMAIL_DAILY_LIMIT` emails per day (default 100). Gmail itself allows about 500 per day for a normal account. The PDF must be under 8 MB.

## Data files

All data lives in the private `ledger-data` repository:

```
data/settings.json            locale (en-IN), date format (DD/MM/YYYY), financial-year start month (4 = April)
data/templates.json           business templates (details, numbering, custom fields, design, sending defaults)
data/customers.json           saved customers (incl. invoice email, CC and WhatsApp number)
data/connections.json         email and WhatsApp connections (no passwords: those are in Cloudflare KV)
data/invoices/2025-26.json    invoices dated in that financial year, plus the frozen
data/invoices/2026-27.json    template snapshots those invoices use
```

- Every record has a stable `id`, a `version` (increases on each change), and `createdAt/By`, `updatedAt/By`.
- The Worker also keeps a few fields that the app can't set: `ownerId` (who owns it; missing = the first admin), `sharedWith` (usernames it's shared with), `book` (on invoices: whose bill book the number belongs to) and `sends` (on invoices: the last 50 emails/WhatsApp shares).
- Deleted invoices stay in the file with `deletedAt` set (they appear in *Recently deleted*). *Delete forever* removes them from the file; they remain in Git history.
- Each invoice file also holds a `snapshots` map: the frozen copies of template details + design that its invoices were issued with. Identical copies are stored once.
- `fiscalYearStartMonth` decides how invoices are split into files; set it once and don't change it afterwards.
- PDFs are never stored anywhere.
- People, passwords, sessions, passkeys and invites are **not** in the repository; they're in the Worker's KV store.

You *can* edit these files on GitHub (for example to fix a typo or restore an old version) as long as the result is valid JSON. If a file is broken, the app refuses to load and tells you which file — nothing is overwritten. Avoid editing the data files directly while someone is actively saving in the app (the app will just report a conflict if you do).

## How invoice templates work

A **template** is a business identity: name, address, phone, email, GSTIN, currency, number prefix, default tax rate, payment days, bank details, terms, custom fields, and an **invoice design** written in Jinja-style **Nunjucks** markup. The *Templates* tab shows a live preview with sample data while you edit.

**Variables** (unchanged from the original app):

| Variable | Contents |
|---|---|
| `business.name`, `.address`, `.phone`, `.email`, `.taxid`, `.initials` | From the template |
| `client.name`, `.address`, `.email`, `.taxid` | From the invoice's *Bill to* |
| `invoice.number`, `.date`, `.period`, `.duedate` | Invoice details |
| `items` — loop with `{% for item in items %}` | `item.code`, `item.name`, `item.qty`, `item.rate`, `item.tax`; `{{ loop.index }}` for S.No. |
| `totals.subtotal`, `totals.tax`, `totals.grand` | Calculated (line amount = qty × rate; tax per line) |
| `custom.<key>` | Custom fields (see below) |
| `currency`, `bank`, `terms`, `notes` | Template / invoice values |

**Filters:** `money` (₹1,00,000.00), `date` (30/11/2026; `date('D MMM YYYY')` for other formats — tokens `DD D MM M MMM MMMM YYYY YY`), `nl2br` (line breaks), `rupees` and `paise` (split an amount into Rs. and P. columns), and Nunjucks' `default('…')`.

Example:

```html
<div>{{ business.name }} — GSTIN {{ business.taxid | default('—') }}</div>
{% for item in items %}
  <div>{{ loop.index }}. {{ item.code }} {{ item.name }}: {{ (item.qty * item.rate) | money }}</div>
{% endfor %}
<b>Total {{ totals.grand | rupees }}.{{ totals.grand | paise }}</b>
```

**Starting designs.** *Start from a built-in design* offers **Default**, **PREMNATH (Bill / Cash Memo)** and **Classic (bordered GST style)**. Choosing one copies its markup into the form; edit freely after that. The built-in PREMNATH design prints the business GSTN in the footer under IFSC, and the customer's GSTIN on the second "M/S." line, when they're filled in.

**List items one row per item.** Put the loop around the table row — `{% for item in items %}<tr><td>{{ item.name }}</td>…</tr>{% endfor %}` — rather than looping inside each column with `<br>` between values. With one loop per column, a description that wraps onto a second line pushes the rest of that column out of line with its amounts. The built-in designs all work this way. To keep a fixed-height item area (like PREMNATH's 300px bill book), add a blank row after the loop, as the PREMNATH design does.

**Styling.** Designs can use inline styles, `<style>` blocks, and the original `.pv-*` classes (defined in `invoice.css`). Images (e.g. a logo) should be embedded as `data:` URLs. The invoice page is rendered at a fixed width (the same width as the original desktop preview), so the preview, the PDF and every device look the same; printing reflows to the paper width.

**Fonts.** These fonts are part of Ledger itself (`fonts/`, loaded from the site, never from the internet), so they look the same on every device: **Arial** (the device's own Arial on Windows, Mac and iPhone; Arimo, which has exactly the same letter widths, on Android), **Inter**, **Fraunces** and **Dancing Script** (for signatures, e.g. `font-family:'Dancing Script',cursive`). Any other font in a design is used only if the device making the PDF happens to have it installed, so a PDF made on another device may look different.

**PDFs.** *Download PDF* and *Send* make an A4 PDF holding one sharp picture of the invoice (about 290 dpi, typically 300 KB). Because it's a picture, it looks identical in every PDF viewer, on any phone or computer, with or without internet, and it can't be edited casually. It contains nothing else: no fonts, links, scripts or forms, just the title "Invoice 339". Lines are drawn at the width the design gives them, however the screen of the device making it is scaled, so a PDF made on a phone and one made on a laptop match. Text in it can't be selected or searched; use **Print → Save as PDF** when you need that.

**Safety.** Scripts and event handlers in a design never run, values are escaped automatically, and a design that takes longer than 3 seconds to render (e.g. an endless loop) is stopped. Don't use `| safe` on customer-entered values.

**History stays fixed.** Saving an invoice freezes the template's current details and design into it. When you reopen an old invoice after changing its template, the editor says *"The template has changed since"* and offers **Update to current template** — nothing changes unless you click it and save.

**Deleting a template** hides it from new invoices; existing invoices keep rendering from their frozen copy.

## How custom fields work

Custom fields add anything the built-in fields don't cover (PO number, Account No., IFSC, "Deals In", signature name…).

- **Fixed** fields are filled in once on the template and appear on every invoice from it (PREMNATH uses `deals_in`, `account_no`, `ifsc`, `signature`).
- **Per invoice** fields appear under *Additional details* in the invoice editor and are filled in each time.
- Each field gets a **key** from its label when it's created (e.g. "PO Number" → `po_number`). Use it in the design as `{{ custom.po_number }}`. Renaming the label later keeps the key, so designs keep working.
- Removing a field makes `custom.<key>` blank in new invoices; existing invoices keep their own copy.
- In the template preview, empty fields show "Sample <label>" so you can see where they appear.

## Saving, commits and conflicts

The pill at the top shows the state: **Loading… · Up to date · Saving… · Saved · Conflict detected · Offline · Sign-in required · Save failed**. A save only says *Saved to GitHub* (with a link to the commit) after the commit really exists. Save buttons are disabled while a save is running.

**Unsaved work.** While you edit an invoice or a template, a *draft* is kept on this device. After an accidental refresh or crash you'll see *"Unsaved invoice on this device — Resume / Discard"*. Drafts are clearly marked as not saved, never overwrite GitHub data, and are deleted when you save, discard, or log out.

**Two people editing at once.**
- *Different records* (e.g. Amar edits invoice 330, Priya edits 331): both saves succeed; the Worker applies each change to the latest file.
- *The same record:* the second save is stopped with **Conflict detected**, showing *your version* and *their version* side by side. Choose **Keep editing**, **Discard mine — load theirs**, or **Save mine over theirs**. Nothing is lost either way: the other version stays in Git history.
- *Same invoice number:* if someone takes the number you're using a moment before you save, you'll see *"Invoice number 333 is already used … Use 334?"*.
- The app also checks for changes when you return to the tab and every 2 minutes, and tells you if the invoice you have open was changed by someone else. **Refresh** checks immediately.

**Offline / errors.** If the network, GitHub or your session fails during a save, nothing is reported as saved, your edits stay on screen, and the message says what happened. If an answer was lost after GitHub committed the change, the app detects that and reports it as saved (pressing Save again never creates a duplicate).

**Invoice numbers** continue from the highest number already used with the template's prefix in the same **bill book**, keeping zero-padding (e.g. `INV-009 → INV-010`, `338 → 339`). Each template owner has one bill book per financial year, shared by all their templates and by everyone invoicing from them ([details](#people-roles-and-sharing)). Within a book, the prefix defines the series: templates with the same prefix share it, so two PREMNATH designs without a prefix continue the same numbers. The Worker suggests the next number when you start an invoice and checks again when you save. A number can be used only once per book and financial year, whichever template used it (including invoices in *Recently deleted*); give different businesses different prefixes. *Delete forever* frees the number.

## Finding invoices and GST totals

The **History** tab lists saved invoices. Narrow it down with:

- **Search:** every word must appear in the invoice number, customer name, customer GSTIN, address, item codes or descriptions, notes or billing period (e.g. `narendra pot`).
- **Template**, **period** (this/last month, this/last financial year, or custom dates) and **min/max amount** (the total including tax; both inclusive). **Clear** resets them.
- **Sort** by date, number, amount or when it was last saved.

Above the list, a line shows the **count, taxable value, tax and total** of the invoices shown. **Monthly summary** opens a month-by-month table and a split by tax rate. Two downloads cover the same invoices:

- **Invoices CSV:** one row per invoice (date, number, template, customer, customer GSTIN, taxable value and tax for each rate, totals) plus a total row.
- **Monthly CSV:** one row per month with the same rate columns, plus a total row.

Both open in Excel or Google Sheets (UTF-8, so ₹ and names display correctly). Figures use the same arithmetic as the invoices. Tax is the rate entered on each item and isn't split into CGST/SGST/IGST. Deleted invoices aren't counted. If templates use different currencies, filter by template before adding them up. To keep quotations out of sales totals, pick the bill templates in the template filter.

## Backup and recovery using Git

The `ledger-data` repository **is** the backup: every save is a commit, and nothing is ever lost from Git history.

- **See what changed:** open `ledger-data` on GitHub → *Commits*. Each commit names the action, the user and (for invoices) template, customer, date and total.
- **Look at an old version of a file:** open the file → *History* → pick a commit → *View file*.
- **Restore a file (GitHub website):** in that old version click *Raw*, copy everything, open the current file, click the pencil (Edit), replace the content, and *Commit changes* with a message like `Restore customers.json from <date>`.
- **Restore a file (Git):**
  ```bash
  git clone https://github.com/YOUR-GITHUB-USERNAME/ledger-data.git && cd ledger-data
  git log --oneline -- data/customers.json          # find the good commit
  git checkout <commit> -- data/customers.json
  git commit -m "Restore customers.json" && git push
  ```
- **Recover a permanently deleted invoice:** find the `Permanently delete invoice …` commit, copy that invoice's JSON object (and its snapshot, if missing) from the previous version of the year file back into the current file, and commit.
- **Extra safety copy:** occasionally run `git clone --mirror` of `ledger-data` to a drive you trust, or use *Code → Download ZIP*.

If the app ever says *"A data file can't be read"*, nothing has been changed — restore the last good version of that file as above and click *Try again*.

**What Git doesn't hold:** people, passwords, passkeys, invites and Gmail app passwords live in the Worker's KV store, not in the repository. If they were ever lost (e.g. the KV namespace was deleted), no business data is affected: emergency admins still sign in with their `USERS` password, then invite the others again and paste the Gmail app passwords into the connections again. Records stay owned by the same usernames, so re-invite people with the same usernames.

## Local development and tests

No accounts are needed for local development:

```bash
node tools/dev.mjs            # app on http://localhost:8080, API on http://localhost:8787
```

This runs the real Worker code in Node against a built-in mock of the GitHub API. The mock "repository" is stored as plain files in `.dev-data/repo/` (git-ignored) with a commit log. Dev users: `amar / amar-dev-password` (emergency admin), and `priya / priya-dev-password` and `ravi / ravi-dev-password` (users). The 2-step requirement for admins is off locally; add `--require-mfa` to try it (passkeys work on `localhost`). Emails aren't sent anywhere: each one is saved as an `.eml` file in `.dev-data/outbox/` (open it with any mail program). People, passkeys and app passwords are kept in memory and reset when the dev server restarts. Use `--port`/`--api-port` if those ports are taken, and `--seed migration` to start from migrated data. For manual failure testing it exposes `POST /__dev/fail?status=500&path=/contents/`, `POST /__dev/corrupt?path=data/customers.json`, `POST /__dev/expire-sessions` and `GET /__dev/commits` on the API port (these exist only in the dev server).

**Automated tests** (Node's built-in test runner, no dependencies):

```bash
npm test          # or: node --test "tests/*.test.mjs"
```

They cover the Worker (sign-in, sessions, CORS, path allow-list, stale-write rejection, GitHub error mapping, public/misplaced data repository), roles and sharing (who sees and may change what, bill books and numbering, invites, disabling and removing people), 2-step sign-in (Authenticator codes against the RFC 6238 test vectors, recovery codes, passkey registration and sign-in with real signatures, tampered responses), sending (the email message format, SMTP over TLS against a fake mail server, wrong app passwords, refused recipients, daily limits, app passwords never leaving the Worker), the PDF file (structure, exact cross-references, lossless picture, nothing active inside), fonts served only by the site, the design's true line widths, the data model (filters, numbering, snapshots, conflicts, commit messages), History search and the GST/CSV reports, the template engine as it runs in the browser (PREMNATH, escaping, sandbox), two-person concurrency end-to-end through the real Worker code, the password tool and the migration tool.

**Against a real GitHub repository**, use Wrangler's local mode with a throwaway private repo: put `GITHUB_TOKEN=…`, `USERS=…` and `DATA_KEY=…` in `worker/.dev.vars` (git-ignored), set `ALLOWED_ORIGINS` to include your local site, run `npx wrangler dev` in `worker/`, and serve the app with `LEDGER_API_URL` pointing at it.

## Deploying updates

- **App changes:** push to `main` in the `ledger` repository; the workflow tests and redeploys automatically.
- **Worker changes:** `cd worker && npx wrangler deploy`.
- **Both:** when an update changes how the app and Worker talk to each other, deploy the Worker first, then push the app. An app newer than its Worker says *"The Ledger server (Cloudflare Worker) is older than this app"* and doesn't save anything until the Worker is deployed.
- **Secrets:** `npx wrangler secret put <NAME>` takes effect immediately.
- **Library updates:** `vendor/` holds pinned copies of Nunjucks 3.2.4, html2canvas 1.4.1 and qrcode-generator 2.0.4 (licenses alongside). To update one, download the package tarball from the npm registry, check its `sha512` integrity, and replace the file. `fonts/` holds the woff2 files from the `@fontsource-variable` packages `arimo`, `inter`, `fraunces` and `dancing-script` 5.3.0; each licence file records the package version and integrity.
- **Workflow actions:** Dependabot (`.github/dependabot.yml`) checks monthly and opens one pull request when the GitHub Actions used by the deploy workflow have new versions. Merge it on GitHub; the deploy workflow then runs the tests and publishes, and if anything fails the live site stays as it was.

## Security notes

- The GitHub token exists only as a Cloudflare secret, is limited to the data repository's contents, and is never sent to the browser. Responses from the Worker never include it or GitHub's temporary download URLs.
- **Keep `ledger-data` private.** It contains customer names, addresses, GSTINs (which include PANs), amounts and bank details. A public repository would expose all of it, including history, permanently. As a safety net the Worker checks the repository's visibility and refuses to read or write data while it is public.
- **Who sees what is enforced by the Worker, not the app.** Each person receives only the records they may see, and every change is checked against their role and the record's owner before it's committed. Ownership, sharing, bill books and the send log are set only by the Worker; values sent by a browser for them are ignored.
- Sign-in uses PBKDF2 password hashes (emergency admins in a Cloudflare secret, invited people in KV), rate limiting per IP and per username, and the same error for unknown users and wrong passwords. Use long passwords (12+ characters).
- **2-step sign-in:** passkeys are checked against this site's address, a one-time challenge and the device's signature, so a phishing site can't use them. Authenticator secrets are encrypted with `DATA_KEY`; codes can't be reused; recovery codes are stored only as hashes. Admins can't use Ledger without a second step (unless `REQUIRE_ADMIN_MFA` is `"false"`), can't remove their last one, and a password reset link doesn't skip it.
- Sessions, invite links and sign-in challenges are random 256-bit tokens; only their SHA-256 is stored server-side. Invite links work once and expire after 7 days. Logging out revokes the session on the server; changing a password, disabling or removing someone, or resetting their 2-step sign-in revokes all of their sessions.
- **Sending:** Gmail app passwords are encrypted with `DATA_KEY` in KV, are never written to Git and never sent to any browser, not even an admin's. Mail goes to Gmail over TLS (port 465). Email headers are built so that subjects and names can't add recipients, there are at most 10 recipients per email and a daily limit per person, and the attachment must be a real PDF. Use a Gmail account just for invoices, because an app password also gives access to that mailbox.
- The API only answers the site in `ALLOWED_ORIGINS`, only reads/writes Ledger's data files, rejects invalid JSON, and sets the commit author itself.
- The app's Content-Security-Policy allows scripts, styles and fonts only from the site itself (no inline scripts, no `eval`, nothing from CDNs or Google Fonts), so using Ledger sends nothing to any third party. Templates render in an isolated Web Worker and display in a script-less sandbox; email and WhatsApp texts are rendered the same way and only ever shown and sent as plain text. The app refuses to run inside another site's frame.
- PDFs are a single picture plus a title: nothing in them can run, link anywhere or be filled in.
- Why tokens instead of cookies: `github.io` and `workers.dev` are different sites and Safari blocks cross-site cookies. If you later serve both from your own domain, cookie sessions become possible.
- Don't paste untrusted templates from the internet; a design can still display (and its author could have embedded) anything.

## Free-tier limits

| Service | Free allowance | Typical use for a few people |
|---|---|---|
| GitHub Pages | 1 GB site, ~100 GB/month | < 1 MB site |
| GitHub API | 5,000 requests/hour per token | a few hundred per day |
| Cloudflare Workers | 100,000 requests/day, 10 ms CPU each | a few hundred per day |
| Workers KV | 100,000 reads + 1,000 writes per day | a few reads per request; a few writes per sign-in, one per email |
| Gmail | about 500 emails/day per account | well under that |

Cost: **₹0**.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Wrangler: "Required Worker name missing" | Run the command inside the `worker` folder, where `wrangler.toml` is. |
| `git push` rejected: "refusing to allow a Personal Access Token to create or update workflow … without `workflow` scope" | The token Git uses can't change `.github/workflows/`. Use a token with the **workflow** scope (classic) or **Workflows: Read and write** (fine-grained), or sign in to Git through the browser. Don't add this permission to the Worker's token. |
| Actions: "Get Pages site failed … Not Found" | Pages isn't switched on: app repository → **Settings → Pages → Source: GitHub Actions**, then re-run the workflow. |
| "Server is not configured: GITHUB_TOKEN is missing" | In `worker/` run exactly `npx wrangler secret put GITHUB_TOKEN` and paste the token only at the *"Enter a secret value"* prompt. If you pasted the token as the secret's name (`npx wrangler secret list` shows a `github_pat_…` name), delete that secret and regenerate the token, because names aren't hidden. |
| Sign-in: "USERS secret is missing or invalid JSON" | The `USERS` value isn't one complete line of JSON (often only part of it was pasted). Run `node hash-password.mjs` in `worker/` and let it save. |
| "The data repository … is public" | Make `ledger-data` private (its **Settings → General → Danger Zone → Change visibility**), then *Try again*. |
| "Ledger's files must be inside a folder named data" | Move the files in `ledger-data` into `data/` (see [migration step 3](#moving-from-the-old-ledger-migration)). |
| "Ledger isn't configured yet" | Set the `LEDGER_API_URL` variable in the app repository and re-run the Pages workflow. |
| Sign-in shows "Can't reach the Ledger server" | Check the Worker URL (`…/api/health`), and that `ALLOWED_ORIGINS` is exactly `https://YOUR-GITHUB-USERNAME.github.io`. Redeploy the Worker after editing `wrangler.toml`. |
| "Too many sign-in attempts" | Wait a minute. |
| "The server's GitHub token is invalid or expired" | [Rotate the token](#secrets-and-settings-reference). |
| "…token doesn't have access…" / "repository or branch not found" | Check `GITHUB_OWNER`/`GITHUB_REPO`/`GITHUB_BRANCH` and that the token includes `ledger-data` with Contents read & write. |
| "A data file can't be read" | [Restore the last good version](#backup-and-recovery-using-git) of the named file. |
| "The Ledger server (Cloudflare Worker) is older than this app" | Deploy the Worker: `npx wrangler deploy` in `worker/`. |
| "Server is not configured: DATA_KEY is missing" / "…must be 32 random bytes" | Create it as in [step 3](#3-deploy-the-worker-cloudflare). |
| "A stored secret can't be read (was DATA_KEY changed?)" | `DATA_KEY` was replaced. Put the old one back if you still have it; otherwise set up Authenticator apps again (another admin's *Reset 2-step*, or the [lost-phone steps](#sign-in-security-passkeys-authenticator-recovery-codes)) and paste the Gmail app passwords into the connections again. |
| "Admins need a passkey or an Authenticator app" | Expected for admins: set one up on the screen shown (or in *Settings → Sign-in security*). |
| Lost phone / no second step available | See [Lost phone](#sign-in-security-passkeys-authenticator-recovery-codes). |
| "This passkey belongs to a different site" / passkey not offered | Passkeys only work on the address they were made on. Sign in with your password and add a passkey again on this site. |
| "This link has expired or was already used" | An admin creates a *New invite link* / *Password reset link* in *Settings → People*. |
| "The mail server didn't accept the sign-in for …" | Google refused the app password: check 2-Step Verification is still on for that Gmail account, create a new app password, and paste it into the connection (*Edit*). |
| "No app password is saved for …" | *Settings → Connections → Edit* and paste the app password (an admin, if the connection was shared with you). |
| "Couldn't talk to the mail server" / "didn't answer in time" | Gmail or the network had a problem; nothing was sent. Try again in a minute. |
| "You've sent 100 emails today" | The daily limit per person; try tomorrow, or raise `EMAIL_DAILY_LIMIT` in `wrangler.toml` and redeploy. |
| No *Share PDF…* button on WhatsApp | This browser can't share files (most desktop browsers). Use **Open chat**, attach the downloaded PDF, then *Mark as sent*. |
| Download PDF fails | Use **Print → Save as PDF** (also gives selectable text). |
| Signature or text in a different font in the PDF | The design uses a font that isn't part of Ledger; use Arial, Inter, Fraunces or Dancing Script (see [How invoice templates work](#how-invoice-templates-work)). |
| Item rows don't line up when a description wraps | The design loops inside each column; change it to one table row per item (see [How invoice templates work](#how-invoice-templates-work)). The migration tool does this automatically for the old PREMNATH designs. |

## Project structure

```
index.html            app shell + Content-Security-Policy
styles.css            app styles (the original Ledger look)
invoice.css           invoice document styles, used inside the preview/print/PDF frame
fonts.css, fonts/     the fonts used by the app and invoices (served by the site) + licenses
config.js             Worker URL (filled in by the deploy workflow)
js/app.js             user interface
js/store.js           data-access layer: all API calls, caching and conflict handling
js/model.js           data model shared with the Worker: schemas, permissions, snapshots, numbering,
                      operations, commit messages, sending defaults
js/render.js          rendering, sandboxed preview, print, PDF (picture + PDF file writer)
js/render-worker.js   Nunjucks, isolated in a Web Worker
js/filters.js         template filters (money, date, nl2br, rupees, paise)
js/layouts.js         built-in designs: Default, PREMNATH, Classic
vendor/               nunjucks, html2canvas, qrcode-generator (pinned) + licenses
worker/worker.js      Cloudflare Worker entry: routes, CORS, who may call what
worker/auth.js        people, passwords, sessions, invites
worker/mfa.js         passkeys (WebAuthn), Authenticator codes (TOTP), recovery codes
worker/data.js        per-person filtered reads; checks and applies every change; numbering
worker/github.js      the only code that talks to GitHub; private-repository check
worker/send.js        connections' app passwords, sending email, send log
worker/mail.js        email message builder and SMTP client (Gmail over TLS)
worker/common.js      shared helpers, encryption with DATA_KEY
worker/wrangler.toml.example, worker/hash-password.mjs
tools/dev.mjs         local development server (real Worker code + mock GitHub + fake mail server)
tools/mock-github.mjs mock GitHub API used by tests and dev server
tools/fake-smtp.mjs   fake mail server used by tests and dev server
tools/migrate-from-v2.mjs   one-time import from the old app
tools/build-config.mjs      writes the Worker URL at deploy time
tests/                automated tests (node --test)
.github/workflows/pages.yml  GitHub Pages deployment
.github/dependabot.yml       monthly update check for the workflow's actions
```
