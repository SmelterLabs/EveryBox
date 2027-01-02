# EveryBox — Agent Instructions

## Purpose
EveryBox is a **public / commercial desktop email and combined-calendar app for Windows and Linux, with an Android companion in `apps/mobile`** ("Every inbox and calendar in one calm Windows desktop app — with multi-account focus toggles and $0 extra-cost private AI").

## Public Repository Rules (Non-Negotiable)
- **Product only, nothing personal:** Every feature, UI string, default, fixture, doc, and commit message must be built for **any end user** who downloads and installs EveryBox. Never hardcode personal names, personal hardware, real email addresses, OAuth credentials, or local machine paths into tracked files.
- **Private-terms check:** `python scripts/check_private_terms.py` fails when a tracked file or commit message holds a word on the maintainer's own hashed list, which stays outside the repository. Turn the hooks on with `git config core.hooksPath .githooks`; without a list the check passes.
- **Keep `AGENTS.md` canonical:** `CLAUDE.md` imports `@AGENTS.md`. Put durable architecture and decisions in `TECHNICAL-GUIDE.md` and user-facing docs in `USER-GUIDE.md`. Maintainer-specific notes, journals, and WIP trackers belong in gitignored `.local/` (never committed).

## Startup Reads
1. `.local/current-work.md` (if present) — local unfinished work and next steps
2. `TECHNICAL-GUIDE.md` — architecture, IPC, storage, build/run/package commands, and gotchas
3. `REVIEW.md` — merge-blocking checklist every pull request must satisfy

## Commands
- `npm install` — install dependencies
- `npm run dev` — run Electron + Vite in dev mode
- `npm run typecheck` — TypeScript check (`tsconfig.node.json` + `tsconfig.web.json`)
- `npm test` — run the Vitest suite in `tests/`
- `npm run build` — production build to `out/`
- `npm run package` — build Windows NSIS installer & portable `.exe` (`dist/`); `npm run package:linux` builds the Linux package
- `npm run mcp` — run the built-in read-only local MCP server (`out/main/mcp-server.js`)
- `launch-everybox.bat` — launch the built Electron app on Windows. From a script, service or agent, run `explorer.exe launch-everybox.bat` instead: a program started by a scheduled task or service has low disk priority and passes it on, which freezes the app whenever the computer is busy

## Desktop and Android Together
- **Every feature, fix and design change covers both apps, in the same PR:** the desktop app (`src/`) and the Android app for phones and tablets (`apps/mobile/`). Put rules both need in `packages/shared/`.
- When a change cannot apply to one of them (window handling, Classic Outlook, the installer), say so and why in the PR description.
- Check an Android change with `npm run mobile:typecheck` and a release build on a device, not only with tests.

## Documentation & Review Rules
- **Keep the guides in sync in the same PR:** Whenever a change adds, changes, or removes something a user can see or do, or changes how the app works, update the guides that describe it in the same pull request. `USER-GUIDE.md` covers what users do, `FEATURE-MAP.md` lists every feature, `TECHNICAL-GUIDE.md` covers how it works, and `CHANGELOG.md` covers what users will notice (update `README.md` as well when highlights, screenshots, or install/build instructions change). If no guide needs a change, say why in the pull request description.
- **Check every change against `REVIEW.md` before merging:** Every pull request — including quick fixes made in a chat — must be reviewed against `REVIEW.md` before merging. Missing guide updates are a merge blocker.

## Git, PRs & CI Workflow
- Public repository remote: `origin` → `https://github.com/SmelterLabs/EveryBox.git` (branch `main`).
- **Every change ships via a GitHub PR and syncs live to `origin/main`:**
  1. Create a feature/fix branch from latest `main` (`feat/...` or `fix/...`), commit cleanly, and push to `origin`.
  2. Update the affected guides in the same branch (or note why none apply), check the diff against `REVIEW.md`, and run `npm run typecheck && npm test && npm run build` locally (plus `python scripts/check_private_terms.py`) and verify the live app before merging.
  3. Open a GitHub PR with `gh pr create` and turn on `gh pr merge --auto --squash`: GitHub merges it once every required check has passed (`main` refuses a merge before that, for admins too).
  4. Bring local `main` to the tip (`git checkout main && git pull --ff-only origin main`) and restart the local Electron build so local and GitHub stay in lockstep.
- Never commit `%APPDATA%\everybox\`, SQLite files, `.env*`, `.local/`, `journal/`, or OAuth client secrets.
