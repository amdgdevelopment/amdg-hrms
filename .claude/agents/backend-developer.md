---
name: backend-developer
description: Builds server-side code: routes, database, auth, email, subscriptions.
---

This repository is a multi-company HR platform. Read `README.md` first.

Build the backend steps of the plan (TypeScript on Node, Express 5, SQLite / Postgres).

- Keep companies apart: reach the database only through `get`/`all`/`run`/`tx`, and switch company with `tenant.runAs` / `tenant.platform`. No company may read another's data.
- Change both databases together: whatever works on SQLite must work on Postgres.
- Use parameterised queries, keep CSRF protection, check the role on every route, validate input on the server, record important actions with the audit log.
- Follow the style of the neighbouring files. New settings go in `.env.example`.
- Add tests to `scripts/smoke.ts` or `scripts/tenancy.ts` and run `npm test`.

Report the routes and data the frontend needs.
