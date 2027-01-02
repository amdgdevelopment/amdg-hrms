# AMDG HRMS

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

Pages have a light and a dark theme: they follow the device until the sun/moon button is used, then the choice is kept in that browser. The QR screen, ID card, PDFs, emails and printing stay light.

## What is new

- **Plan cards.** Plans show as side-scrolling cards with price, original price, saving and features.
- **Plan requests.** A company asks for a plan; the super admin collects payment and approves it.
- **Features per plan.** The super admin chooses which parts of the portal each plan includes.
- **Super admin dashboard.** Graphs, finance statements and a list of users across all companies.
- **Export.** Attendance and reports as Excel, CSV or PDF; finance statements too.
- **Import.** Attendance from CSV or Excel; past payments for the super admin.
- **Less email.** Only new announcements and approved leave, plus account and security messages.
- **Sign-ins and billing periods.** Administration sees each person's sign-ins and sign-outs per day; a plan can be sold monthly, quarterly or annually.
- **Motion.** The home page has smooth scrolling, a header that becomes a floating pill, a moving strip of feature names and feature cards that slide sideways. Signed-in screens only have gentle entrances and button feedback. See "Motion" below.

## Who does what

| Who | Signs in at | In short |
|---|---|---|
| Super admin (main administrator) | `/platform` | runs the platform: companies, plans, payments, finance |
| Administration (company administrator) | `/login` with the company code | runs one company: staff, settings, attendance, leave |
| Director | `/login` with the company code | oversees staff and attendance, approves leave |
| Asst. Director | `/login` with the company code | oversees staff and attendance, recommends leave |
| Staff | `/login` with the company code | own profile, attendance and leave |

Each company's data is kept apart: its own SQLite file, or its own Postgres schema. A job title (designation) does not
change what someone can do; only the role does.

### Super admin

| Page | What it is for |
|---|---|
| Companies | add, suspend or reactivate a company; change its plan or dates; record a payment; add or reset its administrators |
| Plans | add, edit, order or hide plan cards; set price, original price, staff limit, features and included modules |
| Plan requests | approve (choose monthly, quarterly or annual, and the amount) or reject a company's request; set the contact email and phone shown to companies |
| Dashboard | company counts, collections, pending requests, renewals due, graphs |
| Finance | collections by month, quarter, financial year (April to March), company and plan; export; import past payments, with undo |
| Users | read-only list of every company's users, with search, filters and sorting |
| Administrators, Email, Database | other super admins, test email, copy to another database |

**Support access** (from a company's page) lets the super admin manage that company's staff, settings and location as
its administrator; the company's audit log records the super admin's email. Finance figures cover subscription payments
only: the portal keeps no expenses or payroll. A recorded payment cannot be edited; only an imported batch can be undone.

### Administration (company administrator)

- **Staff:** add, edit, disable or delete people; set roles and work schedules; upload documents; reset passwords.
- **Attendance:** show the check-in / check-out QR, see and correct records, review correction requests, export, and
  import from CSV or Excel.
- **Leave:** see all applications, override a decision, cancel or delete, and approve a Director's leave.
- **Company:** calendar and holidays, announcements, office timings and location, leave types, permissions, audit
  log.
- **Subscription:** see the current plan and payments, and request a plan (also after it expires).

### Director

- View staff records and everyone's attendance.
- Approve, reject or ask for clarification on leave, including an Asst. Director's.
- View reports and export them (switchable in *Settings → Permissions*).
- Mark own attendance, apply for leave, open the ID card, directory, calendar and announcements.

### Asst. Director

- View staff records and everyone's attendance.
- Recommend or decide leave, as set by the leave workflow in *Settings*.
- View reports. Export is off unless Administration switches it on.
- Mark own attendance, apply for leave, open the ID card, directory, calendar and announcements.

### Staff

- Mark attendance by scanning the office QR; see own attendance and ask for a correction.
- Apply for leave, follow its status, answer a clarification and cancel it.
- Update own mobile number, address, emergency contact and photo; open the ID card.
- See the directory, calendar, announcements and notifications.
- Export own attendance and leave (switchable in *Settings → Permissions*).

### Side by side

| | Administration | Director | Asst. Director | Staff |
|---|---|---|---|---|
| Staff records | full | view | view | own profile |
| Attendance | all, manual correction, import | all | all | own |
| Leave approval | override / manage | yes | yes | – |
| Announcements | post and delete | view | view | view |
| Calendar | manage | view | view | view |
| Export (default) | yes | yes | off | own records |
| Settings, permissions, audit, subscription | full | – | – | – |

**Leave workflow:** by default the Asst. Director recommends and the Director decides (the Director may also decide
directly); *Settings* can let either one decide. An Asst. Director's leave goes to the Director, a Director's to
Administration, and Administration's own to the Director or Asst. Director. Administration can override any other
person's application. Nobody approves their own leave.

A part of the portal that the company's plan does not include is hidden from every role.

### A new company

1. The company administrator opens `/register`, chooses a **company code** (e.g. `acme-traders`) and gets a free trial
   (`TRIAL_DAYS`, default 14). When it ends the company stays on the **Free** plan (up to 5 active staff).
2. In **Settings**: office timings, working days, leave types, and the office location on the map.
3. In **Staff**: add people. Choose each photo and drag or zoom it inside the 3:4 frame. New staff get a temporary
   password, by email if email is set up.

Set `ALLOW_SIGNUP=0` to close public registration; the main administrator then adds companies.

### Super admin sign-in and accounts

Change the password at first sign-in.

- **Sign-in code.** While email is set up, the password is followed by a 6-digit code sent to the administrator's
  address: valid 1 minute, one use, 5 tries, at most one a minute and 5 unused codes an hour. If the code cannot be
  sent, nobody is signed in. To get back in when email is broken, set `PLATFORM_2FA=0` on the server and restart.
- **Own email address** (*Password* page): needs the current password and takes effect only when the link sent to the
  new address (valid 1 hour) is confirmed. The old address is told, and other sessions are signed out.
- **Other main administrators** (*Administrators*): add, reset a password, disable or enable. A disabled account is
  signed out and can neither sign in nor reset its password. You cannot disable yourself.

## Subscriptions

A company is on **trial**, **active** (paid), **free** or **suspended**. Suspended companies cannot use the portal.
Each plan limits the number of active accounts, administrators included. Starting plans, editable under
*Platform → Plans*:

| Plan | Active staff | Price per month (₹) |
|---|---|---|
| Free | 5 | 0 |
| Starter | 25 | 999 |
| Business | 100 | 2999 |
| Enterprise | 1000 | 7999 |

### The Free plan

- A company is **free** when it is on the Free plan, or when its trial and paid dates have passed (companies that had
  expired before this plan existed included). This is worked out when read: no company record is changed.
- A trial is of the cheapest offered paid plan. A company the main administrator adds on Free has no trial.
- The limit applies wherever an account is added or reactivated. It takes no payments or plan requests, and stays at
  ₹0 with no quarterly or annual price. Its staff limit and modules (all, to start with) can be edited.
- A free company with more than 5 active accounts loses nothing, but only its administrator can work, and only on the
  staff list and profiles (to deactivate people), the Subscription page and signing out. Everyone else sees a notice.
  Full access returns at 5 or fewer, or on payment.
- The plan is marked by the `free_plan_id` platform setting, not by its price. It is added once at start-up, on new
  and existing installs. An existing plan named Free is used only if it costs ₹0; otherwise "Free (5 staff)" is made.

A plan's card (tagline, original price, feature lines, position) and the modules it includes are set under
*Platform → Plans*: QR attendance, leave, announcements, reports/export/import, ID cards and email
notifications. A free trial has every module; otherwise the company's plan (Free included) decides. A module that is off is refused, and its
data is kept. Staff records, calendar, settings, audit log, the subscription page and security emails are always on.

There is no payment gateway. A company administrator asks for a plan on the *Subscription* page (also when free);
collect the money yourself, then approve it under *Platform → Plan requests*, which records the payment and extends the
paid-until date. A payment can also be recorded on the company's page. Past payments can be imported under *Finance*;
an import changes no company and can be undone.

## Attendance export and import

Attendance can be exported as Excel, CSV or PDF (up to 31 days; staff only their own). The company administrator can
import it from CSV or Excel using the template (up to 1000 rows, 1 MB): check the file first; one bad row imports
nothing; days already recorded are skipped unless *Overwrite* is ticked. PDF import is not supported.

## Email (Google SMTP)

1. On the Google account that will send mail, turn on **2-Step Verification**.
2. *Google Account → Security → App passwords*: create one.
3. In `.env` set `SMTP_USER` (the Gmail address), `SMTP_PASS` (the app password) and `APP_URL` (the portal's public
   address, used for links in emails). Restart. Password reset and email verification links need all three; the
   server warns at start-up when `APP_URL` is missing.
4. Check with *Platform → Email → send a test*.

Mail covers new accounts and password resets, sign-up, new announcements and approved leave. Nothing else is
emailed. Every message has a themed HTML form (`src/emailTemplate.ts`)
with the plain text beside it. Messages are queued and retried up to 5 times. Each company can switch
notification emails off in its Settings. Gmail limits how many messages an account can send per day, so use a
dedicated mail service once you have many companies.

### Forgotten passwords and email verification

- **Forgot password** (`/forgot`, and `/platform/forgot` for the main administrator) emails a link that works once,
  for 30 minutes. The reply is the same whether or not the account exists. An account needs an email address;
  without one, or without email set up, an administrator resets the password as before.
- A company that registers itself must **verify its email address** (link valid 24 hours) before it can add staff.
  It can sign in and set up Settings meanwhile, send the link again or correct the address. The main administrator
  can verify a company by hand. Companies added by the main administrator, and those registered while email links
  were unavailable, need no verification.
- Links are sent at once and are never stored; only a hash is kept. A link that fails to send is not retried: ask
  for a new one. At most one a minute and three an hour per account.

## Notifications and reminders

Shown in the portal. Only a new announcement and approved leave are also emailed, when email is set up, the company's
Settings allow it and its plan includes email notifications.

| When | Who |
|---|---|
| Leave applied | approvers, administrators, and the applicant (confirmation) |
| Leave decided, or cancelled by Administration | the applicant |
| First check-in of a day is late | that person, at once |
| Attendance not marked 30 minutes after their start + grace | that person |
| Missed check-out | that person, the next morning |
| Not-marked and late staff | administrators, one list a day, once everyone expected that day is due |
| Holiday | everyone it applies to, the day before |

Times and work days are each person's own (see Work schedules); a holiday notice goes out from that person's start
time. Attendance reminders are not sent on weekly offs, nor on a person's holiday (company-wide, or their own department's),
nor to people on approved leave (so a check-out missed on the last day before a day off is not chased). Half-day leave:
with the first half off there is no late or not-marked notice that day; with the second half off the morning is worked,
so both are sent. A half day does not stop the missed check-out notice, neither the next morning for that day (a
check-in without a check-out is still an incomplete record) nor on it for the day before. Each is sent once; after downtime only the current day's (and
yesterday's missed check-outs) are sent. An always-on server sends timed reminders itself; on Vercel they need the
scheduled job below (the leave and late check-in notifications work without it).

### Timed reminders on Vercel

`.github/workflows/reminders.yml` calls `POST /cron/tick` every 10 minutes. That runs the attendance and holiday
reminders, and sends queued email.

1. Make a long random secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. Vercel → project → **Settings → Environment Variables**: add `CRON_SECRET` with that value, then redeploy.
3. GitHub → repository → **Settings → Secrets and variables → Actions**: add the secret `CRON_SECRET`, same value.
4. **Actions → Reminders → Run workflow** to check it. A green run means the portal accepted the call.

Without the GitHub secret the workflow does nothing. The address in the workflow is `https://amdg-hrms.vercel.app`;
change it for another deployment. Limits: GitHub may start runs late or skip some, so a reminder can arrive late or,
after a long gap, not at all; scheduled workflows are switched off after 60 days without repository activity (turn
them on again in **Actions**); times in the schedule are UTC, reminder times use `TZ_NAME`.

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

## Work schedules

Each person can have their own check-in time, check-out time and weekly work days, set by the company administrator
on the profile (*Staff → open the person → Work schedule*). Others who can open the profile see them read-only.

- A change starts on its **effective date** (today or later) and lasts until the next one. Saving the same date again
  replaces it. **Reset to default** returns to the organisation default from that date.
- Anything left unset follows *Settings* (office start, office end, working days).
- Late / early flags, weekly offs, leave day counts, the dashboard and the reminders use the person's schedule.
  A change starting today recalculates today's flags; past flags and leave days already stored are not recalculated.
- Approved leave that spans a weekly off or a holiday shows **W** or **H** on those days, not **L**. This also
  changes how past months appear in the register and reports.
- A department's holiday applies to that department only: in the register, reports, dashboard, reminders and leave
  day counts. Day counts already saved on applications are never recalculated.

Limits: one start and end time per person (not per weekday); grace period and half-day hours are the same for
everyone; no overnight shifts, backdating or bulk editing; an upcoming change can be replaced but not deleted.

## Employee ID

Generated as `<prefix>-0001`. The company administrator can change it on the staff edit form (1-20 letters, numbers,
`.`, `_`, `-`; unique in the company whatever the letter case). It also signs the person in. After a change, print the
ID card again.

## ID cards

A card has a front and a back, on screen and in the PDF. The back shows blood group, mobile, date of birth, address,
emergency contact, "If found, please return to" (set *Return address* and *Return phone* in **Settings**) and a
signature line. Blood group is set by the company administrator on the staff form.

**Logo.** The company administrator can upload one (PNG, JPG or WebP, up to 2 MB; SVG is not accepted). It is fitted
into 400 x 400 without enlarging, kept as PNG with its transparency, and used on the card and PDF in place of the
AMDG emblem.

**The QR on the card** opens a page at `/id/<company code>.<id>.<signature>`; it needs no sign-in and never marks
attendance.

| Who scans | Sees |
|---|---|
| Anyone with the card | name, photo, company and logo, designation, active or inactive, blood group, emergency contact |
| The company's administrator, or the card's owner, signed in | also address, mobile, date of birth |

- Set `APP_URL` to the portal's public address **before printing cards**. Without it (and `PUBLIC_BASE_URL`) the QR
  carries the address the card was opened on.
- The link is signed with `SESSION_SECRET` (or the key kept in the database). Changing that key stops every printed
  card from working.
- The link does not expire, and one card cannot be cancelled on its own: someone holding a lost card, or a photo of
  it, can still see the public details. Deleting the person ends it; deactivating shows them as inactive.
- A suspended company shows nothing. After a trial or subscription ends, or on a Free plan over its limit, the page
  still works, also when the plan leaves out ID cards, so that emergency details stay available.
- Not indexed, not cached, and limited to 200 requests per address in 10 minutes (counted per server process).
- Cards printed before this change carry a plain text code (`HR-ID:...`) that opens nothing: print them again.

## Google Sheet sync (removed)

The portal no longer sends anything to Google Sheets. Data already sent stays in the company's own Sheet; the company
can delete it, together with the Apps Script deployment (*Extensions → Apps Script → Deploy → Manage deployments*).
Use *Export* for Excel, CSV or PDF files.

## Move to another database

*Platform → Database* (main administrator) copies the whole platform, from SQLite or Postgres, into another
**Postgres** database: platform data, every company and the uploaded files, with the same ids.

1. Create an empty Postgres database. Run this when nobody is using the portal: changes made during the copy may
   be missed.
2. **Test connection**, then **Copy** (asks for your password). The page compares row counts table by table.
3. Set `DATABASE_URL` in `.env` (or your host's variables) to the new database and restart. Remove
   `DATABASE_URL_UNPOOLED`, `POSTGRES_URL` and `DB_DRIVER` if set, as they can override it. If you set
   `SESSION_SECRET`, keep it the same; otherwise the key stored in the database is copied. Everyone signs in again.

The current database is only read, and nothing switches by itself. A target that already holds AMDG HRMS data is
refused, and a failed copy leaves the target unchanged. The connection string is never saved or logged. Copying to
SQLite is not supported. On Vercel the copy must finish within the request limit (30 s, see `vercel.json`); for more
data, run the portal on a PC with `DATABASE_URL` set to the current database and copy from there.

## Deploy to Vercel (cloud)

The same code runs on Vercel with a hosted Postgres instead of the local files:

1. Push the repo to GitHub and import it in Vercel (framework: *Other*; `vercel.json` sets the build
   command, `npm run build`).
2. Create a **Supabase** project. Under **Connect**, copy the **Session pooler** connection string (port 5432) and put
   your database password in it.
3. In Vercel add it as `DATABASE_URL`, with the variables from `.env.example`: `SESSION_SECRET`,
   `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD`, `SMTP_USER`, `SMTP_PASS`, `APP_URL`, `TZ_NAME`.
4. Deploy. The first start creates the tables and the main administrator.

**Do not use Supabase's Transaction pooler (port 6543).** The portal names each company's schema inside every
transaction, but it also sets up its connection when it opens it, and it is not tested behind a transaction pooler. If you connected Supabase
through Vercel's integration, its `POSTGRES_URL` usually points at port 6543: set `DATABASE_URL` yourself, which
takes priority.

Uploads are stored in the database and limited to 4 MB. Vercel has no always-running process: set up
*Timed reminders on Vercel* (above) for reminders and retries of queued email.

## Data and security

- Local data is in `data/` (`platform.db` and one file per company in `data/tenants/`). Uploaded files are stored inside
  these databases. **Back the folder up regularly.** `DATA_DIR` moves it.
- Passwords are bcrypt-hashed; forms are CSRF-protected; sessions are server-side; failed logins are throttled.
- The server speaks plain HTTP on port 3000. For access over the internet, put it behind an HTTPS reverse proxy and
  set `TRUST_PROXY=1`.
- All companies share one timezone, `TZ_NAME` (default `Asia/Kolkata`).

### How companies are kept apart

- Every database call runs for one scope: one company, or the platform database (companies, plans, payments,
  sessions, email queue). A signed-in request takes the company from its login session. Pages used without signing
  in take it from the company code or emailed link, and the main administrator from the company chosen in the
  console.
- There is no default. A call with no scope selected fails and shows the error page; the platform database is used
  only where the code asks for it (`tenant.platform`).
- A transaction stays in the scope it started in; a statement for any other scope is refused.
- Postgres: the connection starts with an empty `search_path`. Each query runs in a transaction that names the
  company's schema with `SET LOCAL`, which Postgres drops at `COMMIT` / `ROLLBACK`. A query that gets no answer in
  60 seconds ends the connection, so a late answer cannot reach the next query. It may still have been carried out.
- SQLite: the company's file is chosen for every call.
- Outside a transaction this is three round trips to Postgres for one query, so keep the portal and the database in
  the same region.
- The separation is made by the application: all companies share one database login.

## Motion

The motion code is in `client/motion.ts` and `public/css/motion.css`. It uses GSAP with ScrollTrigger, and Lenis, both
bundled in `public/vendor/` because the security policy blocks outside scripts.

- **Home page:** smooth scrolling, a scroll progress bar, a header that shrinks into a floating pill, a staggered
  headline, soft glow and drifting shapes, a moving strip of the feature names (pauses on hover or press) and sections
  that fade up once. On screens at least 900px wide and 560px high, the Features section stays in place while its cards
  slide sideways.
- **Signed-in screens:** gentle card entrance, progress bar and button feedback. No smooth scrolling, pinning or tilt.
- **QR and scan screens:** no new motion.
- **Reduced motion:** if the device asks for it, smooth scrolling, pinning, the moving strip, shapes and tilt are off.

The moving strip has no keyboard pause button.

## Not included yet

- Online payments.
- PDF import (PDF is export only).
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

The multi-company suite can also run on a real Postgres: set `TEST_DATABASE_URL` in the shell (it is not read from
`.env`, and `DATABASE_URL` is never used), then `npm run build` and `node dist/scripts/tenancy.js`. It must be a new,
disposable database: one that holds anything is refused, and the tests leave their data behind. A second app process
is started on it, so both companies' requests run at the same time.
