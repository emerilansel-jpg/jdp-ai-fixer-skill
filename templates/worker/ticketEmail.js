// Ticket email log + inbound email reply ingest.
//
// Outbound: sendTicketUpdateEmail() (your resend.js) sets Reply-To to the
// per-ticket alias `tiket+<ticketId>@your-app.example.com` and logs the sent
// message into `ticket_emails` (direction 'out') through logTicketEmail().
//
// Inbound: Cloudflare Email Routing delivers replies addressed to that alias to
// the Worker's email() handler. handleTicketEmail() parses the MIME with
// postal-mime, verifies the sender is the ticket reporter or an active platform
// admin, strips quoted history, dedupes by Message-ID, stores image attachments
// (if your ticketAttachments module is available), appends a ticket_messages
// row and records the inbound email in `ticket_emails` (direction 'in').
//
// Nothing here throws to the caller of email(): Cloudflare retries a throwing
// email() handler, which would duplicate work. All helpers are best-effort.
//
// Wire-up in your Worker entry (src/index.js):
//   export async function email(message, env, ctx) {
//     const target = resolveTicketRecipient(message);
//     if (target.matched) return handleTicketEmail(env, message, target.ticketId);
//   }

import PostalMime from 'postal-mime';

import { all, first, nowIso, run } from './db.js';
import { randomHex } from './hash.js';
import { findActivePlatformAdmin } from './platformAuth.js';

const RAW_TEXT_LIMIT = 20000;
const TICKET_MESSAGE_LIMIT = 4000;
const TICKET_ID_RE = /^tkt_[a-z0-9]+$/;
// Replace with your own domain (the part after @ in your inbound Email Routing rule).
const TICKET_ALIAS_DOMAIN = 'your-app.example.com';
const EMAIL_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// ---------------------------------------------------------------------------
// Ticket alias helpers
// ---------------------------------------------------------------------------

/** Normalizes a ticket id (lowercase) or returns null when invalid. */
export function normalizeTicketId(value) {
  const id = String(value ?? '').trim().toLowerCase();
  return TICKET_ID_RE.test(id) ? id : null;
}

/** Reply-To address for a ticket (null when the ticket id is missing/invalid). */
export function replyToForTicket(ticketId) {
  const id = normalizeTicketId(ticketId);
  if (!id) return null;
  return `tiket+${id}@${TICKET_ALIAS_DOMAIN}`;
}

function extractAddressPart(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const angle = text.match(/<([^<>\s]+@[^<>\s]+)>/);
  const bare = angle ? angle[1] : (text.match(/[^\s<>,"]+@[^\s<>,"]+/) || [null])[0];
  if (!bare) return null;
  const at = bare.lastIndexOf('@');
  if (at <= 0) return null;
  return { address: bare, local: bare.slice(0, at), domain: bare.slice(at + 1) };
}

/**
 * Resolves whether an inbound message was addressed to the ticket alias
 * (`tiket+<ticketId>@your-app.example.com` or bare `tiket@your-app.example.com`).
 * Checks the envelope recipient and common To/Delivered-To headers.
 * @returns {{matched:boolean, ticketId:string|null}}
 */
export function resolveTicketRecipient(message) {
  const candidates = [];
  if (typeof message?.to === 'string') candidates.push(message.to);
  else if (Array.isArray(message?.to)) candidates.push(...message.to.map(String));
  try {
    if (message?.headers && typeof message.headers.get === 'function') {
      for (const key of ['to', 'delivered-to', 'x-original-to', 'envelope-to']) {
        const value = message.headers.get(key);
        if (value) candidates.push(String(value));
      }
    }
  } catch {
    /* headers unavailable: fall back to envelope only */
  }
  for (const candidate of candidates) {
    for (const part of String(candidate).split(',')) {
      const parsed = extractAddressPart(part);
      if (!parsed) continue;
      const local = parsed.local.toLowerCase();
      if (local === 'tiket' || local.startsWith('tiket+')) {
        const match = local.match(/^tiket\+([^+]+)$/);
        const ticketId = match ? normalizeTicketId(match[1]) : null;
        return { matched: true, ticketId };
      }
    }
  }
  return { matched: false, ticketId: null };
}

// ---------------------------------------------------------------------------
// Email log (ticket_emails)
// ---------------------------------------------------------------------------

/**
 * Best-effort insert into ticket_emails. Never throws; returns the new row id
 * or null on failure (including a duplicate message_id on the unique index).
 */
export async function logTicketEmail(env, {
  orgId = null,
  ticketId = null,
  direction,
  toEmail = null,
  fromEmail = null,
  subject = null,
  body = null,
  resendId = null,
  messageId = null,
  status = null,
} = {}) {
  try {
    const db = env?.DB;
    if (!db) return null;
    if (direction !== 'out' && direction !== 'in') return null;
    const id = `temail_${randomHex(8)}`;
    await run(
      db,
      `INSERT INTO ticket_emails
         (id, org_id, ticket_id, direction, to_email, from_email, subject, body,
          resend_id, message_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      orgId ?? null,
      ticketId ?? null,
      direction,
      toEmail ?? null,
      fromEmail ?? null,
      subject ?? null,
      body == null ? null : String(body).slice(0, RAW_TEXT_LIMIT),
      resendId ?? null,
      messageId ?? null,
      status ?? null,
      nowIso()
    );
    return id;
  } catch (error) {
    console.error('[ticketEmail] Gagal mencatat email tiket:', error);
    return null;
  }
}

/** All logged emails for a ticket, oldest first. */
export async function listTicketEmails(db, ticketId) {
  const rows = await all(
    db,
    `SELECT id, org_id, ticket_id, direction, to_email, from_email, subject, body,
            resend_id, message_id, status, created_at
       FROM ticket_emails
      WHERE ticket_id = ?
      ORDER BY created_at ASC, rowid ASC`,
    String(ticketId ?? '')
  );
  return rows.map((row) => ({
    id: row.id,
    org_id: row.org_id ?? null,
    ticket_id: row.ticket_id ?? null,
    direction: row.direction,
    to_email: row.to_email ?? null,
    from_email: row.from_email ?? null,
    subject: row.subject ?? null,
    body: row.body ?? null,
    resend_id: row.resend_id ?? null,
    message_id: row.message_id ?? null,
    status: row.status ?? null,
    created_at: row.created_at ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Reply parsing helpers
// ---------------------------------------------------------------------------

function cleanText(value, limit = RAW_TEXT_LIMIT) {
  const text = String(value ?? '');
  return text.length > limit ? text.slice(0, limit) : text;
}

function stripHtml(html) {
  return String(html ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function addressText(addr) {
  if (!addr) return '';
  if (Array.isArray(addr)) {
    return addr
      .map((a) => (a?.address ? a.address : a?.name ?? ''))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof addr === 'string') return addr;
  if (addr.address) return addr.address;
  if (Array.isArray(addr.group)) return addressText(addr.group);
  return addr.name ?? '';
}

function headerValue(headers, key) {
  const lower = String(key).toLowerCase();
  const found = (headers ?? []).find((h) => String(h?.key ?? '').toLowerCase() === lower);
  return found?.value ?? null;
}

function messageIdOf(message, parsed) {
  const fromMessage = message?.headers instanceof Headers ? message.headers.get('message-id') : null;
  const raw = parsed?.messageId || headerValue(parsed?.headers, 'message-id') || fromMessage || '';
  const cleaned = String(raw).trim();
  if (cleaned !== '') return cleaned;
  return `generated:${parsed?.date ?? ''}:${parsed?.subject ?? ''}:${parsed?.from?.address ?? ''}`;
}

async function readRawBytes(message) {
  const raw = message?.raw;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (typeof raw === 'string') return new TextEncoder().encode(raw);
  if (raw && typeof raw.getReader === 'function') {
    const reader = raw.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  return new Uint8Array(0);
}

/**
 * Strips quoted reply history from an email body: Gmail/Apple/Indonesian
 * "On ... wrote:" / "Pada ... menulis:" lines, Outlook "Original Message" and
 * underscore separators, "From:/Sent:" header blocks and `>` quoted lines.
 */
export function stripQuotedReply(input) {
  const text = String(input ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return '';
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) break;
    if (/^On\s.+wrote:\s*$/i.test(trimmed)) break;
    if (/^Pada\s.+(menulis|wrote):\s*$/i.test(trimmed)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(trimmed)) break;
    if (/^-{2,}\s*Forwarded message\s*-{2,}$/i.test(trimmed)) break;
    if (/^_{5,}$/.test(trimmed)) break;
    if (
      /^From:\s.+$/i.test(trimmed) &&
      i + 1 < lines.length &&
      /^(Sent|Date|To|Subject):/i.test(lines[i + 1].trim())
    ) {
      break;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

// ---------------------------------------------------------------------------
// Inbound reply handler
// ---------------------------------------------------------------------------

/**
 * Processes one inbound email addressed to tiket+<ticketId>@your-app.example.com.
 * Never throws. Returns a small result object for tests/diagnostics.
 */
export async function handleTicketEmail(env, message, ticketId) {
  const db = env?.DB;
  const receivedAt = nowIso();
  if (!db) return { status: 'ignored', reason: 'no_db' };
  const normalizedId = normalizeTicketId(ticketId) || resolveTicketRecipient(message).ticketId;
  if (!normalizedId) return { status: 'ignored', reason: 'invalid_ticket_id' };

  let fromAddr = typeof message?.from === 'string' ? message.from : '';
  let toAddr = typeof message?.to === 'string' ? message.to : '';
  let subject = '';
  let messageId = null;

  try {
    const ticket = await first(db, 'SELECT * FROM tickets WHERE id = ? LIMIT 1', normalizedId);
    if (!ticket) return { status: 'ignored', reason: 'ticket_not_found' };

    const bytes = await readRawBytes(message);
    const parsed = await PostalMime.parse(bytes);
    const fromEmail = (parsed?.from?.address || addressText(parsed?.from) || fromAddr || '').trim();
    fromAddr = fromEmail;
    toAddr = addressText(parsed?.to) || toAddr;
    subject = parsed?.subject ?? '';
    messageId = messageIdOf(message, parsed);

    const fromLower = fromEmail.toLowerCase();
    const reporterEmail = String(ticket.reporter_email || '').trim().toLowerCase();
    const isReporter = Boolean(reporterEmail) && fromLower === reporterEmail;
    let admin = null;
    if (!isReporter && fromLower) {
      try {
        admin = await findActivePlatformAdmin(env, fromLower);
      } catch {
        admin = null;
      }
    }

    // Dedupe by Message-ID: Email Routing retries the same message.
    const existing = await first(
      db,
      'SELECT id FROM ticket_emails WHERE message_id = ? LIMIT 1',
      messageId
    );
    if (existing) return { status: 'duplicate', id: existing.id };

    const rawText = cleanText(
      parsed?.text ? String(parsed.text) : stripHtml(parsed?.html),
      RAW_TEXT_LIMIT
    );

    if (!isReporter && !admin) {
      const logId = await logTicketEmail(env, {
        orgId: ticket.org_id,
        ticketId: ticket.id,
        direction: 'in',
        fromEmail,
        toEmail: toAddr,
        subject,
        body: rawText,
        messageId,
        status: 'ignored',
      });
      return { status: 'ignored', reason: 'sender_not_allowed', id: logId };
    }

    const stripped = stripQuotedReply(rawText);
    const body = (stripped || rawText.trim()).slice(0, TICKET_MESSAGE_LIMIT);

    // Image attachments are optional: only store them when the project provides
    // ticketAttachments helpers. Mime allowlist + magic bytes + max 5MB, max 5.
    const images = [];
    const attachments = Array.isArray(parsed?.attachments) ? parsed.attachments : [];
    for (const att of attachments) {
      if (images.length >= 5) break;
      const mime = String(att?.mimeType ?? '').trim().toLowerCase();
      if (!EMAIL_IMAGE_MIMES.includes(mime)) continue;
      const content = att?.content;
      let attBytes = null;
      if (content instanceof Uint8Array) attBytes = content;
      else if (content instanceof ArrayBuffer) attBytes = new Uint8Array(content);
      if (!attBytes || attBytes.byteLength === 0) continue;
      if (attBytes.byteLength > 5 * 1024 * 1024) continue;
      images.push({ mime, size: attBytes.byteLength, bytes: attBytes, fileName: att?.filename || '' });
    }

    if (!body && images.length === 0) {
      const logId = await logTicketEmail(env, {
        orgId: ticket.org_id,
        ticketId: ticket.id,
        direction: 'in',
        fromEmail,
        toEmail: toAddr,
        subject,
        body: rawText,
        messageId,
        status: 'ignored',
      });
      return { status: 'ignored', reason: 'empty', id: logId };
    }

    const messageRowId = `tmsg_${randomHex(8)}`;
    const authorType = isReporter ? 'reporter' : 'admin';
    const authorId = isReporter ? ticket.reporter_user_id ?? null : admin?.id ?? null;
    const displayName = String(parsed?.from?.name ?? '').trim();
    const authorNama =
      displayName ||
      (isReporter ? ticket.reporter_nama : admin?.nama) ||
      fromEmail ||
      'Pengguna';
    await run(
      db,
      `INSERT INTO ticket_messages
         (id, ticket_id, org_id, author_type, author_id, author_nama, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      messageRowId,
      ticket.id,
      ticket.org_id,
      authorType,
      authorId,
      authorNama,
      body,
      receivedAt
    );

    if (images.length > 0) {
      try {
        const { storeTicketAttachments } = await import('./ticketAttachments.js');
        await storeTicketAttachments(env, db, {
          orgId: ticket.org_id,
          ticketId: ticket.id,
          messageId: messageRowId,
          images,
        });
      } catch (error) {
        console.error('[ticketEmail] Gagal menyimpan lampiran email:', error);
      }
    }

    await run(db, 'UPDATE tickets SET updated_at = ? WHERE id = ?', receivedAt, ticket.id);

    const logId = await logTicketEmail(env, {
      orgId: ticket.org_id,
      ticketId: ticket.id,
      direction: 'in',
      fromEmail,
      toEmail: toAddr,
      subject,
      body: body || rawText,
      messageId,
      status: 'accepted',
    });
    return { status: 'accepted', id: logId, messageId: messageRowId, attachments: images.length };
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'ticket_email_failed',
        ts: nowIso(),
        ticketId: normalizedId,
        from: fromAddr,
        subject,
        message: String(error?.message || error).slice(0, 500),
      })
    );
    return { status: 'error' };
  }
}
