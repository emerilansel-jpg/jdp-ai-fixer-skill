# jdp-ai-fixer-skill

A reusable skill package for the **in-app AI agent + bug report / feature request + AI fixer** system.

It bundles four things that work together:

1. **In-app assistant** (`templates/frontend/asisten-chat.js` + `templates/worker/chat-routes.js`)
   — a floating chat widget with a fixed tool whitelist, 2-step confirmation for
   mutations, and an audit log.
2. **Ticket intake** (`templates/worker/tickets.js`, `ticketEmail.js`, `migrations/0001_tickets.sql`)
   — bug reports and feature requests with statuses, approval, verification,
   email notifications, reply-by-email ingest, and escalation after failed fix attempts.
3. **AI fixer** (`templates/scripts/ai-fixer.mjs`, `templates/.github/workflows/ai-fixer.yml`)
   — a GitHub Actions runner that asks an LLM (through the app's Worker proxy)
   for JSON edit actions, applies them under strict path guardrails, runs tests,
   commits to a branch, deploys only when tests pass, and reports back.
4. **Admin console** (`templates/admin/ai-settings.js` + `templates/worker/ai-settings-routes.js`)
   — settings for the AI fixer and LLM provider (including reasoning level), a
   "test connection" button, token status, and a ticket list with
   approve/reject/dispatch.
5. **Developer view** (`templates/worker/developer-routes.js` + `migrations/0002_developer_view.sql`)
   — platform-admin console with **AI & Fixer**, **Chat** (developer assistant
   that dispatches fix/feature jobs), **Logs** (audit, emails, tickets, chat,
   GitHub Actions runs) and **Credentials** (masked inventory + audited reveal).

Read [`SKILL.md`](./SKILL.md) for the full skill description, architecture
diagram, security model and install checklist.

## Auto-fix sendiri (no manual trigger)

Bugs and admin/developer jobs are fixed end-to-end without anyone pressing a
trigger or approving:

```
in-app "Lapor Bug" / POST /api/tickets   ──►  antri (fix_attempts=1)
admin chat "Minta Fitur" / POST /jobs    ──►  antri (auto-approved, dedupe 15 min)
                                              │
                                              ▼
                     dispatchFixer ──► GitHub repository_dispatch (ai-fixer)
                                              │
                                              ▼
                     Actions ai-fixer.yml ──► check_cmd + test_cmd gate
                                              │
                              tests pass ──► deploy_cmd + push main
                                              │
                                              ▼
                     POST /api/fixer/result deployed ──► menunggu_verifikasi
                     POST /api/fixer/result failed   ──► retry (< ai_max_attempts)
                                              │
                                   N attempts exhausted ──► eskalasi + email admins
```

- Bugs: `createTicket` sets status `antri` and calls `dispatchFixer` immediately.
- Features: `menunggu_approval`, unless the reporter is an active platform admin
  → auto-approved and dispatched (same as bugs).
- Developer chat jobs: `POST /api/platform/developer/jobs` creates an admin
  ticket and dispatches without manual approval; similar instructions are
  deduped for 15 minutes.
- In-app chat: **Lapor Bug** and **Minta Fitur** call `/api/tickets` (2-step
  confirmation card; mutations never execute inline).
- Retry limit: `ai_max_attempts` (default 3, clamp 1–10) read by
  `resolveMaxAttempts()` in `fixer-routes.js`.
- Guards: stale attempts return 409 `{stale:true}`; duplicate manual dispatch is
  409-guarded unless `force`; terminal statuses are never reset.

## Dua view: Admin & Developer

`templates/admin/platform.html` (with `platform.css` + `platform.js`) is a
reference console with two distinct views, a view switcher (Admin / Developer /
Owner / Crew) and one shared responsive layout.

| | Admin view | Developer view |
| - | ---------- | -------------- |
| Tabs | Tiket, Organisasi | AI & Fixer, Chat, Logs, Credentials |
| Focus | Operations: ticket list/detail, messages, **email follow-ups**, approve/reject/dispatch, organizations | Technical: fixer/LLM settings, developer chat + **Jalankan Fix / Jalankan Upgrade Feature** cards, logs (Fixer/Actions, Audit, Tiket & Email, Chat & Error), credentials with **Reveal / Sembunyikan / Salin** |
| AI status | Read-only strip from `GET /api/platform/ai-status` | Editable via `GET/PUT /api/platform/settings/ai` |

Shared layout: `.view-layout` = desktop left sidebar (≥768px, `.view-nav` /
`.view-nav__item`) or mobile bottom tab bar (<768px); `.view-content` is the
main area. Deep links: `#admin/tiket`, `#admin/organisasi`, `#developer/ai`,
`#developer/chat`, `#developer/logs`, `#developer/credentials`.

Backing routes live in `templates/worker/platform-tickets-routes.js`
(`/api/platform/{tickets,tickets/:id,tickets/:id/approve,tickets/:id/reject,tickets/:id/dispatch,ai-status,organizations}`)
and `templates/worker/developer-routes.js` (`/api/platform/developer/*`).

## Quick start

```bash
git clone https://github.com/emerilansel-jpg/jdp-ai-fixer-skill.git
cd jdp-ai-fixer-skill
```

Copy the templates into your project (adjust import paths to your layout):

```
templates/.github/workflows/ai-fixer.yml       -> .github/workflows/ai-fixer.yml
templates/scripts/ai-fixer.mjs                 -> scripts/ai-fixer.mjs
templates/scripts/lib/fixer-runner-policy.mjs  -> scripts/lib/fixer-runner-policy.mjs
templates/scripts/lib/fixer-cache-bump.mjs     -> scripts/lib/fixer-cache-bump.mjs
templates/worker/*.js                          -> src/lib/ (or wherever your Worker modules live)
templates/worker/migrations/0001_tickets.sql   -> migrations/0001_tickets.sql
templates/worker/migrations/0002_developer_view.sql -> migrations/0002_developer_view.sql
templates/admin/ai-settings.js                 -> public/platform-ai.js (or your admin console)
templates/admin/platform.html                  -> public/platform.html
templates/admin/platform.css                   -> public/platform.css
templates/admin/platform.js                    -> public/platform.js
templates/frontend/asisten-chat.js             -> public/modules/asisten-chat.js
```

Then copy `examples/fixer.config.json` to your repo root as `fixer.config.json`
and edit the values for your project.

### Secrets to set (names only)

| Name | Where | Purpose |
| ---- | ----- | ------- |
| `FIXER_TOKEN` | Worker secret + GitHub Actions secret | Shared secret for `X-Fixer-Token` on `/api/fixer/*`. Generate with `openssl rand -hex 32`. |
| `GITHUB_TOKEN` | Worker secret (fine-grained PAT: Contents read/write, Actions read) | Worker uses it to send `repository_dispatch`. Actions gets its own `GITHUB_TOKEN` automatically. |
| `GITHUB_REPO` | Worker var/secret | `owner/repo` the fixer dispatches to (can also be set in admin settings). |
| `RESEND_API_KEY` | Worker secret (optional) | Ticket status emails. |
| `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | GitHub Actions secrets (optional) | Only if `deploy_cmd` uses `wrangler deploy`. |

The **LLM provider key is not a GitHub secret** — it is stored in
`platform_settings.llm_api_key` through the admin panel (or use the Workers AI
binding with no key). See `examples/llm-config.md`.

### Cloudflare deploy

```bash
# 1. Apply the D1 migration (edit the placeholder admin email first!)
npx wrangler d1 migrations apply <DB_NAME> --local
npx wrangler d1 migrations apply <DB_NAME> --remote

# 2. Set Worker secrets
npx wrangler secret put FIXER_TOKEN
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put GITHUB_REPO
npx wrangler secret put RESEND_API_KEY        # optional

# 3. Deploy
npx wrangler deploy
```

Make sure `wrangler.toml` has an `[ai] binding = "AI"` section if you want
Workers AI as the provider.

### GitHub repo secrets

In the app repo → Settings → Secrets and variables → Actions:

- `FIXER_TOKEN` (required) — must equal the Worker secret.
- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` (optional, for wrangler deploy).

### Smoke test with a sample bug ticket

1. Open the app as any user and click the floating assistant button.
2. Click **Lapor Bug**, type a short description, optionally paste a screenshot
   with Ctrl+V, and send.
3. The ticket should move `antri → diproses → menunggu_verifikasi` (or
   `eskalasi` after 3 failed attempts).
4. In GitHub → Actions, the **AI Fixer** workflow run shows the step-by-step log;
   a branch `ai-fixer/ticket-<id>-<timestamp>` is pushed with the commit.
5. In the admin console, open the ticket to see messages, summary, commit SHA,
   and last error (if any).

You can also trigger the workflow manually from the admin ticket list with
**Jalankan Fixer** (`POST /api/platform/tickets/:id/dispatch`).

## How to test the runner locally

```bash
node --check templates/scripts/ai-fixer.mjs
node --check templates/scripts/lib/fixer-runner-policy.mjs
node --check templates/scripts/lib/fixer-cache-bump.mjs
node --check templates/frontend/asisten-chat.js
node --check templates/admin/ai-settings.js
node --check templates/admin/platform.js
node --check templates/worker/*.js
```

The runner itself needs `FIXER_TOKEN`, `FIXER_API_URL` and a `TICKET_ID`, and
talks to your deployed Worker — run it from GitHub Actions.

## FAQ

**Why does the runner never get the LLM API key?**
The Worker owns the provider config and exposes `POST /api/fixer/llm` guarded
by `X-Fixer-Token`. The runner sends messages; the Worker calls the provider.
The key never leaves the Worker.

**What stops the AI from editing arbitrary files?**
`validatePath` enforces an allowlist (`src/`, `public/`, `test/`, `migrations/`
by default), blocks `.env*`, `.dev.vars*`, `.gitignore`, `.github/`, `scripts/`,
`package*.json`, symlinks and path traversal. `edit` requires a unique
`old_string`; whole-file `write` is rejected for existing files over 8KB.

**What happens when the fixer fails?**
The result callback (`failed` / `no_change`) increments `fix_attempts` and
re-dispatches until `MAX_FIX_ATTEMPTS` (default 3). Then the ticket becomes
`eskalasi`, a system message is added, and all active platform admins are emailed.

**Why does a feature request wait for approval?**
Features are product decisions: they start in `menunggu_approval` until an admin
approves or rejects. If the reporter's email is an active platform admin, the
request is auto-approved and dispatched immediately.

**Can the assistant do destructive actions?**
No. Mutating tools are never executed inline: the server creates a
`pending_action` and the widget renders a confirmation card. Only an explicit
"Ya, lanjutkan" by the same user posts `/api/chat/confirm`, within a 10-minute
TTL, with the permission re-checked at confirm time and a `chat_audit` row written.

**Does the runner require Cloudflare?**
No. The runner is plain Node ESM. Cloudflare is only the reference Worker/D1
implementation; you can port `fixer-routes.js` + `llm.js` to any server.

**How do I change the test or deploy command?**
Edit `check_cmd`, `test_cmd`, `deploy_cmd`, `migrate_cmd` in `fixer.config.json`
(or set `CHECK_CMD`, `TEST_CMD`, `DEPLOY_CMD`, `MIGRATE_CMD` env vars in the workflow).

**Do I need the PWA cache bump?**
Only if your app uses the `CACHE_VERSION` + `?v=NN` + `SHELL_FILES` convention.
Otherwise leave `cache_bump_cmd` empty and ignore `fixer-cache-bump.mjs`.

**What guards stop the fixer from looping, double-dispatching or overwriting newer runs?**
- Reasoning models: `extractContent` falls back to `reasoning_content`/`reasoning`,
  retries with a larger `max_tokens` on empty content, and retries without
  `reasoning_effort`/`response_format` on HTTP 400.
- No-edit guard: `maxStepsWithoutEdit(maxSteps) = max(12, floor(maxSteps*0.75))`;
  malformed JSON is retried up to 2 times without counting toward the guard.
- Stale attempts: `/progress` and `/result` include `attempt`; an older attempt
  gets 409 `{stale:true}` and never resets a `menunggu_verifikasi`/`selesai` ticket.
- Manual dispatch is rejected (409) for `diproses`/`menunggu_verifikasi`/`selesai`
  unless `force`; status is set to `diproses` synchronously and reverted to
  `antri` if dispatch fails.
- Developer chat jobs dedupe similar instructions within 15 minutes (first-80-char
  match or Jaccard ≥ 0.8) and return the existing ticket instead of a duplicate.

**What is the Developer view?**
`templates/worker/developer-routes.js` mounts `/api/platform/developer` behind
`requirePlatformAdmin`: **Chat** (assistant that answers questions and proposes
fix/feature jobs; explicit requests only), **Jobs** (creates a ticket and
dispatches the fixer, deduped), **Logs** (audit, emails, ticket messages, chat
audit, GitHub Actions runs/steps) and **Credentials** (masked inventory; reveal
is POST-only, no-store, allow-listed and audit-logged without the value).

## Security notes

- Never commit `.dev.vars` or real tokens. This repo contains placeholders only.
- Use a fine-grained GitHub PAT limited to the target repo (`Contents: read/write`,
  `Actions: read`), not a classic `repo`-scoped token.
- Rotate `FIXER_TOKEN` if a workflow log ever exposes it — the runner's
  `sanitize()` strips it from logs and error reports, but rotate on suspicion.
- The custom LLM base URL is SSRF-checked: https only, no credentials in the
  URL, and hostnames resolving to loopback/private/link-local/CGNAT/reserved
  addresses are rejected.
- `platform_settings.llm_api_key` is write-only from the admin UI: responses
  return `api_key_set` and a masked value, never the raw key.
- Keep `allow_workflow_edits` and `allow_migrations_for_bugs` false unless you
  understand the risk.

## License

MIT — see [LICENSE](./LICENSE).
