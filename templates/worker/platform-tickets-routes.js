// Platform Admin — ticket + read-only AI status routes (reference Hono routes).
//
// Mount at /api/platform (same router as ai-settings-routes.js). Every route is
// behind requirePlatformAdmin.
//
// Routes:
//   GET  /tickets                 ?status=&type=&limit=   -> { ok, tickets }
//   GET  /tickets/:id                                    -> { ok, ticket, messages, emails }
//   POST /tickets/:id/approve     { note }               -> approve feature, dispatch fixer
//   POST /tickets/:id/reject      { note }               -> reject feature
//   POST /tickets/:id/dispatch    { force? }             -> manual re-dispatch (guarded)
//   GET  /ai-status                                      -> read-only fixer/LLM status strip
//   GET  /organizations                                  -> { ok, organizations }
//
// Expected helpers in your Worker (adjust imports to your layout):
//   ./db.js             -> all, first, newId, nowIso, run
//   ./tickets.js        -> getTicket, getTicketWithOrg, listTicketMessages, publicTicket,
//                          addSystemMessage, emailReporter, dispatchFixer,
//                          notifyReporterInApp, TICKET_STATUSES
//   ./ticketEmail.js    -> listTicketEmails
//   ./fixer-dispatch.js -> requestManualDispatch, canManualDispatch
//   ./platformAuth.js   -> requirePlatformAdmin
//   ./validate.js       -> readJson, ValidationError
//   ./audit.js          -> logAudit (optional; falls back to a direct INSERT)
//   ./ratelimit.js      -> clientIp (optional; falls back to a header read)

import { Hono } from 'hono';

import { all, first, newId, nowIso, run } from './db.js';
import { requirePlatformAdmin } from './platformAuth.js';
import { readJson, ValidationError } from './validate.js';
import {
  addSystemMessage,
  dispatchFixer,
  emailReporter,
  getTicket,
  getTicketWithOrg,
  listTicketMessages,
  notifyReporterInApp,
  publicTicket,
  TICKET_STATUSES,
  ticketStatusLabel,
} from './tickets.js';
import { listTicketEmails } from './ticketEmail.js';
import { canManualDispatch, requestManualDispatch } from './fixer-dispatch.js';

export const platformTicketsRouter = new Hono();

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

function parseLimit(c) {
  const raw = Number.parseInt(String(c.req.query('limit') ?? ''), 10);
  if (!Number.isInteger(raw)) return 50;
  return Math.min(200, Math.max(1, raw));
}

const ALLOWED_STATUSES = new Set(Object.values(TICKET_STATUSES));
const ALLOWED_TYPES = new Set(['bug', 'feature']);

// ---------------------------------------------------------------------------
// Ticket list + detail
// ---------------------------------------------------------------------------

platformTicketsRouter.get('/tickets', requirePlatformAdmin, async (c) => {
  const limit = parseLimit(c);
  const status = String(c.req.query('status') ?? '').trim();
  const type = String(c.req.query('type') ?? '').trim();

  const where = [];
  const params = [];
  if (status && ALLOWED_STATUSES.has(status)) {
    where.push('status = ?');
    params.push(status);
  }
  if (type && ALLOWED_TYPES.has(type)) {
    where.push('type = ?');
    params.push(type);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await all(
    c.env.DB,
    `SELECT * FROM tickets ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ...params,
    limit
  );
  return c.json({ ok: true, tickets: rows.map((row) => publicTicket(row)) });
});

platformTicketsRouter.get('/tickets/:id', requirePlatformAdmin, async (c) => {
  const id = String(c.req.param('id') ?? '').trim();
  if (!id) throw new ValidationError('Ticket id is required.');
  const db = c.env.DB;
  const row = await getTicketWithOrg(db, id);
  if (!row) {
    return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);
  }
  const [messages, emails] = await Promise.all([
    listTicketMessages(db, id).catch(() => []),
    listTicketEmails(db, id).catch(() => []),
  ]);
  return c.json({
    ok: true,
    ticket: publicTicket(row, { org_nama: row.org_nama ?? null }),
    messages: messages || [],
    emails: emails || [],
  });
});

// ---------------------------------------------------------------------------
// Approve / reject feature requests
// ---------------------------------------------------------------------------

platformTicketsRouter.post('/tickets/:id/approve', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  const id = String(c.req.param('id') ?? '').trim();
  const body = await readJson(c.req.raw).catch(() => ({}));
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';

  const ticket = await getTicket(db, id);
  if (!ticket) return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);
  if (ticket.status !== TICKET_STATUSES.MENUNGGU_APPROVAL) {
    return c.json(
      { ok: false, error: `Tiket berstatus "${ticket.status}" tidak bisa disetujui.` },
      409
    );
  }

  const now = nowIso();
  await run(
    db,
    `UPDATE tickets
        SET status = ?, fix_attempts = 1, approved_by = ?, approved_at = ?,
            approval_note = ?, updated_at = ?
      WHERE id = ?`,
    TICKET_STATUSES.ANTRI,
    admin.email || admin.id || 'admin',
    now,
    note || null,
    now,
    id
  );

  const updated = await getTicket(db, id);
  await addSystemMessage(
    db,
    updated,
    note ? `Disetujui manager: ${note}` : 'Disetujui manager — masuk antrean perbaikan.'
  );

  const dispatch = await dispatchFixer(env, updated, { attempt: 1 });

  await emailReporter(env, updated, {
    statusLabel: ticketStatusLabel(TICKET_STATUSES.ANTRI),
    message: note || 'Usulan fitur Anda disetujui dan mulai dikerjakan.',
  });
  await notifyReporterInApp(db, updated, {
    type: 'ticket_update',
    title: 'Usulan fitur disetujui',
    body: note || 'Usulan fitur Anda disetujui dan mulai dikerjakan.',
  });

  await logAudit(db, {
    orgId: updated.org_id,
    actor: admin.email,
    aksi: 'ticket_approved',
    detail: { ticket_id: id, note: note || null, dispatched: Boolean(dispatch?.ok) },
    ip: clientIp(c.req.raw),
  });

  const fresh = await getTicket(db, id);
  return c.json({
    ok: true,
    ticket: publicTicket(fresh),
    dispatched: Boolean(dispatch?.ok),
    warning: dispatch && !dispatch.ok ? dispatch.error || 'Dispatch gagal.' : null,
  });
});

platformTicketsRouter.post('/tickets/:id/reject', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  const id = String(c.req.param('id') ?? '').trim();
  const body = await readJson(c.req.raw).catch(() => ({}));
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';

  const ticket = await getTicket(db, id);
  if (!ticket) return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);
  if (ticket.status !== TICKET_STATUSES.MENUNGGU_APPROVAL) {
    return c.json(
      { ok: false, error: `Tiket berstatus "${ticket.status}" tidak bisa ditolak.` },
      409
    );
  }

  const now = nowIso();
  await run(
    db,
    `UPDATE tickets
        SET status = ?, approval_note = ?, approved_by = ?, approved_at = ?, updated_at = ?
      WHERE id = ?`,
    TICKET_STATUSES.DITOLAK,
    note || null,
    admin.email || admin.id || 'admin',
    now,
    now,
    id
  );

  const updated = await getTicket(db, id);
  await addSystemMessage(
    db,
    updated,
    note ? `Ditolak manager: ${note}` : 'Usulan fitur ditolak manager.'
  );

  await emailReporter(env, updated, {
    statusLabel: ticketStatusLabel(TICKET_STATUSES.DITOLAK),
    message: note || 'Usulan fitur belum bisa kami kerjakan saat ini.',
  });
  await notifyReporterInApp(db, updated, {
    type: 'ticket_update',
    title: 'Usulan fitur ditolak',
    body: note || 'Usulan fitur belum bisa kami kerjakan saat ini.',
  });

  await logAudit(db, {
    orgId: updated.org_id,
    actor: admin.email,
    aksi: 'ticket_rejected',
    detail: { ticket_id: id, note: note || null },
    ip: clientIp(c.req.raw),
  });

  const fresh = await getTicket(db, id);
  return c.json({ ok: true, ticket: publicTicket(fresh) });
});

// ---------------------------------------------------------------------------
// Manual dispatch (guarded)
// ---------------------------------------------------------------------------

platformTicketsRouter.post('/tickets/:id/dispatch', requirePlatformAdmin, async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const env = c.env;
  const db = env.DB;
  const id = String(c.req.param('id') ?? '').trim();
  const body = await readJson(c.req.raw).catch(() => ({}));
  const force = body.force === true;

  const ticket = await getTicket(db, id);
  if (!ticket) return c.json({ ok: false, error: 'Tiket tidak ditemukan.' }, 404);

  const guard = canManualDispatch(ticket, { force });
  if (!guard.ok) {
    return c.json({ ok: false, error: guard.error }, guard.status || 409);
  }

  const result = await requestManualDispatch(env, ticket, { force });
  if (!result.ok) {
    return c.json(
      { ok: false, error: result.error || 'Dispatch gagal.', ticket: publicTicket(await getTicket(db, id)) },
      result.status || 502
    );
  }

  await logAudit(db, {
    orgId: ticket.org_id,
    actor: admin.email,
    aksi: 'ticket_dispatched',
    detail: { ticket_id: id, attempt: result.attempt ?? null, force },
    ip: clientIp(c.req.raw),
  });

  const fresh = await getTicket(db, id);
  return c.json({
    ok: true,
    ticket: publicTicket(fresh),
    attempt: result.attempt ?? null,
  });
});

// ---------------------------------------------------------------------------
// Read-only AI status strip (Admin view)
// ---------------------------------------------------------------------------

platformTicketsRouter.get('/ai-status', requirePlatformAdmin, async (c) => {
  const env = c.env;
  const db = env.DB;
  const [enabledRaw, provider, model, repo, branch, maxAttempts, notifyEmail] = await Promise.all([
    readSetting(db, 'ai_fixer_enabled'),
    readSetting(db, 'llm_provider'),
    readSetting(db, 'llm_model'),
    readSetting(db, 'github_repo'),
    readSetting(db, 'github_branch'),
    readSetting(db, 'ai_max_attempts'),
    readSetting(db, 'ai_notify_email'),
  ]);
  const attempts = Number.parseInt(maxAttempts, 10);
  return c.json({
    ok: true,
    status: {
      ai_fixer_enabled: enabledRaw !== 'false' && enabledRaw !== '0',
      llm_provider: provider || 'workers_ai',
      llm_model: model || null,
      github_repo: repo || env?.GITHUB_REPO || null,
      github_branch: branch || 'main',
      ai_max_attempts: Number.isInteger(attempts) && attempts >= 1 && attempts <= 10 ? attempts : 3,
      ai_notify_email: notifyEmail !== 'false' && notifyEmail !== '0',
      fixer_token_set: Boolean(env?.FIXER_TOKEN),
      github_token_set: Boolean(env?.GITHUB_TOKEN),
    },
  });
});

// ---------------------------------------------------------------------------
// Organizations (Admin view — read-only list)
// ---------------------------------------------------------------------------

platformTicketsRouter.get('/organizations', requirePlatformAdmin, async (c) => {
  const db = c.env.DB;
  try {
    const rows = await all(
      db,
      `SELECT id, nama, created_at FROM orgs ORDER BY created_at ASC, rowid ASC LIMIT 200`
    );
    return c.json({ ok: true, organizations: rows || [] });
  } catch {
    return c.json({
      ok: true,
      organizations: [],
      warning: 'Tabel orgs belum tersedia di database ini.',
    });
  }
});
