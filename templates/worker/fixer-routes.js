// Fixer callback API — mount this Hono router at /api/fixer.
//
// Called by the GitHub Actions "ai-fixer" workflow. Authentication is a shared
// secret in the `X-Fixer-Token` header (constant-time comparison against
// env.FIXER_TOKEN). Missing env.FIXER_TOKEN -> 503 (never accept unauthenticated).
//
// Endpoints:
//   GET  /api/fixer/config    -> LLM config (provider/model/max_steps) for the runner
//   POST /api/fixer/llm       -> LLM proxy (the runner never sees the provider key)
//   POST /api/fixer/progress  -> runner reports progress
//   POST /api/fixer/result    -> runner reports deployed / failed / no_change
//
// Expected helpers in your Worker (adjust imports to your layout):
//   ../lib/db.js       -> nowIso, run
//   ../lib/validate.js -> readJson, ValidationError
//   ../lib/llm.js      -> callLlm, getLlmConfig
//   ../lib/tickets.js  -> ticket helpers (see templates/worker/tickets.js)

import { Hono } from 'hono';

import { first, nowIso, run } from './db.js';
import { callLlm, getLlmConfig } from './llm.js';
import {
  addSystemMessage,
  addTicketMessage,
  dispatchFixer,
  emailPlatformAdmins,
  emailReporter,
  escalateTicket,
  getTicket,
  MAX_FIX_ATTEMPTS,
  notifyReporterInApp,
  publicTicket,
  retryReporterMessage,
  ticketStatusLabel,
  TICKET_STATUSES,
} from './tickets.js';
import { readJson, ValidationError } from './validate.js';

export const fixerRouter = new Hono();

/**
 * Maximum fix attempts before escalation. Reads `ai_max_attempts` from
 * `platform_settings` (written by ai-settings-routes.js, clamped 1..10);
 * falls back to MAX_FIX_ATTEMPTS when unset or unreadable.
 */
export async function resolveMaxAttempts(env) {
  try {
    const row = await first(
      env.DB,
      `SELECT value FROM platform_settings
        WHERE key IN ('ai_max_attempts', 'ai_fixer_max_attempts')
        ORDER BY CASE key WHEN 'ai_max_attempts' THEN 0 ELSE 1 END
        LIMIT 1`
    );
    const parsed = Number.parseInt(String(row?.value ?? ''), 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10) return parsed;
  } catch {
    /* fall back to default */
  }
  return MAX_FIX_ATTEMPTS;
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || b.length === 0) return false;
  let diff = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let i = 0; i < max; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/** Middleware: shared-secret auth for fixer callbacks. */
async function requireFixerToken(c, next) {
  const expected = c.env?.FIXER_TOKEN;
  if (!expected) {
    return c.json({ ok: false, error: 'Fixer belum dikonfigurasi.' }, 503);
  }
  const provided = c.req.header('X-Fixer-Token') || '';
  if (!constantTimeEqual(provided, String(expected))) {
    return c.json({ ok: false, error: 'Akses ditolak' }, 401);
  }
  await next();
}

fixerRouter.use('*', requireFixerToken);

function notFound(message = 'Tiket tidak ditemukan.') {
  const error = new Error(message);
  error.status = 404;
  return error;
}

function requireTicketId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw new ValidationError('ticket_id wajib diisi.');
  return id;
}

/**
 * Reads the optional `attempt` field from a runner callback. Returns null when
 * omitted (backward compatible with older runners), otherwise a positive int.
 */
function parseAttempt(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

/** True when a callback belongs to an older attempt than the current one. */
function isStaleAttempt(ticket, attempt) {
  if (attempt === null) return false;
  return attempt < Number(ticket.fix_attempts ?? 0);
}

const STALE_RESPONSE = Object.freeze({ ok: false, stale: true, error: 'Percobaan ini sudah usang.' });

// Terminal / deployed statuses that a late failure callback must never reset.
const PROTECTED_STATUSES = new Set([
  TICKET_STATUSES.MENUNGGU_VERIFIKASI,
  TICKET_STATUSES.SELESAI,
]);

// ---------------------------------------------------------------------------
// GET /api/fixer/config — LLM config + repo/test info for the Actions runner
// ---------------------------------------------------------------------------

fixerRouter.get('/config', async (c) => {
  const config = await getLlmConfig(c.env);
  return c.json({
    ok: true,
    provider: config.provider,
    base_url: config.base_url || '',
    model: config.model,
    // Never expose the raw provider key: the runner talks to /api/fixer/llm.
    api_key_set: Boolean(config.api_key),
    max_steps: config.max_steps,
    repo: c.env.GITHUB_REPO || '',
    test_cmd: c.env.FIXER_TEST_CMD || 'npm test',
  });
});

// ---------------------------------------------------------------------------
// POST /api/fixer/llm — LLM proxy for the Actions runner.
//
// The runner never sees the raw provider API key: it sends chat messages here
// and the Worker calls the configured provider (Workers AI or OpenAI-compatible)
// on its behalf.
// ---------------------------------------------------------------------------

const LLM_ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const LLM_MAX_TOTAL_BYTES = 400 * 1024; // 400KB of message content per request
const LLM_MAX_MESSAGES = 200;

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

fixerRouter.post('/llm', async (c) => {
  const body = await readJson(c.req.raw);
  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new ValidationError('messages harus berupa array yang tidak kosong.');
  }
  if (rawMessages.length > LLM_MAX_MESSAGES) {
    throw new ValidationError(`messages maksimal ${LLM_MAX_MESSAGES} item.`);
  }
  const messages = [];
  let totalBytes = 0;
  for (const [index, item] of rawMessages.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ValidationError(`messages[${index}] harus berupa objek.`);
    }
    const role = typeof item.role === 'string' ? item.role.trim().toLowerCase() : '';
    if (!LLM_ALLOWED_ROLES.has(role)) {
      throw new ValidationError(`messages[${index}].role harus system, user, atau assistant.`);
    }
    if (typeof item.content !== 'string') {
      throw new ValidationError(`messages[${index}].content harus berupa string.`);
    }
    totalBytes += byteLength(item.content);
    if (totalBytes > LLM_MAX_TOTAL_BYTES) {
      throw new ValidationError('Total ukuran pesan melebihi batas 400KB.');
    }
    messages.push({ role, content: item.content });
  }

  let maxTokens = 1024;
  if (body.max_tokens !== undefined && body.max_tokens !== null) {
    const parsed = Number(body.max_tokens);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16384) {
      throw new ValidationError('max_tokens harus bilangan bulat 1–16384.');
    }
    maxTokens = parsed;
  }
  let temperature = 0.2;
  if (body.temperature !== undefined && body.temperature !== null) {
    const parsed = Number(body.temperature);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
      throw new ValidationError('temperature harus antara 0 dan 2.');
    }
    temperature = parsed;
  }

  try {
    const text = await callLlm(c.env, {
      messages,
      max_tokens: maxTokens,
      temperature,
      timeoutMs: 90000,
    });
    return c.json({ ok: true, text });
  } catch (error) {
    const message = String(error?.message || error || 'Gagal memanggil LLM.');
    // Configuration problems (provider not set up) are 503; upstream failures 502.
    const isConfigError = /belum diatur|belum tersedia|tidak dikenal|wajib diisi|tidak valid/i.test(message);
    return c.json({ ok: false, error: message.slice(0, 500) }, isConfigError ? 503 : 502);
  }
});

// ---------------------------------------------------------------------------
// POST /api/fixer/progress — runner reports it is working
// ---------------------------------------------------------------------------

fixerRouter.post('/progress', async (c) => {
  const db = c.env.DB;
  const body = await readJson(c.req.raw);
  const ticketId = requireTicketId(body.ticket_id);
  const status = String(body.status ?? '').trim().toLowerCase();
  if (status !== 'running' && status !== 'info') {
    throw new ValidationError("status harus 'running' atau 'info'.");
  }
  const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
  const attempt = parseAttempt(body.attempt);

  const ticket = await getTicket(db, ticketId);
  if (!ticket) throw notFound();
  if (isStaleAttempt(ticket, attempt)) {
    return c.json(STALE_RESPONSE, 409);
  }

  const now = nowIso();
  if (status === 'running') {
    await run(
      db,
      'UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?',
      TICKET_STATUSES.DIPROSES,
      now,
      ticket.id
    );
    await addSystemMessage(db, ticket, message || 'Fixer sedang mengerjakan tiket ini.');
  } else {
    await addTicketMessage(db, {
      ticketId: ticket.id,
      orgId: ticket.org_id,
      authorType: 'system',
      authorId: null,
      authorNama: 'Fixer',
      body: message || 'Fixer melaporkan progres.',
    });
    await run(db, 'UPDATE tickets SET updated_at = ? WHERE id = ?', now, ticket.id);
  }

  const fresh = await getTicket(db, ticket.id);
  return c.json({ ok: true, ticket: publicTicket(fresh) });
});

// ---------------------------------------------------------------------------
// POST /api/fixer/result — runner reports the outcome
// ---------------------------------------------------------------------------

fixerRouter.post('/result', async (c) => {
  const db = c.env.DB;
  const body = await readJson(c.req.raw);
  const ticketId = requireTicketId(body.ticket_id);
  const status = String(body.status ?? '').trim().toLowerCase();
  if (!['deployed', 'failed', 'no_change'].includes(status)) {
    throw new ValidationError("status harus 'deployed', 'failed', atau 'no_change'.");
  }
  const commitSha = typeof body.commit_sha === 'string' ? body.commit_sha.trim().slice(0, 100) : null;
  const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 4000) : null;
  const errorText = typeof body.error === 'string' ? body.error.trim().slice(0, 4000) : null;
  const attempt = parseAttempt(body.attempt);

  const ticket = await getTicket(db, ticketId);
  if (!ticket) throw notFound();
  if (isStaleAttempt(ticket, attempt)) {
    return c.json(STALE_RESPONSE, 409);
  }
  const now = nowIso();

  if (status === 'deployed') {
    await run(
      db,
      `UPDATE tickets
          SET status = ?, commit_sha = ?, last_fix_summary = ?, last_error = NULL, updated_at = ?
        WHERE id = ?`,
      TICKET_STATUSES.MENUNGGU_VERIFIKASI,
      commitSha,
      summary,
      now,
      ticket.id
    );
    await addSystemMessage(
      db,
      ticket,
      summary
        ? `Perbaikan sudah dipasang${commitSha ? ` (commit ${commitSha.slice(0, 7)})` : ''}. ${summary}`
        : `Perbaikan sudah dipasang${commitSha ? ` (commit ${commitSha.slice(0, 7)})` : ''}.`
    );
    const updated = {
      ...ticket,
      status: TICKET_STATUSES.MENUNGGU_VERIFIKASI,
      commit_sha: commitSha,
      last_fix_summary: summary,
    };
    await notifyReporterInApp(db, updated, {
      type: 'ticket_fixed',
      title: 'Perbaikan sudah dipasang',
      body: 'Perbaikan sudah dipasang — mohon cek lagi',
      data: { status: TICKET_STATUSES.MENUNGGU_VERIFIKASI, commit_sha: commitSha },
    });
    await emailReporter(c.env, updated, {
      statusLabel: 'Menunggu Verifikasi',
      message: 'Perbaikan sudah dipasang — mohon cek lagi',
    });
    const fresh = await getTicket(db, ticket.id);
    return c.json({ ok: true, ticket: publicTicket(fresh) });
  }

  const reason = errorText || summary || (status === 'no_change' ? 'Tidak ada perubahan yang diperlukan.' : 'Perbaikan gagal.');
  const attempts = Number(ticket.fix_attempts ?? 0);
  const maxAttempts = await resolveMaxAttempts(c.env);

  // Already escalated: ignore repeated failure callbacks (no duplicate emails
  // or system messages; the manager handles it from here).
  if (ticket.status === TICKET_STATUSES.ESKALASI) {
    return c.json({ ok: true, ticket: publicTicket(ticket), escalated: true, already_escalated: true });
  }

  // A late failure callback must never pull a deployed/closed ticket back into
  // the queue: ignore it and keep the ticket where it is.
  if (PROTECTED_STATUSES.has(ticket.status)) {
    return c.json({ ok: true, ticket: publicTicket(ticket), ignored: true, protected_status: true });
  }

  // Attempts exhausted -> escalate to the platform manager (status `eskalasi`),
  // notify all active platform admins and the reporter.
  if (attempts >= maxAttempts) {
    await escalateTicket(c.env, db, ticket, { reason, summary, maxAttempts });
    const fresh = await getTicket(db, ticket.id);
    return c.json({ ok: true, ticket: publicTicket(fresh), escalated: true });
  }

  // Still under the cap -> auto retry once more (next attempt = attempts + 1).
  const nextAttempt = attempts + 1;
  await run(
    db,
    `UPDATE tickets
        SET status = ?, fix_attempts = ?, last_error = ?, last_fix_summary = ?, updated_at = ?
      WHERE id = ?`,
    TICKET_STATUSES.ANTRI,
    nextAttempt,
    reason,
    summary,
    now,
    ticket.id
  );
  const retryMessage = retryReporterMessage(nextAttempt, maxAttempts);
  await addSystemMessage(
    db,
    ticket,
    `${status === 'no_change' ? 'Fixer tidak menemukan perubahan yang perlu dilakukan.' : 'Perbaikan gagal.'} ${reason} ${retryMessage}`
  );
  const updated = {
    ...ticket,
    status: TICKET_STATUSES.ANTRI,
    fix_attempts: nextAttempt,
    last_error: reason,
    last_fix_summary: summary ?? ticket.last_fix_summary ?? null,
  };
  await notifyReporterInApp(db, updated, {
    type: 'ticket_retry',
    title: 'Perbaikan otomatis dicoba lagi',
    body: retryMessage,
    data: { status: TICKET_STATUSES.ANTRI, attempt: nextAttempt },
  });
  await emailReporter(c.env, updated, {
    statusLabel: ticketStatusLabel(TICKET_STATUSES.ANTRI),
    message: retryMessage,
  });
  await emailPlatformAdmins(c.env, db, {
    ticket: updated,
    statusLabel: ticketStatusLabel(TICKET_STATUSES.ANTRI),
    message: `${reason} (${retryMessage})`,
    subject: `Perbaikan gagal, dicoba lagi (${nextAttempt}/${maxAttempts}): ${ticket.title || ticket.id}`,
  });
  const dispatch = await dispatchFixer(c.env, updated, { attempt: nextAttempt });
  const fresh = await getTicket(db, ticket.id);
  return c.json({ ok: true, ticket: publicTicket(fresh), dispatch });
});
