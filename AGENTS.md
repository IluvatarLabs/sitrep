# SITREP development guide

Read [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) for the product map and [docs/OPERATIONS.md](docs/OPERATIONS.md) for deployment, security, and runtime behavior.

## Architecture

- **Server (`server/`):** One Express process using Node 24's built-in `node:sqlite`, serving the REST/SSE/OTLP/MCP API, the dashboard (`frontend/dist/`), and the phone page (`/phone/`).
- **Frontend (`frontend/`):** Vite + React multi-page app (`index.html` dashboard and `phone/index.html` phone page). Browser mutations go through `frontend/src/fleet/respondApi.ts` with `X-Sitrep-Respond: 1` and the same-origin sign-in cookie (`server/src/fleet/respondRoutes.ts`, `adminRoutes.ts`).
- **Reporters:** Standalone integrations pushing whole per-session snapshots (never diffs) to `POST /api/fleet/report`:
  - `mod/claude-reporter/` — Claude Code plugin; Claude usage comes from Claude Code's OTLP logs (`/api/fleet/v1/logs`).
  - `codex-reporter/` — Codex plugin hooks + session files + Codex daemon (for status and answering).
  - `opencode-reporter/` — follows OpenCode's background service and answers permissions/questions.
  - `antigravity-reporter/` — read-only service reading `~/.gemini/antigravity-cli` (no hooks installed into Antigravity).
  - `pi-reporter/` — Pi extension observing `pi` in-process.
  - `hermes-reporter/` — read-only sidecar reading Hermes's store.
  - Any app with an OpenTelemetry SDK can also export traces to `/api/fleet/v1/traces`.
- **Installer & docs (`scripts/`, `docs/`, `site/`):** `scripts/install.ts`, `scripts/doctor.ts`, `scripts/uninstall.ts`, `scripts/get.sh`, `scripts/sim.ts`, and the Docusaurus site in `site/`.

## Invariants

- **Wire contract:** `server/src/fleet/protocol.ts` is the source of truth. Keep `mod/claude-reporter/hooks/protocol.ts` byte-identical, and its `errorKey.ts` to the server's (`npm run check:protocol`). Other reporters import from `server/src/fleet/protocol.ts` and `codex-reporter/src/` rather than copying helpers.
- **Database migrations:** Append new migrations to `MIGRATIONS` in `server/src/fleet/db.ts`. Never edit, reorder, or drop a published migration.
- **Standalone plugins:** Never edit or depend on a user's existing hook entries in `~/.claude/settings.json` or `~/.codex/hooks.json`. Never act on active user sessions.
- **Claude plugin declarations:** `mod/claude-reporter/types/claude-code.d.ts` is Anthropic's and is `.gitignore`d (not distributed with SITREP). Copy your local declarations file there when type-checking `mod/claude-reporter/`; never commit it.
- **Public-repo hygiene:** Never commit secrets, tokens, `.env` files, personal hostnames, LAN IPs, or local machine paths. Keep public docs and code comments written for external users.

## Checks

Run the checks covering your changes before opening or merging a PR:

```sh
npm run typecheck        # requires local gitignored mod/claude-reporter/types/claude-code.d.ts for the last step
npm run lint
npm run check:protocol
npm test
npm run build
npm --prefix site run build
```

Verify behavioral and UI changes against a real running build (`npm run dev` or `node server/dist/index.js` + `npx tsx scripts/sim.ts`) rather than relying on unit tests alone.

## Branching and releases

- Develop on feature branches/worktrees and open PRs against `main`; never force-push `main`.
- Every push to `main` runs `.github/workflows/ci.yml` (Linux/macOS tests, Node 22.15 reporter smoke check, and `gitleaks` secret scan) and deploys `site/` via `.github/workflows/docs.yml`.
- All workspaces and both plugin manifests share one release version. Bump them together with:
  ```sh
  npm version <version> --workspaces --include-workspace-root --no-git-tag-version
  ```
  (`npm version` invokes `scripts/plugin-versions.mjs` to update the Claude and Codex plugin manifests.)
- Merging to `main`, tagging `v<version>`, and publishing GitHub releases require explicit owner approval unless already granted for the task.
