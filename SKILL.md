---
name: jdp-ai-fixer-skill
description: Package an in-app AI agent + bug report / feature request intake + sandboxed GitHub Actions AI fixer into a project. Use when the user wants an in-app assistant that cannot break code (whitelisted tools, 2-step confirmation, audit log), a bug/feature ticket system with admin approval, or an AI fixer that works on a branch in CI, runs tests, auto-deploys only when tests pass, and escalates to an admin after failed attempts.
---

# JDP AI Fixer Skill

A reusable, self-hosted **in-app AI agent + ticket system + AI fixer** for web apps
(Cloudflare Worker + static frontend + D1 is the reference stack, but the runner
and patterns are portable).

It gives a product four guarantees:

| # | Guarantee | How |
| - | --------- | --- |
| A | **The in-app AI agent cannot break code.** | The LLM only returns a JSON action naming a whitelisted tool. Read-only tools run after a permission check; mutating tools are never executed inline — they create a `pending_action` row and the UI shows a 2-step confirmation card (`POST /api/chat/confirm` by the same user, 10-minute TTL, permission re-checked). Every mutation writes `chat_audit`. The agent has **no direct repo/DB access**: `org_id`/`user_id` always come from the session, and the LLM is only reachable through the server (`POST /api/fixer/llm` for the fixer, `callLlm` for chat) with a scoped `X-Fixer-Token`. |
| B | **A bug report is fixed by an internal AI fixer in CI.** | Bug → ticket created with status `antri` → Worker sends a GitHub `repository_dispatch` (`ai-fixer`) → GitHub Actions checks out the repo, asks the LLM (via the Worker proxy) for JSON actions (`read`/`edit`/`write`/`reply`/`done`), applies edits under path guardrails, runs check + tests after every change, commits to `ai-fixer/ticket-<id>-<ts>` branch, deploys **only if tests pass**, fast-forwards `main`, and reports to `/api/fixer/result`. After `N` failed attempts (default 3) the ticket becomes `eskalasi` and admins are emailed. |
| C | **A feature request needs admin approval.** | Feature → `menunggu_approval` until an admin approves (`POST /api/platform/tickets/:id/approve`) or rejects (`/reject`). If the reporter's email is an active platform admin, the request is **auto-approved** and dispatched immediately like a bug. |
| D | **Admin area controls everything.** | Admin console tab with AI fixer on/off, GitHub repo & branch, `max_steps`, `max_attempts` before escalation, notify-email on/off, LLM provider (Workers AI or OpenAI-compatible base URL/model/API key), **reasoning level** (`low`/`medium`/`high`/`max` → provider `reasoning_effort`), "Test connection", fixer-token status (set / not set), plus a ticket list with approve/reject/dispatch. Settings are stored in `platform_settings`. |
| E | **Developer view gives platform admins a control room.** | Tabs: **AI & Fixer** (settings), **Chat** (developer assistant that answers app/repo/ticket questions and proposes fix/feature jobs dispatched to the AI fixer), **Logs** (audit, emails, ticket messages, chat audit, GitHub Actions runs), **Credentials** (masked inventory + audited reveal of allow-listed secrets). |

---

## Architecture (text diagram)

```
┌──────────────────────────── In-app frontend (PWA / SPA) ───────────────────────────┐
│  asisten-chat.js                                                                    │
│   ├─ chat panel  ── GET/POST /api/chat/{session,message,confirm,session/reset}     │
│   ├─ "Lapor Bug" / "Minta Fitur" ── POST /api/tickets (multipart, Ctrl+V images)   │
│   └─ 2-step confirmation card for pending mutations (never auto-executes)          │
└───────────────────────────────────────┬────────────────────────────────────────────┘
                                        │ cookie session (same-origin)
┌───────────────────────────────────────▼────────────────────────────────────────────┐
│                        Cloudflare Worker (Hono) + D1                               │
│                                                                                     │
│  chat-routes.js  ── whitelisted tools, pending actions, chat_audit, LLM call       │
│  tickets.js      ── create bug/feature, approve/reject, verify, revision, escalate │
│  fixer-dispatch  ── POST api.github.com/repos/<repo>/dispatches (event ai-fixer)   │
│  fixer-routes.js ── /api/fixer/{config,llm,progress,result}  (X-Fixer-Token)        │
│  llm.js          ── provider config + extractContent + SSRF-safe outbound URL      │
│  ticketEmail.js  ── Resend outbound log + reply-by-email ingest (postal-mime)      │
│  ai-settings-routes.js ── GET/PUT /api/platform/settings/ai, test connection       │
│  developer-routes.js   ── /api/platform/developer/{chat,jobs,logs,credentials}     │
│  admin panel     ── ai-settings.js (AI fixer + ticket list)                        │
└───────────────┬──────────────────────────────────────────────┬─────────────────────┘
                │ repository_dispatch (GITHUB_TOKEN)            │ POST /api/fixer/llm (X-Fixer-Token)
                ▼                                              │ (provider key never leaves Worker)
┌────────────────────────────── GitHub Actions ────────────────▼─────────────────────┐
│  .github/workflows/ai-fixer.yml   (repository_dispatch: [ai-fixer])                │
│    └─ node scripts/ai-fixer.mjs                                                    │
│         ├─ GET  /api/fixer/config        (provider/model/max_steps)                │
│         ├─ POST /api/fixer/llm           (LLM proxy, JSON action protocol)         │
│         ├─ apply read/edit/write under path guardrails                            │
│         ├─ CHECK_CMD + TEST_CMD gate after every change                           │
│         ├─ optional cache bump (CACHE_BUMP_CMD or built-in helper)                 │
│         ├─ git commit → branch ai-fixer/ticket-<id>-<ts> → push                    │
│         ├─ DEPLOY_CMD (only if tests passed) → push main                           │
│         └─ POST /api/fixer/result   (deployed | failed | no_change)                │
│                                                                                    │
│  scripts/lib/fixer-runner-policy.mjs  (context plan, read tracker, diff guard)     │
│  scripts/lib/fixer-cache-bump.mjs     (optional PWA CACHE_VERSION / ?v= bump)      │
└────────────────────────────────────────────────────────────────────────────────────┘
```

### Ticket lifecycle

```
bug ─────────────────────────────────────────────► antri ──► diproses ──► menunggu_verifikasi ──► selesai
feature ──► menunggu_approval ──(admin approve)──► antri          │              │
              │ (admin reject)                      ▲             │ (tests fail) │ (reporter: still broken)
              ▼                                     │             ▼              ▼
           ditolak                          retry < N attempts  antri         revisi ──► (re-dispatch)
                                                    │
                                          N attempts exhausted
                                                    ▼
                                                eskalasi  (admins emailed; admin can re-dispatch)
```

### Auto-fix sendiri (no manual trigger)

"Auto fix sendiri" is the default path for every bug ticket and every
admin/developer job. Nobody has to click a trigger and nobody has to approve an
admin/developer job:

```
reporter / in-app chat "Lapor Bug"            platform admin chat "Minta Fitur"
        │                                              │
        ▼                                              ▼
POST /api/tickets (createTicket)             POST /api/platform/developer/jobs
        │                                              │ (dedupe 15 min)
        ├─ type=bug  ──► status antri, fix_attempts=1  │
        └─ type=feature + active admin reporter ──► antri (auto-approve)
                                                       │
                                                       ▼
                                         dispatchFixer → repository_dispatch (ai-fixer)
                                                       │
                                                       ▼
                              GitHub Actions ai-fixer.yml → scripts/ai-fixer.mjs
                                                       │
                              check_cmd + test_cmd gate → edit loop → commit branch
                                                       │
                                  tests pass? ──yes──► deploy_cmd → push main
                                       │no                     │
                                       ▼                       ▼
                              POST /api/fixer/result (failed)  (deployed)
                                       │                       │
                                       ▼                       ▼
                          fix_attempts < N? ──yes──► antri    menunggu_verifikasi
                                       │        (re-dispatch)   │
                                       └──no──► eskalasi        ▼
                                                + email admins  reporter verifies → selesai
```

| Step | Who does it | Where |
| ---- | ----------- | ----- |
| Bug ticket created | `createTicket` sets status `antri`, `fix_attempts=1`, and calls `dispatchFixer` | `templates/worker/tickets.js` |
| Feature ticket created | `menunggu_approval`, **except** when the reporter is an active platform admin → auto-approve + dispatch | `templates/worker/tickets.js` |
| Developer chat job | `POST /jobs` creates the ticket as an admin reporter, auto-dispatches (no approval), dedupes similar instructions for 15 minutes | `templates/worker/developer-routes.js` |
| In-app "Lapor Bug" / "Minta Fitur" | `asisten-chat.js` posts to `/api/tickets`; bugs auto-dispatch, features auto-approve for admins | `templates/frontend/asisten-chat.js` |
| Runner gate + deploy | `check_cmd` + `test_cmd` after every change; `deploy_cmd` only when tests pass; reports `deployed` | `templates/scripts/ai-fixer.mjs`, `.github/workflows/ai-fixer.yml` |
| Success | `/result deployed` → `menunggu_verifikasi`, reporter notified | `templates/worker/fixer-routes.js` |
| Failure retry | `/result failed` increments `fix_attempts`, re-dispatches while `< ai_max_attempts` (default 3, setting clamped 1–10) | `templates/worker/fixer-routes.js`, `tickets.js` |
| Escalation | After N attempts → `eskalasi`, system message, all active platform admins emailed | `tickets.js` (`escalateTicket`) |
| Guards | Stale attempts (409 `stale`), duplicate dispatch (409 unless `force`), terminal statuses never reset | `fixer-routes.js`, `fixer-dispatch.js` |

`ai_max_attempts` is stored in `platform_settings` and read by
`resolveMaxAttempts()` in `fixer-routes.js` (falls back to `MAX_FIX_ATTEMPTS`
in `tickets.js`).

---

## Dua view: Admin & Developer

`templates/admin/platform.html` + `platform.css` + `platform.js` is a reference
console with **two distinct views** plus placeholders for Owner and Crew, a
view switcher, and one shared responsive layout.

| | Admin view | Developer view |
| - | ---------- | -------------- |
| Purpose | Business / operations | Technical control room |
| Tabs | **Tiket**, **Organisasi** | **AI & Fixer**, **Chat**, **Logs**, **Credentials** |
| Tickets | List, detail, messages, **email follow-ups**, approve/reject/dispatch | Job creation via chat |
| AI status | Read-only status strip (`GET /api/platform/ai-status`) | Editable settings (`GET/PUT /api/platform/settings/ai`) |
| Chat | — | Developer assistant + action cards **"Jalankan Fix"** / **"Jalankan Upgrade Feature"** |
| Logs | — | Sub-tabs: **Fixer / Actions**, **Audit**, **Tiket & Email**, **Chat & Error** |
| Credentials | — | Masked list + **Reveal** / **Sembunyikan** / **Salin** (audited) |
| Access | `requirePlatformAdmin` | `requirePlatformAdmin` |

**Shared layout.** `.view-layout` is a grid: desktop (≥768px) shows a left
sidebar (`.view-nav` with `.view-nav__item`); mobile (<768px) turns the same nav
into a fixed bottom tab bar. `.view-content` is the scrollable main area. The
view switcher (`Admin / Developer / Owner / Crew`) is in the page header; the
Admin and Developer views each render their own tab row.

**Deep links.** `#admin/tiket`, `#admin/organisasi`, `#developer/ai`,
`#developer/chat`, `#developer/logs`, `#developer/credentials` (plus
`#owner/...`, `#crew/...` placeholders). The developer job ticket sets
`pageUrl` to `/platform#developer`.

**Backing routes.** `templates/worker/platform-tickets-routes.js` (mounted at
`/api/platform`, behind `requirePlatformAdmin`) provides `GET /tickets`,
`GET /tickets/:id` (ticket + messages + emails), `POST /tickets/:id/approve`,
`POST /tickets/:id/reject`, `POST /tickets/:id/dispatch`,
`GET /ai-status` (read-only) and `GET /organizations`.

---

## Developer view (platform admin console)

`templates/worker/developer-routes.js` (mounted at `/api/platform/developer`,
behind `requirePlatformAdmin`) backs a Developer view with four tabs:

- **AI & Fixer** — the same settings as `ai-settings-routes.js` (including the
  reasoning-level selector).
- **Chat** — developer assistant (`GET /chat`, `POST /chat/message`,
  `POST /chat/reset`). It sees the fixer repo/branch, the 10 latest tickets and
  5 latest audit rows, and answers with strict JSON
  `{"reply": "...", "action": null}` or an action
  `{"kind": "fix"|"feature", "instruction": "...", "summary": "..."}`. Actions
  are only proposed for explicit code-change requests; informational questions
  return `action: null`. Daily cap: 40 user messages per admin per day; history
  window: 20 messages.
- **Jobs** — `POST /jobs` turns a confirmed chat action into a ticket and
  dispatches the AI fixer. It is **deduped for 15 minutes**: if the normalized
  first 80 characters match or the word-set Jaccard similarity is ≥ 0.8 against
  a recent ticket description, it returns `{ok:true, duplicate:true,
  ticket_id}` instead of creating a second ticket. Audit action:
  `dev_job_created`.
- **Logs** — `GET /logs/audit`, `/logs/emails`, `/logs/tickets`, `/logs/chat`
  (includes ticket errors), `/logs/fixer` (GitHub Actions runs for
  `ai-fixer.yml`) and `/logs/fixer/:runId` (job steps). GitHub calls need
  `GITHUB_TOKEN`; missing token/repo returns a warning instead of an error.
- **Credentials** — `GET /credentials` lists an allow-listed inventory of
  Worker env vars/secrets and D1 settings with masked values
  (`Cache-Control: no-store`). `POST /credentials/reveal` returns the plaintext
  value for an allow-listed id only, is POST-only, no-store, and audits only
  `{id, name}` — never the value. Info-only entries are never revealable.

Table: `migrations/0002_developer_view.sql` (`dev_chat_messages` + log lookup
indexes).

---

## Hardening guards

- **Reasoning-content fallback** (`llm.js`): `extractContent` accepts
  `message.content`, then `message.reasoning_content`, then `message.reasoning`,
  strips `thinking` tags, then falls back to `choice.text`. If content is empty
  with `finish_reason=length`/null/empty, the request is retried once with a
  higher `max_tokens` (up to 16384). On HTTP 400 the request is retried first
  without `reasoning_effort`, then without `response_format`. Reasoning level
  `max` maps to provider `high`. The SSRF guard is unchanged.
- **Proportional no-edit guard** (`fixer-runner-policy.mjs`):
  `maxStepsWithoutEdit(maxSteps) = max(12, floor(maxSteps * 0.75))`. Malformed
  JSON replies are retried up to `MAX_INVALID_JSON_RETRIES = 2` times without
  counting toward the no-edit guard. The prompt tells the model to edit as soon
  as it has read the relevant file.
- **Stale-attempt ignore** (`fixer-routes.js`): the runner sends `attempt` in
  `/progress` and `/result`. If `attempt < ticket.fix_attempts`, both endpoints
  return HTTP 409 `{ok:false, stale:true}` and never reset a ticket that is
  already `menunggu_verifikasi` or `selesai`. Omitting `attempt` keeps the old
  behavior (backward compatible).
- **Duplicate / manual dispatch guard** (`fixer-dispatch.js`): manual dispatch
  is rejected with 409 when the ticket is `diproses`, `menunggu_verifikasi`, or
  `selesai` unless `force` is passed. Status is set to `diproses` synchronously
  and reverted to `antri` if the dispatch call fails. `dispatchFixer` also skips
  already-deployed/closed tickets unless forced.
- **Dev chat dedupe** (`developer-routes.js`): see Jobs above.

---

## Install checklist (another project)

Copy the templates into your repo and adapt imports to your layout.

1. **Copy the runner + workflow**
   - `templates/scripts/ai-fixer.mjs` → `<repo>/scripts/ai-fixer.mjs`
   - `templates/scripts/lib/fixer-runner-policy.mjs` → `<repo>/scripts/lib/fixer-runner-policy.mjs`
   - `templates/scripts/lib/fixer-cache-bump.mjs` → `<repo>/scripts/lib/fixer-cache-bump.mjs`
   - `templates/.github/workflows/ai-fixer.yml` → `<repo>/.github/workflows/ai-fixer.yml`
   - Replace `FIXER_API_URL` (`https://your-app.example.com`) with your Worker URL.
2. **Add `fixer.config.json`** (see `examples/fixer.config.json`) at the repo root
   — or set the same values as env vars in the workflow. Configure:
   `api_url`, `base_url`/branch, `check_cmd`, `test_cmd`, `deploy_cmd`, `migrate_cmd`,
   `allowed_paths`, `protected_paths`, optional cache-bump settings.
3. **Add Worker secrets** (`wrangler secret put ...` or `.dev.vars` locally, never committed):
   - `FIXER_TOKEN` — random 32+ byte hex, shared with the Actions secret of the same name.
   - `GITHUB_TOKEN` — fine-grained PAT with `Contents: read/write` + `Actions: read` on the repo (used for `repository_dispatch`).
   - `GITHUB_REPO` — `owner/repo`.
   - `RESEND_API_KEY` (optional) — ticket status emails.
4. **Apply the D1 migrations** `templates/worker/migrations/0001_tickets.sql`
   and `0002_developer_view.sql` (edit the placeholder admin email first) and
   insert your own admin row into `platform_admins`.
5. **Add the Worker modules** (adapt import paths):
   - `llm.js`, `fixer-routes.js` (mount at `/api/fixer`), `tickets.js`,
     `fixer-dispatch.js`, `ticketEmail.js`, `chat-routes.js` (mount at `/api/chat`),
     `ai-settings-routes.js`, `developer-routes.js` (mount at `/api/platform`).
   - Wire `email()` in your Worker entry to `resolveTicketRecipient` + `handleTicketEmail`.
6. **Add the frontend widget** `templates/frontend/asisten-chat.js`, call
   `initAsistenChat({ role, nama, email })` after login, and add the
   `asisten-*` CSS (the template injects its own `<style>`).
7. **Add the admin panel** `templates/admin/ai-settings.js` (+ `.html` shell) to
   your admin console; it calls `GET/PUT /api/platform/settings/ai` and the
   existing `/api/platform/tickets*` endpoints.
8. **Set GitHub secrets** in the app repo: `FIXER_TOKEN` (required),
   `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (only if `DEPLOY_CMD` uses wrangler).
9. **Configure the LLM** in the admin panel (Workers AI binding `AI` in
   `wrangler.toml`, or an OpenAI-compatible base URL + model + key). Click
   **Tes Koneksi**.
10. **Smoke test**: submit a bug ticket from the widget → check the ticket moves
    `antri → diproses → menunggu_verifikasi`; check the Actions run log and the
    created `ai-fixer/ticket-*` branch. Submit a feature ticket → stays
    `menunggu_approval` until approved (auto-approved for an admin email).

---

## Security model

| Threat | Control |
| ------ | ------- |
| Prompt injection tries to run arbitrary code | The agent has no shell/repo/DB tool. Tools are a fixed whitelist; args are validated per tool; `org_id`/`user_id` come from the session only. |
| Agent mutates data without consent | Mutating tools create a `pending_action`; only the same user's explicit `POST /api/chat/confirm` executes it; 10-minute TTL; permission re-checked at confirm; `chat_audit` row written. |
| Crew escalates privileges via chat | `CREW_ALLOWED_TOOLS` is enforced server-side (ticket tools only), never from the prompt. |
| Provider API key leaks to CI or the browser | The runner calls `POST /api/fixer/llm`; the browser calls `/api/chat/*`; the key lives in `platform_settings` and is only reported as `api_key_set` + masked. |
| SSRF via a custom LLM base URL | `assertSafeOutboundUrl`: https only, no credentials in URL, blocks localhost/loopback/private/link-local/CGNAT/reserved IPv4+IPv6, resolves via DNS-over-HTTPS and checks every address. |
| Unauthenticated fixer callbacks | Every `/api/fixer/*` request requires `X-Fixer-Token`, compared in constant time; missing `FIXER_TOKEN` → 503. |
| Fixer edits outside allowed folders / touches secrets | `validatePath` enforces an allowlist (`src/`, `public/`, `test/`, `migrations/` by default), blocks `.env*`, `.dev.vars*`, `.gitignore`, `.github/`, `scripts/`, `package*.json`, symlinks, path traversal, and the runner itself. |
| Fixer silently rewrites big files | `edit` requires `old_string` to match exactly once; whole-file `write` is rejected for existing files > 8KB and capped at 300KB / 15 files per run. |
| Fixer ships broken code | Check + test run after every change; deploy only happens after a green run; a bump-only or no-op diff is rejected (`isSubstantiveDiff`); a failed cache bump is rolled back. |
| Infinite/looping LLM | `max_steps` clamp (≤60), proportional no-edit guard (`max(12, floor(max_steps*0.75))`), invalid-JSON replies retried up to 2 times without counting toward the guard, repeated-read detection + nudge, then fail. |
| Stale fixer run overwrites a newer attempt | `/progress` and `/result` carry `attempt`; an attempt lower than `fix_attempts` gets 409 `{stale:true}` and cannot reset a `menunggu_verifikasi`/`selesai` ticket. |
| Double-click / duplicate dispatch | Manual dispatch is 409-guarded for `diproses`/`menunggu_verifikasi`/`selesai` unless forced; Developer jobs dedupe similar instructions within 15 minutes. |
| Developer credentials leak | `/credentials` returns masked values only; reveal is POST-only, no-store, allow-listed and audit-logged without the value. |
| Fixer retries forever | `MAX_FIX_ATTEMPTS = 3`; then status `eskalasi` + email to all active platform admins; repeated callbacks are ignored once escalated. |
| Email reply spoofing | Inbound replies are only accepted from the ticket reporter or an active platform admin; deduped by Message-ID; quoted history stripped. |
| Runaway email | Outbound log in `ticket_emails`; all email helpers are best-effort and never throw. |
| Logs leak tokens | `sanitize()` strips `FIXER_TOKEN`, `GITHUB_TOKEN`, and credentialed git URLs from every log line and error report. |

---

## File map (this repo)

```
SKILL.md                                   ← you are here
README.md                                  ← quick start, FAQ, security notes, license
LICENSE                                    ← MIT (copyright "JDP")
examples/
  fixer.config.json                        ← config file shape for the runner
  llm-config.md                            ← provider options + platform_settings keys
templates/
  .github/workflows/ai-fixer.yml           ← repository_dispatch workflow
  scripts/ai-fixer.mjs                     ← generic runner (JSON action protocol)
  scripts/lib/fixer-runner-policy.mjs      ← context plan, read tracker, diff guard
  scripts/lib/fixer-cache-bump.mjs         ← optional PWA cache bump
  worker/
    fixer-routes.js                        ← /api/fixer/{config,llm,progress,result}
    llm.js                                 ← provider config + extractContent + SSRF guard
    tickets.js                             ← ticket lifecycle, notifications, escalation
    fixer-dispatch.js                      ← GitHub repository_dispatch
    ticketEmail.js                         ← outbound email log + reply ingest
    chat-routes.js                         ← /api/chat/* (whitelist, confirm, audit)
    ai-settings-routes.js                  ← /api/platform/settings/ai (+ reasoning level)
    developer-routes.js                    ← /api/platform/developer/{chat,jobs,logs,credentials}
    migrations/0001_tickets.sql            ← tickets, messages, attachments, emails,
                                             chat_*, platform_settings, platform_admins
    migrations/0002_developer_view.sql     ← dev_chat_messages + log lookup indexes
  admin/
    ai-settings.js                         ← admin panel module (settings + ticket list)
    ai-settings.html                       ← standalone demo shell
    platform.html                          ← two-view console shell (Admin + Developer)
    platform.css                           ← .view-layout / .view-nav / .view-content + .ai-*
    platform.js                            ← view switcher, Admin view, Developer view
  frontend/
    asisten-chat.js                        ← floating assistant widget
```

Also new in `templates/worker/`:

```
    platform-tickets-routes.js             ← /api/platform/{tickets,ai-status,organizations}
```

Mount it next to the other platform routers:

```js
import { platformTicketsRouter } from './platform-tickets-routes.js';
app.route('/api/platform', platformTicketsRouter);
app.route('/api/platform/developer', developerRouter);
```

---

## How to customize

| Setting | Where | Notes |
| ------- | ----- | ----- |
| App URL | `fixer.config.json` → `api_url`, or `FIXER_API_URL` env in the workflow | Worker base URL. |
| Repo / branch | `base_branch` in config; `github_repo` in admin settings or `GITHUB_REPO` secret | Runner pushes branch `ai-fixer/ticket-<id>-<ts>` and fast-forwards `base_branch`. |
| Test command | `test_cmd` (default `npm test`), `check_cmd` (default `npm run check`) | Run after every edit/write; empty string skips that step. |
| Deploy command | `deploy_cmd` (e.g. `npx wrangler deploy`), `migrate_cmd` | Only runs after a green test gate; `migrate_cmd` only when `migrations/` changed. |
| Cache bump | `cache_bump_cmd` (custom command) or built-in `fixer-cache-bump.mjs` with `cache_public_dir`, `cache_sw_file`, `cache_prefix`, `cache_module_dir`, `cache_entry_prefix` | Leave `cache_bump_cmd` empty and use the built-in helper only if you follow the `CACHE_VERSION` + `?v=NN` + `SHELL_FILES` convention. Otherwise set `cache_bump_cmd` to your own script or leave it empty. |
| Allowed folders | `allowed_paths`, `protected_paths`, `allow_workflow_edits`, `allow_migrations_for_bugs` | Guardrails for LLM writes. |
| LLM provider | Admin panel → AI Settings (stored in `platform_settings`) or `examples/llm-config.md` | Workers AI (`env.AI`) or OpenAI-compatible (`base_url` https + `model` + `api_key`). `llm_max_steps` caps the LLM loop; `llm_reasoning_level` (`low`/`medium`/`high`/`max`) sets provider `reasoning_effort`. |
| Max attempts before escalation | `ai_max_attempts` setting, or `MAX_FIX_ATTEMPTS` in `tickets.js` | Default 3. |
| App identity in prompt | `app_name`, `app_stack` in config | Shown to the LLM. |

---

## Notes & limitations

- The reference stack is Cloudflare Workers (Hono), D1, R2, Resend, and GitHub
  Actions. The runner (`scripts/ai-fixer.mjs`) is plain Node 20+ ESM and works
  with any CI that can run `node`.
- `tickets.js` / `ticketEmail.js` expect small helpers in your Worker
  (`db.js` with `all/first/run/newId/nowIso`, `validate.js` with `readJson` and
  `ValidationError`, `platformAuth.js` with `findActivePlatformAdmin`,
  `hash.js` with `randomHex`, `resend.js` with `sendTicketUpdateEmail`,
  `ticketAttachments.js` optional). Adjust imports to your layout.
- `chat-routes.js` includes `loadCaller` as a placeholder — replace it with your
  real cookie-session lookup.
- No secrets are included in this repo. Every token, account id, email address
  and production URL has been replaced with a placeholder.
