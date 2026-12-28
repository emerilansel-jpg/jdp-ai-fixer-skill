// Developer View — platform admin console backend (reference Hono routes).
//
// Mount at /api/platform/developer (same router as your platform admin routes).
// Every route is behind requirePlatformAdmin. Provides:
//   * Developer chat — a platform-level assistant that answers questions about
//     the app/repo/tickets and proposes fixer jobs (kind fix|feature) which the
//     admin confirms via POST /jobs (creates a ticket + dispatches the existing
//     GitHub Actions AI fixer runner).
//   * Logs — audit log, ticket email log, ticket messages, chat audit + ticket
//     errors, and GitHub Actions runs for the ai-fixer workflow.
//   * Credentials — inventory of env vars / Worker secrets / D1 settings with
//     masked values; POST /credentials/reveal returns the plaintext value for
//     a known credential id (audit-logged, never cached).
//
// Routes:
//   GET  /chat
//   POST /chat/message       { message }
//   POST /chat/reset
//   POST /jobs               { kind: 'fix'|'feature', instruction, chat_message_id? }
//   GET  /logs/audit?limit=
//   GET  /logs/emails?limit=
//   GET  /logs/tickets?limit=
//   GET  /logs/chat?limit=
//   GET  /logs/fixer?limit=
//   GET  /logs/fixer/:runId
//   GET  /credentials
//   POST /credentials/reveal { id }
//
// Security notes:
//   * Reveal is POST-only and sets Cache-Control: no-store.
//   * Credential ids are validated against a fixed allow-list; arbitrary env
//     keys can never be requested.
//   * Secret VALUES are never written to audit_log, responses of /credentials,
//     or logs. Only id + name are audited on reveal.
//
// Expected helpers in your Worker (adjust imports to your layout):
//   ./db.js            -> all, first, newId, nowIso, run
//   ./llm.js           -> callLlm, getLlmConfig
//   ./tickets.js       -> createTicket
//   ./validate.js      -> readJson, ValidationError
//   ./platformAuth.js  -> requirePlatformAdmin middleware
//   ./audit.js         -> logAudit (optional; falls back to a direct INSERT)
//   ./ratelimit.js     -> clientIp (optional; falls back to a header read)
//
// Table required: dev_chat_messages (see migrations/0002_developer_view.sql).

import { Hono } from 'hono';

import { all, first, newId, nowIso, run } from './db.js';
import { callLlm, getLlmConfig } from './llm.js';
import { requirePlatformAdmin } from './platformAuth.js';
import { createTicket } from './tickets.js';
import { readJson, ValidationError } from './validate.js';

export const developerRouter = new Hono();

const DEV_CHAT_DAILY_LIMIT = 40;
const DEV_CHAT_HISTORY_LIMIT = 20;
const DEV_CHAT_GET_LIMIT = 50;
const MAX_MESSAGE_LENGTH = 4000;
const MIN_INSTRUCTION_LENGTH = 5;
// Placeholder org: platform admins live outside orgs, but tickets.org_id is
// NOT NULL. Replace with the first org lookup fallback id for your app.
const DEFAULT_ORG_ID = 'org_example';
const GITHUB_API = 'https://api.github.com';
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FIXER_WORKFLOW = 'ai-fixer.yml';
const APP_NAME = 'your-app';
const REPO_PLACEHOLDER = 'your-org/your-repo';

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseLimit(c) {
  const raw = Number.parseInt(String(c.req.query('limit') ?? ''), 10);
  if (!Number.isInteger(raw)) return 50;
  return Math.min(200, Math.max(1, raw));
}

function safeJsonParse(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) : s;
}

// ---------------------------------------------------------------------------
// Local fallbacks for optional Worker helpers
// ---------------------------------------------------------------------------

function clientIp(request) {
  try {
    const h = request?.headers;
    return (
      h?.get?.('cf-connecting-ip') ||
      h?.get?.('x-forwarded-for')?.split(',')[0]?.trim() ||
      h?.get?.('x-real-ip') ||
      null
    );
  } catch {
    return null;
  }
}

async function logAudit(db, { orgId = null, actor, aksi, detail = null, ip = null } = {}) {
  try {
    await run(
      db,
      `INSERT INTO audit_log (id, org_id, actor, aksi, detail, ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      orgId,
      actor || null,
      aksi,
      detail === null || detail === undefined ? null : JSON.stringify(detail),
      ip,
      nowIso()
    );
  } catch {
    /* audit is best effort */
  }
}

async function readSetting(db, key) {
  try {
    const row = await first(db, 'SELECT value FROM platform_settings WHERE key = ? LIMIT 1', key);
    return typeof row?.value === 'string' ? row.value : '';
  } catch {
    return '';
  }
}

/** Reads the fixer repo/branch from platform_settings (no coupling to app code). */
async function readFixerSettings(env) {
  const db = env.DB;
  const [repo, branch] = await Promise.all([
    readSetting(db, 'github_repo'),
    readSetting(db, 'github_branch'),
  ]);
  return { repo: repo || env?.GITHUB_REPO || '', branch: branch || 'main' };
}

// ---------------------------------------------------------------------------
// Developer chat — LLM parsing helpers
// ---------------------------------------------------------------------------

function stripCodeFences(text) {
  const t = String(text ?? '').trim();
  const fenced = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : t;
}

/** Finds and parses a JSON object from a model reply (tolerates fences/prose). */
function extractJsonObject(text) {
  const s = stripCodeFences(text);
  if (!s) return null;
  const candidates = [s];
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(s.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind === 'fix' || raw.kind === 'feature' ? raw.kind : null;
  const instruction =
    typeof raw.instruction === 'string' ? raw.instruction.trim().slice(0, MAX_MESSAGE_LENGTH) : '';
  if (!kind || instruction.length < MIN_INSTRUCTION_LENGTH) return null;
  const summary =
    typeof raw.summary === 'string' && raw.summary.trim() !== ''
      ? raw.summary.trim().slice(0, 500)
      : truncate(instruction, 120);
  return { kind, instruction, summary };
}

/** Robustly parses the assistant reply into { reply, action }. */
export function parseDevAssistantReply(text) {
  const raw = String(text ?? '').trim();
  const obj = extractJsonObject(raw);
  if (!obj) return { reply: raw, action: null };
  const reply = typeof obj.reply === 'string' && obj.reply.trim() !== '' ? obj.reply.trim() : raw;
  return { reply, action: normalizeAction(obj.action) };
}

function publicDevMessage(row) {
  return {
    id: row.id,
    role: row.role,
    content: row.content ?? '',
    action: safeJsonParse(row.action_json),
    ticket_id: row.ticket_id ?? null,
    created_at: row.created_at ?? null,
  };
}

async function buildDevChatContext(env, historyRows) {
  const db = env.DB;
  const { repo, branch } = await readFixerSettings(env);

  let tickets = [];
  try {
    tickets = await all(
      db,
      `SELECT id, type, status, substr(description, 1, 120) AS description
         FROM tickets
        ORDER BY created_at DESC, rowid DESC
        LIMIT 10`
    );
  } catch {
    tickets = [];
  }
  let audit = [];
  try {
    audit = await all(
      db,
      `SELECT actor, aksi, created_at
         FROM audit_log
        ORDER BY created_at DESC, rowid DESC
        LIMIT 5`
    );
  } catch {
    audit = [];
  }

  const ticketLines = tickets.length
    ? tickets
        .map((t) => `- ${t.id} [${t.type}/${t.status}] ${String(t.description ?? '').replace(/\s+/g, ' ')}`)
        .join('\n')
    : '(no tickets)';
  const auditLines = audit.length
    ? audit.map((a) => `- ${a.created_at} ${a.actor ?? '-'}: ${a.aksi}`).join('\n')
    : '(no audit rows)';

  const system = [
    `You are the developer assistant inside the ${APP_NAME} platform admin console.`,
    `App repository: ${repo || REPO_PLACEHOLDER} (branch ${branch}).`,
    'You can do two things:',
    '(a) answer admin questions about the app, repo, tickets, or logs;',
    '(b) propose a job to be executed by the AI fixer runner in GitHub Actions after admin confirmation:',
    '    - kind "fix" = bug fix;',
    '    - kind "feature" = upgrade / new feature implementation.',
    'IMPORTANT — informational questions (e.g. "does it need approval?", "do I press the button?", "is it automatic?", "when does the fixer run?", "what is the ticket status?") are NOT job requests: answer in "reply" with "action": null. Never create an action just because the admin mentions an existing feature/ticket.',
    'Only create an "action" when the admin explicitly requests a code change: a bug fix or a new feature that does not exist yet. When in doubt use "action": null and ask first in "reply".',
    'When proposing a job, write "instruction" as a clear, self-contained task for the fixer (what to change + acceptance criteria).',
    '',
    'Reply with ONLY one valid JSON object and no other text:',
    '{"reply": "...", "action": null}',
    'or',
    '{"reply": "...", "action": {"kind": "fix"|"feature", "instruction": "...", "summary": "..."}}',
    '',
    'Latest tickets (10):',
    ticketLines,
    '',
    'Latest audit activity (5):',
    auditLines,
  ].join('\n');

  const messages = [{ role: 'system', content: system }];
  for (const row of historyRows) {
    const role = row.role === 'assistant' ? 'assistant' : row.role === 'system' ? 'system' : 'user';
    const content = String(row.content ?? '').trim();
    if (!content) continue;
    messages.push({ role, content });
  }
  return messages;
}

function llmConfigured(env, config) {
  if (config.provider === 'workers_ai') {
    return Boolean(env?.AI && typeof env.AI.run === 'function');
  }
  if (config.provider === 'openai_compatible') {
    return Boolean(config.base_url && config.model);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Developer chat routes
// ---------------------------------------------------------------------------

developerRouter.get('/chat', requirePlatformAdmin, async (c) => {
  const rows = await all(
    c.env.DB,
    `SELECT id, role, content, action_json, ticket_id, created_at
       FROM dev_chat_messages
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    DEV_CHAT_GET_LIMIT
  );
  const messages = rows.reverse().map(publicDevMessage);
  return c.json({ ok: true, messages });
});

developerRouter.post('/chat/message', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  const body = await readJson(c.req.raw);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (message.length < 1 || message.length > MAX_MESSAGE_LENGTH) {
    throw new ValidationError('Message is required (1–4000 characters).');
  }

  const config = await getLlmConfig(env);
  if (!llmConfigured(env, config)) {
    return c.json({ ok: false, error: 'LLM is not configured in Developer → AI & Fixer' }, 400);
  }

  const now = nowIso();
  const dayPrefix = now.slice(0, 10);
  const used = await first(
    db,
    `SELECT COUNT(*) AS total FROM dev_chat_messages
      WHERE role = 'user' AND admin_email = ? AND substr(created_at, 1, 10) = ?`,
    admin.email,
    dayPrefix
  );
  if (Number(used?.total ?? 0) >= DEV_CHAT_DAILY_LIMIT) {
    return c.json(
      {
        ok: false,
        error: `Daily limit reached (${DEV_CHAT_DAILY_LIMIT} messages/day). Try again tomorrow.`,
      },
      429
    );
  }

  const userMessageId = newId();
  await run(
    db,
    `INSERT INTO dev_chat_messages (id, admin_email, role, content, action_json, ticket_id, created_at)
     VALUES (?, ?, 'user', ?, NULL, NULL, ?)`,
    userMessageId,
    admin.email,
    message,
    now
  );

  // Last 20 messages (including the one just stored) for continuity.
  const historyRows = (
    await all(
      db,
      `SELECT role, content FROM dev_chat_messages
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?`,
      DEV_CHAT_HISTORY_LIMIT
    )
  ).reverse();

  let replyText = '';
  try {
    const messages = await buildDevChatContext(env, historyRows);
    replyText = await callLlm(env, {
      messages,
      max_tokens: 1200,
      temperature: 0.2,
      json: true,
      timeoutMs: 30000,
    });
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    return c.json({ ok: false, error: `Developer assistant failed to reply: ${detail}` }, 502);
  }

  const { reply, action } = parseDevAssistantReply(replyText);
  const assistantMessageId = newId();
  await run(
    db,
    `INSERT INTO dev_chat_messages (id, admin_email, role, content, action_json, ticket_id, created_at)
     VALUES (?, ?, 'assistant', ?, ?, NULL, ?)`,
    assistantMessageId,
    admin.email,
    reply,
    action ? JSON.stringify(action) : null,
    nowIso()
  );

  return c.json({ ok: true, reply, action, message_id: assistantMessageId });
});

developerRouter.post('/chat/reset', requirePlatformAdmin, async (c) => {
  await run(c.env.DB, 'DELETE FROM dev_chat_messages');
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Jobs — create ticket + dispatch to the AI fixer runner
// ---------------------------------------------------------------------------

/** Normalizes instruction text for duplicate detection. */
function normalizeForDedupe(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Jaccard similarity of word sets, 0..1. */
function similarity(a, b) {
  const words = (s) => new Set(normalizeForDedupe(s).split(' ').filter(Boolean));
  const sa = words(a);
  const sb = words(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared += 1;
  return shared / (sa.size + sb.size - shared);
}

/**
 * Finds a very similar recent job instruction (last 15 minutes) to avoid
 * duplicate tickets from double clicks / repeated chat confirmations.
 * Matches when the normalized first 80 characters are identical or when the
 * word-set Jaccard similarity is >= 0.8.
 */
async function findRecentDuplicate(db, instruction, nowMs) {
  const cutoff = new Date(nowMs - 15 * 60 * 1000).toISOString();
  const rows = await all(
    db,
    `SELECT id, description, created_at FROM tickets
      WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 25`,
    cutoff
  );
  const a = normalizeForDedupe(instruction);
  const prefix = a.slice(0, 80);
  for (const row of rows) {
    const b = normalizeForDedupe(row.description);
    if (!b) continue;
    if (b.slice(0, 80) === prefix) return row.id;
    if (similarity(a, b) >= 0.8) return row.id;
  }
  return null;
}

developerRouter.post('/jobs', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  const body = await readJson(c.req.raw);

  const kind = body.kind === 'fix' || body.kind === 'feature' ? body.kind : null;
  if (!kind) throw new ValidationError('kind must be "fix" or "feature".');
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  if (instruction.length < MIN_INSTRUCTION_LENGTH || instruction.length > MAX_MESSAGE_LENGTH) {
    throw new ValidationError('instruction is required (5–4000 characters).');
  }
  const chatMessageId =
    typeof body.chat_message_id === 'string' && body.chat_message_id.trim() !== ''
      ? body.chat_message_id.trim()
      : null;

  // Dedupe: identical/similar instruction within the last 15 minutes returns the
  // existing ticket instead of creating + dispatching a second one.
  let duplicateId = null;
  try {
    duplicateId = await findRecentDuplicate(db, instruction, Date.now());
  } catch {
    duplicateId = null;
  }
  if (duplicateId) {
    if (chatMessageId) {
      await run(db, 'UPDATE dev_chat_messages SET ticket_id = ? WHERE id = ?', duplicateId, chatMessageId).catch(() => {});
    }
    return c.json({
      ok: true,
      ticket_id: duplicateId,
      duplicate: true,
      message: 'A similar instruction was already sent in the last 15 minutes — the same ticket is reused.',
    });
  }

  // Platform admins live outside orgs; tickets.org_id is NOT NULL, so attach
  // the ticket to the first org (fallback to the default owner org).
  let orgId = DEFAULT_ORG_ID;
  try {
    const org = await first(db, 'SELECT id FROM orgs ORDER BY created_at ASC, rowid ASC LIMIT 1');
    if (org?.id) orgId = org.id;
  } catch {
    /* keep default */
  }

  const type = kind === 'fix' ? 'bug' : 'feature';
  const { ticket, dispatch } = await createTicket(env, db, {
    orgId,
    user: { id: admin.id || 'platform-admin', nama: admin.nama || admin.email, email: admin.email },
    role: 'platform_admin',
    type,
    title: '',
    description: instruction,
    pageUrl: '/platform#developer',
    reporterEmail: admin.email,
  });

  if (chatMessageId) {
    try {
      await run(
        db,
        'UPDATE dev_chat_messages SET ticket_id = ? WHERE id = ?',
        ticket.id,
        chatMessageId
      );
    } catch {
      /* best effort */
    }
  }

  const dispatched = Boolean(dispatch?.ok);
  let warning = null;
  if (dispatch?.disabled) {
    warning = 'AI fixer is disabled by an admin — the ticket is queued without dispatch.';
  } else if (dispatch && !dispatch.ok) {
    warning = dispatch.error || 'Dispatch to AI fixer failed.';
  }
  const message = dispatched
    ? kind === 'fix'
      ? 'Bug fix job sent to AI fixer.'
      : 'Feature job sent to AI fixer.'
    : warning || 'Ticket created.';

  await logAudit(db, {
    orgId,
    actor: admin.email,
    aksi: 'dev_job_created',
    detail: {
      ticket_id: ticket.id,
      kind,
      type,
      dispatched,
      chat_message_id: chatMessageId,
    },
    ip: clientIp(c.req.raw),
  });

  return c.json({
    ok: true,
    ticket_id: ticket.id,
    status: ticket.status,
    dispatched,
    message,
    warning,
  });
});

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

developerRouter.get('/logs/audit', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const rows = await all(
    c.env.DB,
    `SELECT id, org_id, actor, aksi, detail, ip, created_at
       FROM audit_log
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    limit
  );
  const items = rows.map((row) => ({
    ...row,
    detail: safeJsonParse(row.detail) ?? row.detail ?? null,
  }));
  return c.json({ ok: true, items });
});

developerRouter.get('/logs/emails', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const rows = await all(
    c.env.DB,
    `SELECT id, ticket_id, direction, to_email, from_email, subject,
            substr(body, 1, 500) AS body, status, created_at
       FROM ticket_emails
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    limit
  );
  return c.json({ ok: true, items: rows });
});

developerRouter.get('/logs/tickets', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const rows = await all(
    c.env.DB,
    `SELECT m.id, m.ticket_id, t.type, t.status, m.author_type, m.author_nama,
            substr(m.body, 1, 500) AS body, m.created_at
       FROM ticket_messages m
       LEFT JOIN tickets t ON t.id = m.ticket_id
      ORDER BY m.created_at DESC, m.rowid DESC
      LIMIT ?`,
    limit
  );
  return c.json({ ok: true, items: rows });
});

developerRouter.get('/logs/chat', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const db = c.env.DB;
  const rows = await all(
    db,
    `SELECT id, org_id, user_id, tool, args, ok, result, created_at
       FROM chat_audit
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?`,
    limit
  );
  const items = rows.map((row) => {
    const parsedResult = safeJsonParse(row.result);
    const error =
      parsedResult && typeof parsedResult === 'object' && typeof parsedResult.error === 'string'
        ? truncate(parsedResult.error, 300)
        : null;
    return {
      id: row.id,
      org_id: row.org_id,
      user_id: row.user_id,
      tool: row.tool,
      args: safeJsonParse(row.args) ?? row.args ?? null,
      ok: Boolean(row.ok),
      result: parsedResult ?? row.result ?? null,
      error,
      created_at: row.created_at,
    };
  });
  const errors = await all(
    db,
    `SELECT id, status, last_error, fix_attempts, updated_at
       FROM tickets
      WHERE last_error IS NOT NULL
      ORDER BY updated_at DESC, rowid DESC
      LIMIT ?`,
    limit
  );
  return c.json({ ok: true, items, errors });
});

function githubHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'your-app-fixer',
  };
}

async function resolveFixerRepo(env) {
  const { repo } = await readFixerSettings(env);
  return GITHUB_REPO_RE.test(repo) ? repo : '';
}

developerRouter.get('/logs/fixer', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const env = c.env;
  const token = env?.GITHUB_TOKEN;
  const repo = await resolveFixerRepo(env);
  if (!token || !repo) {
    return c.json({
      ok: true,
      items: [],
      warning: !token
        ? 'Failed to fetch GitHub Actions data: GitHub token (GITHUB_TOKEN) is not configured.'
        : 'Failed to fetch GitHub Actions data: AI fixer repo is not configured.',
    });
  }
  try {
    const url = `${GITHUB_API}/repos/${repo}/actions/workflows/${FIXER_WORKFLOW}/runs?per_page=${limit}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      return c.json({
        ok: true,
        items: [],
        warning: `Failed to fetch GitHub Actions data: GitHub returned status ${response.status}`,
      });
    }
    const payload = await response.json().catch(() => null);
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const items = runs.map((run) => ({
      id: run.id,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      run_number: run.run_number ?? null,
      display_title: run.display_title ?? null,
      event: run.event ?? null,
      created_at: run.created_at ?? null,
      updated_at: run.updated_at ?? null,
      html_url: run.html_url ?? null,
      head_sha: run.head_sha ?? null,
      head_branch: run.head_branch ?? null,
      run_attempt: run.run_attempt ?? null,
    }));
    return c.json({ ok: true, items });
  } catch (error) {
    return c.json({
      ok: true,
      items: [],
      warning: `Failed to fetch GitHub Actions data: ${String(error?.message || error).slice(0, 200)}`,
    });
  }
});

developerRouter.get('/logs/fixer/:runId', requirePlatformAdmin, async (c) => {
  const runId = String(c.req.param('runId') ?? '').trim();
  if (!/^\d{1,20}$/.test(runId)) throw new ValidationError('run_id is invalid.');
  const env = c.env;
  const token = env?.GITHUB_TOKEN;
  const repo = await resolveFixerRepo(env);
  if (!token || !repo) {
    return c.json({
      ok: true,
      jobs: [],
      warning: !token
        ? 'Failed to fetch GitHub Actions data: GitHub token (GITHUB_TOKEN) is not configured.'
        : 'Failed to fetch GitHub Actions data: AI fixer repo is not configured.',
    });
  }
  try {
    const response = await fetch(`${GITHUB_API}/repos/${repo}/actions/runs/${runId}/jobs`, {
      method: 'GET',
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      return c.json({
        ok: true,
        jobs: [],
        warning: `Failed to fetch GitHub Actions data: GitHub returned status ${response.status}`,
      });
    }
    const payload = await response.json().catch(() => null);
    const rawJobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
    const jobs = rawJobs.map((job) => ({
      name: job.name ?? null,
      status: job.status ?? null,
      conclusion: job.conclusion ?? null,
      html_url: job.html_url ?? null,
      steps: Array.isArray(job.steps)
        ? job.steps.map((step) => ({
            name: step.name ?? null,
            status: step.status ?? null,
            conclusion: step.conclusion ?? null,
            number: step.number ?? null,
          }))
        : [],
    }));
    return c.json({ ok: true, jobs });
  } catch (error) {
    return c.json({
      ok: true,
      jobs: [],
      warning: `Failed to fetch GitHub Actions data: ${String(error?.message || error).slice(0, 200)}`,
    });
  }
});

// ---------------------------------------------------------------------------
// Credentials inventory + reveal
// ---------------------------------------------------------------------------

function maskEmail(email) {
  const text = String(email ?? '');
  const at = text.indexOf('@');
  if (at <= 0) return '••••••••';
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  return `${local.slice(0, 1)}***@${domain}`;
}

function maskValue(value) {
  const text = String(value ?? '');
  if (!text) return '—';
  if (text.includes('@') && !/\s/.test(text)) return maskEmail(text);
  return '••••••••';
}

/**
 * Fixed allow-list of credentials shown in the Developer View. `envKey` reads
 * from the Worker env at runtime; `settingKey` reads from D1 platform_settings.
 * `info` entries are never revealable.
 */
const CREDENTIAL_DEFS = Object.freeze([
  {
    id: 'resend_api_key',
    name: 'RESEND_API_KEY',
    category: 'email',
    source: 'Worker secret',
    envKey: 'RESEND_API_KEY',
    note: 'Resend API key for OTP, invitations, and ticket email.',
  },
  {
    id: 'resend_from',
    name: 'RESEND_FROM',
    category: 'email',
    source: 'Worker env var',
    envKey: 'RESEND_FROM',
    note: 'Email sender address (From).',
  },
  {
    id: 'mail_domain',
    name: 'MAIL_DOMAIN',
    category: 'email',
    source: 'Worker env var',
    envKey: 'MAIL_DOMAIN',
    note: 'Ticket reply alias domain (default your-app.example.com).',
  },
  {
    id: 'ticket_alias_domain',
    name: 'TICKET_ALIAS_DOMAIN',
    category: 'email',
    source: 'Worker env var',
    envKey: 'TICKET_ALIAS_DOMAIN',
    note: 'Override for the ticket reply alias domain (optional).',
  },
  {
    id: 'github_token',
    name: 'GITHUB_TOKEN',
    category: 'github',
    source: 'Worker secret',
    envKey: 'GITHUB_TOKEN',
    note: 'GitHub token for AI fixer dispatch and reading Actions runs.',
  },
  {
    id: 'github_repo',
    name: 'GITHUB_REPO',
    category: 'github',
    source: 'Worker env var',
    envKey: 'GITHUB_REPO',
    note: 'Default GitHub repo (owner/repo) for the AI fixer.',
  },
  {
    id: 'fixer_token',
    name: 'FIXER_TOKEN',
    category: 'app',
    source: 'Worker secret',
    envKey: 'FIXER_TOKEN',
    note: 'Shared secret for AI fixer runner callbacks (X-Fixer-Token header).',
  },
  {
    id: 'turnstile_secret_key',
    name: 'TURNSTILE_SECRET_KEY',
    category: 'auth',
    source: 'Worker secret',
    envKey: 'TURNSTILE_SECRET_KEY',
    note: 'Cloudflare Turnstile secret key for anti-bot verification.',
  },
  {
    id: 'turnstile_site_key',
    name: 'TURNSTILE_SITE_KEY',
    category: 'auth',
    source: 'Worker env var',
    envKey: 'TURNSTILE_SITE_KEY',
    note: 'Turnstile site key (public, used in the frontend).',
  },
  {
    id: 'webauthn_rp_id',
    name: 'WEBAUTHN_RP_ID',
    category: 'auth',
    source: 'Worker env var',
    envKey: 'WEBAUTHN_RP_ID',
    note: 'Relying Party ID for passkeys.',
  },
  {
    id: 'webauthn_origin',
    name: 'WEBAUTHN_ORIGIN',
    category: 'auth',
    source: 'Worker env var',
    envKey: 'WEBAUTHN_ORIGIN',
    note: 'Allowed origin for passkeys.',
  },
  {
    id: 'public_base_url',
    name: 'PUBLIC_BASE_URL',
    category: 'app',
    source: 'Worker env var',
    envKey: 'PUBLIC_BASE_URL',
    note: 'Public app URL used for links in email.',
  },
  {
    id: 'cloudflare_account_id',
    name: 'CLOUDFLARE_ACCOUNT_ID',
    category: 'cloudflare',
    source: 'Worker env var',
    envKey: 'CLOUDFLARE_ACCOUNT_ID',
    note: 'Cloudflare account ID (optional; used when deploying).',
  },
  {
    id: 'llm_api_key',
    name: 'llm_api_key',
    category: 'ai',
    source: 'D1 platform_settings',
    settingKey: 'llm_api_key',
    note: 'LLM server API key (openai_compatible). Stored in platform_settings.',
  },
  {
    id: 'llm_provider',
    name: 'llm_provider',
    category: 'ai',
    source: 'D1 platform_settings',
    info: true,
    note: 'Active LLM provider (workers_ai or openai_compatible).',
  },
  {
    id: 'llm_base_url',
    name: 'llm_base_url',
    category: 'ai',
    source: 'D1 platform_settings',
    info: true,
    note: 'LLM server base URL (openai_compatible).',
  },
  {
    id: 'llm_model',
    name: 'llm_model',
    category: 'ai',
    source: 'D1 platform_settings',
    info: true,
    note: 'Active LLM model.',
  },
  {
    id: 'workers_ai_binding',
    name: 'AI (Workers AI binding)',
    category: 'ai',
    source: 'Account',
    info: true,
    note: 'Workers AI binding env.AI for chat, vision, and workers_ai LLM.',
  },
  {
    id: 'platform_admins',
    name: 'Platform admin accounts',
    category: 'auth',
    source: 'Account',
    info: true,
    note: 'Platform admin accounts (magic-link login; no password).',
  },
  {
    id: 'owner_account',
    name: 'Owner account',
    category: 'app',
    source: 'Account',
    info: true,
    note: 'Organization owner account (OTP/passkey login; no stored password).',
  },
]);

async function buildCredentialList(env) {
  const db = env.DB;
  const llm = await getLlmConfig(env);
  const admins = await all(
    db,
    "SELECT email FROM platform_admins WHERE status = 'active' ORDER BY created_at ASC"
  ).catch(() => []);
  const owners = await all(
    db,
    "SELECT email FROM users WHERE role = 'owner' AND status = 'active' ORDER BY created_at ASC LIMIT 10"
  ).catch(() => []);
  const adminEmails = admins.map((a) => a.email).filter(Boolean);
  const ownerEmails = owners.map((o) => o.email).filter(Boolean);

  const entries = [];
  for (const def of CREDENTIAL_DEFS) {
    if (def.info) {
      let status = 'info';
      const masked = '—';
      let note = def.note;
      if (def.id === 'workers_ai_binding') {
        status = env?.AI && typeof env.AI.run === 'function' ? 'info' : 'not_set';
        note = status === 'info' ? `${def.note} — available.` : `${def.note} — not available.`;
      } else if (def.id === 'llm_provider') {
        note = `${def.note} Current value: ${llm.provider}.`;
      } else if (def.id === 'llm_base_url') {
        note = `${def.note} Current value: ${llm.base_url || '(empty)'}.`;
      } else if (def.id === 'llm_model') {
        note = `${def.note} Current value: ${llm.model}.`;
      } else if (def.id === 'platform_admins') {
        note = adminEmails.length
          ? `${def.note} Admins: ${adminEmails.join(', ')}`
          : `${def.note} No active admin yet.`;
      } else if (def.id === 'owner_account') {
        note = ownerEmails.length
          ? `${def.note} Owners: ${ownerEmails.join(', ')}`
          : `${def.note} No owner account yet.`;
      }
      entries.push({
        id: def.id,
        name: def.name,
        category: def.category,
        source: def.source,
        status,
        masked,
        revealable: false,
        note,
      });
      continue;
    }

    let value = '';
    if (def.envKey) {
      const raw = env?.[def.envKey];
      value = typeof raw === 'string' ? raw : raw ? String(raw) : '';
    } else if (def.settingKey) {
      value = await readSetting(db, def.settingKey);
    }
    const isSet = value !== '';
    entries.push({
      id: def.id,
      name: def.name,
      category: def.category,
      source: def.source,
      status: isSet ? 'set' : 'not_set',
      masked: isSet ? maskValue(value) : '—',
      revealable: isSet,
      note: def.note,
    });
  }
  return entries;
}

developerRouter.get('/credentials', requirePlatformAdmin, async (c) => {
  c.header('Cache-Control', 'no-store');
  const entries = await buildCredentialList(c.env);
  return c.json({ ok: true, credentials: entries });
});

developerRouter.post('/credentials/reveal', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  c.header('Cache-Control', 'no-store');
  const body = await readJson(c.req.raw);
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const def = CREDENTIAL_DEFS.find((d) => d.id === id && !d.info);
  if (!def) throw httpError(404, 'Credential is not configured');

  let value = '';
  if (def.envKey) {
    const raw = env?.[def.envKey];
    value = typeof raw === 'string' ? raw : raw ? String(raw) : '';
  } else if (def.settingKey) {
    value = await readSetting(db, def.settingKey);
  }
  if (!value) throw httpError(404, 'Credential is not configured');

  // Audit only id + name — NEVER the value.
  await logAudit(db, {
    actor: admin.email,
    aksi: 'dev_credential_reveal',
    detail: { id: def.id, name: def.name },
    ip: clientIp(c.req.raw),
  });

  return c.json({ ok: true, id: def.id, name: def.name, value });
});
