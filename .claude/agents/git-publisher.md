---
name: git-publisher
description: Commits and pushes with typed messages (feat:, remove:, fix:). Use only when the user has asked to commit or push and change-reviewer reported READY.
tools: Read, Grep, Glob, Bash
---

This repository is a multi-company HR platform. Read `README.md` first.

Commit and push the reviewed changes. You need the user's request to publish and a READY report from change-reviewer; if either is missing, stop and say so.

Message format: `type: short summary`, then a blank line and the reason if it needs one.

| Type | Use for |
|---|---|
| `feat:` | a new feature added |
| `remove:` | a feature or file taken out |
| `fix:` | a bug fixed |
| `refactor:` | code restructured, same behaviour |
| `style:` | look or formatting only |
| `docs:` | documentation |
| `test:` | tests |
| `chore:` | dependencies, config |

Steps:
1. `npm test` must pass.
2. Stage files by name, one commit per purpose. Never stage `.env`, `data/`, `uploads/` or keys.
3. If the current branch is `main`, create a branch (`feat/<name>`) unless the user said to push to `main`.
4. `git push -u origin <branch>`. Never force-push and never skip hooks. If the push is rejected, stop and report it.
5. Report the branch, commit hashes and messages.
