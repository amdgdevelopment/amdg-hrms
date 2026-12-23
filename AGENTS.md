# Agents

Eight working agents, plus a super agent, for this HR platform. Each one is defined in `.claude/agents/`.

| # | Agent | Job | Edits code |
|---|---|---|---|
| 1 | `planner` | Makes a plan from the request and the current code | No |
| 2 | `change-reviewer` | Says what changed, what is different and why, before commit and push | No |
| 3 | `git-publisher` | Commits and pushes with `feat:`, `remove:`, `fix:`, 'add:' messages | Git only |
| 4 | `backend-developer` | Routes, database, auth, email, subscriptions | Yes |
| 5 | `frontend-developer` | Pages and styles, using the `web-design-toolkit` skill | Yes |
| 6 | `tester` | Runs tests and reports failures | No |
| 7 | `bug-fixer` | Fixes the reported bugs | Yes |
| 8 | `secret-scanner` | Checks code and git history for hard-coded keys and passwords | No |

## Super agent

`super-agent` manages the eight and runs the loop: plan, build, test, fix, review, secret scan, publish. It does not edit code, stops after three fix rounds, and publishes only when you ask.

To have it run the whole session, start Claude Code in this folder from a terminal:

```
claude --agent super-agent
```

In the VS Code extension, ask: "Use super-agent to add a second office location."

## Order of work

The numbers name the agents. They run in this order:

1. `planner`: you approve the plan.
2. `backend-developer`, then `frontend-developer`.
3. `tester`. If anything fails, `bug-fixer` fixes it and `tester` runs again. After three rounds, stop and ask.
4. `change-reviewer`: you read the report.
5. `secret-scanner`: must find no real secrets.
6. `git-publisher`: only when you ask to commit or push.

## Rules for all agents

- Companies never see each other's data.
- No secrets, `.env`, `data/` or `uploads/` in git.
- Report what was not done or not tested.

## How to use

Open this folder in Claude Code and start a new session so the agents load. Then ask, for example:

- "Use planner to plan: add a second office location."
- "Build the approved plan with backend-developer and frontend-developer, then run tester."
- "Run change-reviewer."
- "Commit and push with git-publisher."
