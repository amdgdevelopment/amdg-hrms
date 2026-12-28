# AMDG HR

One portal for many companies: staff records with 3:4 photos, QR attendance with a location check, leave with
approvals, calendar, announcements, ID cards, Excel/PDF reports, an audit log, subscriptions and email notifications.

## Run it

```
npm install
copy .env.example .env      # then edit .env
npm start                    # compiles the TypeScript, then starts the server
```

Requires Node 26. The console prints a `localhost` address for this PC and a **LAN address**
(e.g. `http://192.168.1.20:3000`) for phones on the same Wi-Fi.

Set these in `.env` **before the first start**: `PLATFORM_ADMIN_EMAIL` and `PLATFORM_ADMIN_PASSWORD`
(the main administrator is created only once).

`npm run seed:demo` adds a test company (code `demo`, `admin@amdghr.local` / `Demo@12345`, plus sample staff).
Do **not** use it on a real deployment.

The address itself (`/`) shows a public homepage that explains the portal and lists the active plans.

## Who does what

| Who | Signs in at | Does |
|---|---|---|
| Main administrator | `/platform` | companies, plans, payments, company administrators, support access |
| Company administrator | `/login` with the company code | staff, settings, office location, attendance, leave |
| Staff | `/login` with the company code | own profile, attendance, leave |

Each company's data is kept apart: its own SQLite file, or its own Postgres schema.

### A new company

1. The company administrator opens `/register`, chooses a **company code** (e.g. `acme-traders`) and gets a free trial
   (`TRIAL_DAYS`, default 14).
2. In **Settings**: office timings, working days, leave types, and the office location on the map.
3. In **Staff**: add people. Choose each photo and drag or zoom it inside the 3:4 frame. New staff get a temporary
   password, by email if email is set up.

Set `ALLOW_SIGNUP=0` to close public registration; the main administrator then adds companies.

### Main administrator

Change the password at first sign-in. Open a company to suspend or reactivate it, change its plan or dates, record a
payment, or add and reset its administrators. **Support access** lets you manage that company's staff, settings and
location as its administrator; the company's audit log records your email.

## Subscriptions

A company is on **trial**, **active** (paid), **expired** or **suspended**. Expired and suspended companies cannot
use the portal. Each plan limits the number of active staff. Starting plans, editable under *Platform → Plans*:

| Plan | Active staff | Price per month (₹) |
|---|---|---|
| Starter | 25 | 999 |
| Business | 100 | 2999 |
| Enterprise | 1000 | 7999 |

There is no payment gateway: collect the money yourself, then record it on the company's page, which extends the
paid-until date.

## Email (Google SMTP)

1. On the Google account that will send mail, turn on **2-Step Verification**.
2. *Google Account → Security → App passwords*: create one.
3. In `.env` set `SMTP_USER` (the Gmail address), `SMTP_PASS` (the app password) and `APP_URL` (the portal's public
   address, used for links in emails). Restart.
4. Check with *Platform → Email → send a test*.

Mail covers new accounts and password resets, the portal's notifications, sign-up, payments, suspension and renewal
reminders (3 days before the end date). Messages are queued and retried up to 5 times. Each company can switch
notification emails off in its Settings. Gmail limits how many messages an account can send per day, so use a
dedicated mail service once you have many companies.

## Daily attendance

1. Company administrator → **Attendance QR** → *Start check-in* (or check-out). Put that page on an office screen.
2. Staff scan the QR with their normal **phone camera**, sign in if asked, and the check-in is recorded.
3. The QR changes every 45 s (30–60 s, configurable). Old screenshots, expired codes, repeat scans and the
   permanent ID-card QR are all rejected by the server.

Staff can also open **Mark attendance** in the portal (menu or dashboard button) for a **live camera scanner**.
Browsers only allow live camera access on HTTPS pages, so the portal also serves a secure address
(`https://<office-ip>:3443`, printed at start-up, certificate created automatically in `data/tls`).
Each phone shows a one-time certificate warning (Advanced → Proceed); after that the scanner works.
If the camera can't be used there is a "take a photo of the QR" fallback. The server validates every scan.
Open port 3443 in Windows Firewall as well as 3000. Set `HTTPS_PORT=0` in `.env` to turn HTTPS off.

Set `PUBLIC_BASE_URL` in `.env` if the auto-detected LAN address is wrong.
**Same-location check** (Settings → on by default): the Administrator's QR screen shares its location, and a scan only counts if the
phone is within the allowed distance (default 150 m). Staff phones are asked to share their location when they scan; the position at that moment (and the distance) is saved with the
attendance record and shown to Administration on the dashboard (map and table). Positions are only collected at scan time, never tracked continuously. This needs HTTPS (the portal's secure address, or the Vercel URL). The QR screen should be
a phone/tablet or a PC with good location accuracy. It is a strong deterrent, not a guarantee: phones with spoofed GPS can fool any
browser-based check, and the rotating QR still has to be scanned from the screen. Administration can record approved off-site duty manually.

**Choosing the office on a map:** *Settings → Choose the office location on the map* lets Administration search an address, click the
map or drag the pin, and see the allowed-distance ring, then **Save settings**. The map uses OpenStreetMap tiles and OpenStreetMap's
address search, so the Administrator's browser contacts those services (light, occasional use is within their policy; for heavy use
switch to a paid tile provider). Leaflet (BSD licence) is bundled in `public/vendor/leaflet`.

Optional: *Settings → Office network check* limits marking to the office Wi-Fi (prefixes such as `192.168.1.`).

## Connect the Google Sheet

Each company connects its own sheet. The portal database is the main record; each check-in/out is also pushed to your sheet
(`Attendance` tab, one row per employee per day, check-out updates the same row).
If Google can't be reached, records wait in a queue and are retried every 2 minutes.

1. Open the sheet → **Extensions → Apps Script**.
2. Paste all of `google-apps-script/Code.gs`, change `SECRET` to a long random text, save.
3. **Deploy → New deployment → Web app** · Execute as **Me** · Access **Anyone** → Deploy → authorise → copy the URL.
4. Portal → **Settings → Google Sheet**: paste the URL and the same secret → Save → **Test connection**.
5. Existing records can be sent with *Attendance → Resend month*.

"Anyone" access only means the URL is reachable; every request must carry your secret or it is refused.
Keep the URL and secret private.

## Move to another database

*Platform → Database* (main administrator) copies the whole platform, from SQLite or Postgres, into another
**Postgres** database: platform data, every company and the uploaded files, with the same ids.

1. Create an empty Postgres database. Run this when nobody is using the portal: changes made during the copy may
   be missed.
2. **Test connection**, then **Copy** (asks for your password). The page compares row counts table by table.
3. Set `DATABASE_URL` in `.env` (or your host's variables) to the new database and restart. Remove
   `DATABASE_URL_UNPOOLED`, `POSTGRES_URL` and `DB_DRIVER` if set, as they can override it. If you set
   `SESSION_SECRET`, keep it the same; otherwise the key stored in the database is copied. Everyone signs in again.

The current database is only read, and nothing switches by itself. A target that already holds AMDG HR data is
refused, and a failed copy leaves the target unchanged. The connection string is never saved or logged. Copying to
SQLite is not supported. On Vercel the copy must finish within the request limit (30 s, see `vercel.json`); for more
data, run the portal on a PC with `DATABASE_URL` set to the current database and copy from there.

## Deploy to Vercel (cloud)

The same code runs on Vercel with a hosted Postgres instead of the local files:

1. Push the repo to GitHub and import it in Vercel (framework: *Other*; `vercel.json` sets the build
   command, `npm run build`).
2. **Storage → Create → Neon (Postgres)** and connect it to the project. This adds `DATABASE_URL`.
3. Add the variables from `.env.example`: `SESSION_SECRET`, `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD`,
   `SMTP_USER`, `SMTP_PASS`, `APP_URL`, `TZ_NAME`.
4. Deploy. The first start creates the tables and the main administrator.

Uploads are stored in the database and limited to 4 MB. Vercel has no always-running process, so renewal reminders
and timed retries do not run there: queued email goes out when the next message is sent. Use an always-on server if
you need reminders.

## Roles inside a company (Designation is just a job title)

| | Administration | Director | Asst. Director | Staff |
|---|---|---|---|---|
| Staff records | full | view | view | own profile |
| Attendance | all, manual correction | all | all | own |
| Leave approval | override / manage | yes | yes | – |
| Calendar | manage | view | view | view |
| Settings, permissions, audit | full | – | – | – |

Export / report rights for Director, Assistant Director and Staff are switchable in *Settings → Permissions*.
Leave workflow is switchable in *Settings*: Assistant Director → Director (default) or either one.

## Data and security

- Local data is in `data/` (`platform.db` and one file per company in `data/tenants/`). Uploaded files are stored inside
  these databases. **Back the folder up regularly.** `DATA_DIR` moves it.
- Passwords are bcrypt-hashed; forms are CSRF-protected; sessions are server-side; failed logins are throttled.
- The server speaks plain HTTP on port 3000. For access over the internet, put it behind an HTTPS reverse proxy and
  set `TRUST_PROXY=1`.
- All companies share one timezone, `TZ_NAME` (default `Asia/Kolkata`).

## Not included yet

- Online payments.
- Email address verification at sign-up, and self-service password reset (an administrator resets passwords).
- More than one office location per company.
- Moving data from an older single-company install.

## Code

Everything is TypeScript. `src/`, `scripts/` and `server.ts` compile to `dist/`; the browser scripts in `client/`
compile to `public/js/`. Both outputs are generated, so edit the `.ts` files. `api/index.js` stays JavaScript because
Vercel looks for functions before the build runs.

- `npm run build` compiles everything.
- `npm run typecheck` checks the types without writing files.

## Tests

`npm test` builds, then runs both suites against an in-memory Postgres. To test on SQLite, set `DB_DRIVER=sqlite`,
run `npm run build`, then `node dist/scripts/smoke.js` and `node dist/scripts/tenancy.js` one at a time, each with its
own empty `DATA_DIR`.
