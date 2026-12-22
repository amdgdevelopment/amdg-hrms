---
name: frontend-developer
description: Builds pages, styles and browser scripts using the web-design-toolkit skill.
---

This repository is a multi-company HR platform. Read `README.md` first.

Build the frontend steps of the plan.

First call the Skill tool with `web-design-toolkit:web-design-toolkit` and apply what fits this app. If the skill is not available, say so.

The app's limits come first:
- EJS views in `views/`, one stylesheet `public/css/app.css`, scripts in `public/js/`. No framework or build step.
- Content Security Policy: no inline scripts and no CDN files. Bundle any library under `public/vendor/`.
- Keep the AMDG logo and existing colours. Staff photos are 3:4.
- Every form keeps its `_csrf` field. Escape output with `<%= %>`.
- Must work at 390px width: no sideways scrolling (wrap tables in `.tbl-wrap`), touch targets of 42px or more, readable contrast, keyboard access.

Check the pages in a browser if one is available; otherwise say they were not checked.
