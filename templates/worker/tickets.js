// Ticket lifecycle + notifications + fixer dispatch — the single place that
// decides what happens to a bug report or feature request.
//
// Lifecycle (statuses):
//   bug      -> `antri` immediately + dispatch fixer (attempt 1)
//   feature  -> `menunggu_approval` until an admin approves
//               (auto-approved when the reporter email is an active platform
//                admin: goes straight to `antri` + dispatch)
//   fixer deployed  -> `menunggu_verifikasi`
//   reporter says it still fails / sends a revision -> `revisi` + re-dispatch
//   fixer failed, attempts < MAX_FIX_ATTEMPTS -> back to `antri` + re-dispatch
//   fixer failed, attempts >= MAX_FIX_ATTEMPTS -> `eskalasi` (admin handles it)
//   reporter confirms fixed -> `selesai`; admin rejects a feature -> `ditolak`
//
// This module is a portable reference: the ticket/notification/email helpers
// are best-effort and never throw from notification paths. It expects your
// Worker to provide:
//   ./db.js              -> all, first, newId, nowIso, run
//   ./platformAuth.js    -> findActivePlatformAdmin(env, email)
//   ./ticketAttachments.js -> attachmentNote (optional; simple fallback below)
//   ./hash.js            -> randomHex
//   ./resend.js          -> sendTicketUpdateEmail(env, {...})

import { all, first, newId, nowIso, run } from './db.js';
import { dispatchFixer } from './fixer-dispatch.js';
import { randomHex } from './hash.js';
import { findActivePlatformAdmin } from './platformAuth.js';

// Re-exported so fixer-routes.js can import it from ./tickets.js alongside the
// other ticket helpers.
export { dispatchFixer };

export const MAX_FIX_ATTEMPTS = 3;

export const TICKET_STATUSES = Object.freeze({
  MENUNGGU_APPROVAL: 'menunggu_approval',
  ANTRI: 'antri',
  DIPROSES: 'diproses',
  MENUNGGU_VERIFIKASI: 'menunggu_verifikasi',
  REVISI: 'revisi',
  SELESAI: 'selesai',
  DITOLAK: 'ditolak',
  GAGAL: 'gagal',
  ESKALASI: 'eskalasi',
});

export const TICKET_STATUS_LABELS = Object.freeze({
  menunggu_approval: 'Menunggu Persetujuan',
  antri: 'Antre',
  diproses: 'Sedang Diproses',
  menunggu_verifikasi: 'Menunggu Verifikasi',
  revisi: 'Revisi',
  selesai: 'Selesai',
  ditolak: 'Ditolak',
  gagal: 'Gagal',
  eskalasi: 'Diteruskan ke Manager',
});

export const TICKET_TYPES = Object.freeze(['bug', 'feature']);

export const ESCALATION_SYSTEM_MESSAGE = `AI tidak bisa memperbaiki setelah ${MAX_FIX_ATTEMPTS} percobaan. Diteruskan ke manager.`;
export const ESCALATION_REPORTER_MESSAGE =
  'Laporan bug Anda belum bisa diperbaiki otomatis dan sudah diteruskan ke manager. Kami akan kabari hasilnya lewat email.';

/** System-message wording for the escalation, honouring a custom attempt cap. */
export function escalationSystemMessage(maxAttempts = MAX_FIX_ATTEMPTS) {
  return `AI tidak bisa memperbaiki setelah ${maxAttempts} percobaan. Diteruskan ke manager.`;
}

/** Reporter-facing wording when the fixer fails before the last attempt. */
export function retryReporterMessage(attempt, maxAttempts = MAX_FIX_ATTEMPTS) {
  return `Perbaikan otomatis belum berhasil, dicoba lagi (percobaan ${attempt} dari ${maxAttempts}).`;
}

/** Confirmation wording shown after a ticket is created (chat + compose sheet). */
export function ticketCreatedConfirmation(type, email, status = null) {
  if (type === 'feature') {
    if (status === TICKET_STATUSES.ANTRI) {
      return `Usulan fitur sudah kami terima dan langsung diproses. Hasilnya akan kami kabari lewat email ke ${email}.`;
    }
    return `Usulan fitur sudah kami terima dan menunggu persetujuan manager. Mohon tunggu — kami akan kabari lewat email ke ${email}.`;
  }
  return `Laporan bug sudah kami terima dan sedang diperiksa. Hasilnya akan kami kabari lewat email ke ${email}.`;
}

/** Short single-line preview of a ticket message/description (never a title). */
export function ticketPreview(text, max = 72) {
  const firstLine = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || '';
  if (firstLine.length <= max) return firstLine;
  return `${firstLine.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function ticketStatusLabel(status) {
  return TICKET_STATUS_LABELS[String(status || '')] || String(status || '');
}

export function newTicketId() {
  return `tkt_${randomHex(8)}`;
}

export function publicTicket(row, extra = {}) {
  if (!row) return null;
  return {
    id: row.id,
    org_id: row.org_id,
    reporter_user_id: row.reporter_user_id,
    reporter_nama: row.reporter_nama ?? null,
    reporter_email: row.reporter_email ?? null,
    reporter_role: row.reporter_role ?? null,
    type: row.type,
    title: row.title ?? '',
    title_label: row.title || ticketPreview(row.description),
    description: row.description,
    page_url: row.page_url ?? null,
    status: row.status,
    status_label: ticketStatusLabel(row.status),
    priority: row.priority ?? 'normal',
    approved_by: row.approved_by ?? null,
    approved_at: row.approved_at ?? null,
    approval_note: row.approval_note ?? null,
    fix_attempts: Number(row.fix_attempts ?? 0),
    branch: row.branch ?? null,
    commit_sha: row.commit_sha ?? null,
    last_fix_summary: row.last_fix_summary ?? null,
    last_error: row.last_error ?? null,
    verified_at: row.verified_at ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    ...extra,
  };
}

/** Inserts a ticket message (author_type: system|admin|reporter). */
export async function addTicketMessage(db, {
  ticketId,
  orgId,
  authorType,
  authorId = null,
  authorNama = null,
  body,
  createdAt = nowIso(),
}) {
  const id = `tmsg_${randomHex(8)}`;
  await run(
    db,
    `INSERT INTO ticket_messages
       (id, ticket_id, org_id, author_type, author_id, author_nama, body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    ticketId,
    orgId,
    authorType,
    authorId,
    authorNama,
    String(body ?? ''),
    createdAt
  );
  return id;
}

export async function addSystemMessage(db, ticket, body) {
  return await addTicketMessage(db, {
    ticketId: ticket.id,
    orgId: ticket.org_id,
    authorType: 'system',
    authorId: null,
    authorNama: 'Sistem',
    body,
  });
}

export async function listTicketMessages(db, ticketId) {
  return await all(
    db,
    `SELECT id, ticket_id, org_id, author_type, author_id, author_nama, body, created_at
       FROM ticket_messages
      WHERE ticket_id = ?
      ORDER BY created_at ASC, rowid ASC`,
    ticketId
  );
}

export async function getTicket(db, id) {
  return await first(db, 'SELECT * FROM tickets WHERE id = ? LIMIT 1', String(id ?? ''));
}

export async function getTicketWithOrg(db, id) {
  return await first(
    db,
    `SELECT t.*, o.nama AS org_nama
       FROM tickets t
       LEFT JOIN orgs o ON o.id = t.org_id
      WHERE t.id = ?
      LIMIT 1`,
    String(id ?? '')
  );
}

/** Best-effort in-app notification to the ticket reporter (never throws). */
export async function notifyReporterInApp(db, ticket, { type = 'ticket_update', title, body, data = {} }) {
  try {
    await run(
      db,
      `INSERT INTO notifications (id, org_id, user_id, type, title, body, data, read_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      newId(),
      ticket.org_id,
      ticket.reporter_user_id,
      type,
      String(title || 'Pembaruan tiket'),
      body ?? null,
      JSON.stringify({ ticketId: ticket.id, ticketTitle: ticket.title, ...data }),
      nowIso()
    );
    return true;
  } catch (error) {
    console.error('[tickets] Gagal membuat notifikasi:', error);
    return false;
  }
}

/** Best-effort email to the ticket reporter (never throws). */
export async function emailReporter(env, ticket, { statusLabel, message }) {
  if (!ticket?.reporter_email) return { ok: false, skipped: true };
  try {
    const { sendTicketUpdateEmail } = await import('./resend.js');
    return await sendTicketUpdateEmail(env, {
      to: ticket.reporter_email,
      nama: ticket.reporter_nama || 'Pengguna',
      ticket,
      statusLabel: statusLabel || ticketStatusLabel(ticket.status),
      message,
    });
  } catch (error) {
    console.error('[tickets] Gagal mengirim email pelapor:', error);
    return { ok: false, error: 'Gagal mengirim email.' };
  }
}

/** All active platform admins. */
export async function listPlatformAdmins(db) {
  try {
    return await all(
      db,
      "SELECT id, email, nama FROM platform_admins WHERE status = 'active' ORDER BY created_at ASC"
    );
  } catch {
    return [];
  }
}

/** Best-effort email to every active platform admin (never throws). */
export async function emailPlatformAdmins(env, db, { ticket, statusLabel, message, subject }) {
  const admins = await listPlatformAdmins(db);
  const results = [];
  const { sendTicketUpdateEmail } = await import('./resend.js');
  for (const admin of admins) {
    if (!admin.email) continue;
    try {
      const result = await sendTicketUpdateEmail(env, {
        to: admin.email,
        nama: admin.nama || 'Admin',
        ticket,
        statusLabel: statusLabel || ticketStatusLabel(ticket?.status),
        message,
        subject,
      });
      results.push({ email: admin.email, ...result });
    } catch (error) {
      console.error('[tickets] Gagal mengirim email admin:', error);
      results.push({ email: admin.email, ok: false });
    }
  }
  return results;
}

export function isOrgWideRole(role) {
  const r = String(role || '').toLowerCase();
  return r === 'owner' || r === 'assistant_director';
}

/**
 * Creates a ticket (bug or feature) with an optional set of screenshots.
 * Shared by POST /api/tickets and the chat agent's create_ticket tool.
 *
 * Bug -> status `antri` + fixer dispatch (attempt 1).
 * Feature -> status `menunggu_approval` (manager approval) unless the reporter
 * email belongs to an active platform admin: then it is auto-approved and goes
 * straight to `antri` + fixer dispatch (attempt 1), same as a bug.
 */
export async function createTicket(env, db, {
  orgId,
  user,
  role = null,
  type,
  title = '',
  description,
  pageUrl = null,
  reporterEmail = null,
  images = [],
}) {
  const id = newTicketId();
  const now = nowIso();
  const effectiveReporterEmail = reporterEmail ?? user.email ?? null;

  // Platform admins do not need manager approval for their own feature
  // requests: match their email case-insensitively against active admins.
  let adminReporter = null;
  if (effectiveReporterEmail) {
    try {
      adminReporter = await findActivePlatformAdmin(env, effectiveReporterEmail);
    } catch {
      adminReporter = null;
    }
  }
  const isAdminReporter = Boolean(adminReporter);
  const autoProcess = type === 'bug' || isAdminReporter;
  const initialStatus = autoProcess ? TICKET_STATUSES.ANTRI : TICKET_STATUSES.MENUNGGU_APPROVAL;
  const initialAttempts = autoProcess ? 1 : 0;

  await run(
    db,
    `INSERT INTO tickets
       (id, org_id, reporter_user_id, reporter_nama, reporter_email, reporter_role,
        type, title, description, page_url, status, priority, fix_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
    id,
    orgId,
    user.id,
    user.nama ?? null,
    effectiveReporterEmail,
    role || null,
    type,
    title,
    description,
    pageUrl,
    initialStatus,
    initialAttempts,
    now,
    now
  );

  // Store screenshots before anything else is announced. On failure, remove the
  // half-created ticket so the reporter can simply retry.
  if (Array.isArray(images) && images.length > 0) {
    try {
      const { storeTicketAttachments } = await import('./ticketAttachments.js');
      await storeTicketAttachments(env, db, { orgId, ticketId: id, messageId: null, images });
    } catch (error) {
      await run(db, 'DELETE FROM ticket_messages WHERE ticket_id = ? AND org_id = ?', id, orgId).catch(() => {});
      await run(db, 'DELETE FROM tickets WHERE id = ? AND org_id = ?', id, orgId).catch(() => {});
      throw error;
    }
  }

  const ticket = await getTicket(db, id);
  await addSystemMessage(
    db,
    ticket,
    type === 'bug'
      ? 'Laporan bug diterima dan masuk antrean perbaikan.'
      : isAdminReporter
        ? 'Dibuat oleh admin — langsung diproses tanpa persetujuan.'
        : 'Usulan fitur diterima dan menunggu persetujuan manager, mohon tunggu.'
  );

  let dispatch = null;
  if (autoProcess) {
    dispatch = await dispatchFixer(env, ticket, { attempt: 1 });
  }

  await emailPlatformAdmins(env, db, {
    ticket,
    statusLabel: initialStatus === TICKET_STATUSES.ANTRI ? 'Antre' : 'Menunggu Persetujuan',
    message: description,
    subject: `Tiket baru: ${ticket.title || ticket.id}`,
  });

  const fresh = await getTicket(db, id);
  return { ticket: fresh, dispatch };
}

/**
 * Escalates a ticket to the platform manager after the automatic fixer has
 * exhausted its attempts: status `eskalasi`, system message, reporter
 * in-app + email notice, and an email to every active platform admin.
 */
export async function escalateTicket(env, db, ticket, { reason = null, summary = null, maxAttempts = MAX_FIX_ATTEMPTS } = {}) {
  const now = nowIso();
  if (summary !== null && summary !== undefined) {
    await run(
      db,
      'UPDATE tickets SET status = ?, last_error = ?, last_fix_summary = ?, updated_at = ? WHERE id = ?',
      TICKET_STATUSES.ESKALASI,
      reason,
      summary,
      now,
      ticket.id
    );
  } else {
    await run(
      db,
      'UPDATE tickets SET status = ?, last_error = ?, updated_at = ? WHERE id = ?',
      TICKET_STATUSES.ESKALASI,
      reason,
      now,
      ticket.id
    );
  }
  const systemMessage = escalationSystemMessage(maxAttempts);
  await addSystemMessage(db, ticket, systemMessage);

  const updated = {
    ...ticket,
    status: TICKET_STATUSES.ESKALASI,
    last_error: reason ?? ticket.last_error ?? null,
    last_fix_summary: summary !== null && summary !== undefined ? summary : ticket.last_fix_summary ?? null,
  };

  await notifyReporterInApp(db, updated, {
    type: 'ticket_escalated',
    title: 'Laporan diteruskan ke manager',
    body: ESCALATION_REPORTER_MESSAGE,
    data: { status: TICKET_STATUSES.ESKALASI },
  });
  await emailReporter(env, updated, {
    statusLabel: ticketStatusLabel(TICKET_STATUSES.ESKALASI),
    message: ESCALATION_REPORTER_MESSAGE,
  });
  await emailPlatformAdmins(env, db, {
    ticket: updated,
    statusLabel: ticketStatusLabel(TICKET_STATUSES.ESKALASI),
    message: reason || systemMessage,
    subject: `Tiket eskalasi: ${updated.title || updated.id}`,
  });

  return updated;
}
