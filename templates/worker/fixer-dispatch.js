// GitHub Actions "ai-fixer" dispatcher.
//
// dispatchFixer() triggers a repository_dispatch event on the configured repo
// (env.GITHUB_REPO / env.GITHUB_TOKEN). It never throws: failures are recorded
// on the ticket (last_error) so the admin UI can show why nothing happened.
//
// Keep this in its own module (fixer-dispatch.js) so tickets.js and
// fixer-routes.js can both import it without a circular dependency.

import { all, first, nowIso, run } from './db.js';

const GITHUB_API = 'https://api.github.com';

// Manual dispatch is rejected for these statuses unless `force: true` is passed
// (the ticket is already being worked on, waiting for verification, or done).
export const MANUAL_DISPATCH_BLOCKED_STATUSES = Object.freeze([
  'diproses',
  'menunggu_verifikasi',
  'selesai',
]);

export function canManualDispatch(ticket, { force = false } = {}) {
  if (force) return { ok: true };
  const status = String(ticket?.status ?? '').trim().toLowerCase();
  if (MANUAL_DISPATCH_BLOCKED_STATUSES.includes(status)) {
    return {
      ok: false,
      status: 409,
      error: `Tiket berstatus "${status}" tidak bisa di-dispatch ulang tanpa force.`,
    };
  }
  return { ok: true };
}

/**
 * Manual admin dispatch: guards the status, marks the ticket `diproses`
 * synchronously (so concurrent dispatches see it), then triggers the fixer.
 * If the dispatch fails the ticket is reverted to `antri` and the error is
 * returned; never throws.
 *
 * @returns {Promise<{ok:boolean, status?:number, error?:string, ticket?:object, dispatch?:object, attempt?:number}>}
 */
export async function requestManualDispatch(env, ticket, { force = false } = {}) {
  const db = env?.DB;
  if (!ticket?.id) return { ok: false, status: 400, error: 'Tiket tidak valid.' };

  const guard = canManualDispatch(ticket, { force });
  if (!guard.ok) return guard;

  const attempt = Number(ticket.fix_attempts ?? 0) + 1;
  const now = nowIso();
  if (db) {
    await run(
      db,
      `UPDATE tickets
          SET status = ?, fix_attempts = ?, updated_at = ?
        WHERE id = ?`,
      'diproses',
      attempt,
      now,
      ticket.id
    );
  }

  const dispatch = await dispatchFixer(env, ticket, { attempt, force });
  if (!dispatch?.ok) {
    if (db) {
      await run(
        db,
        `UPDATE tickets
            SET status = ?, fix_attempts = ?, updated_at = ?
          WHERE id = ?`,
        'antri',
        Number(ticket.fix_attempts ?? 0),
        nowIso(),
        ticket.id
      );
    }
    return { ok: false, status: 502, error: dispatch?.error || 'Dispatch gagal.', dispatch, attempt };
  }
  return { ok: true, dispatch, attempt };
}

/**
 * Internal label for the runner (prompt heading + commit message). Tickets
 * have no user-facing title, so derive a short one from the first line of the
 * description; never persisted.
 */
function runnerTitle(ticket) {
  const existing = typeof ticket?.title === 'string' ? ticket.title.trim() : '';
  if (existing) return existing;
  const firstLine = String(ticket?.description ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) || '';
  if (!firstLine) return ticket?.id || 'Tiket';
  return firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine;
}

/**
 * @returns {Promise<{ok:boolean, skipped?:boolean, error?:string}>}
 */
export async function dispatchFixer(env, ticket, { attempt = 1, force = false } = {}) {
  const db = env?.DB;
  if (!ticket?.id) return { ok: false, skipped: true, error: 'Tiket tidak valid.' };

  // Do not re-dispatch a ticket that is already deployed or closed (unless
  // explicitly forced) — avoids duplicate runs racing on the same ticket.
  if (!force && (ticket.status === 'menunggu_verifikasi' || ticket.status === 'selesai')) {
    return {
      ok: false,
      skipped: true,
      already_done: true,
      error: `Tiket sudah berstatus "${ticket.status}" — tidak perlu di-dispatch ulang.`,
    };
  }

  const token = env?.GITHUB_TOKEN;
  const repo = env?.GITHUB_REPO;
  const attemptNo = Number.isFinite(Number(attempt)) && Number(attempt) > 0
    ? Number(attempt)
    : Number(ticket.fix_attempts ?? 0) + 1;

  if (!token || !repo) {
    if (db) {
      try {
        await run(
          db,
          'UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?',
          'GitHub dispatch belum dikonfigurasi',
          nowIso(),
          ticket.id
        );
      } catch {
        /* best effort */
      }
    }
    return { ok: false, skipped: true, error: 'GitHub dispatch belum dikonfigurasi' };
  }

  // Latest reporter message becomes the feedback for the fixer prompt.
  let feedback = null;
  if (db) {
    try {
      const row = await first(
        db,
        `SELECT id, body FROM ticket_messages
          WHERE ticket_id = ? AND author_type = 'reporter'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1`,
        ticket.id
      );
      feedback = row?.body ?? null;
    } catch {
      feedback = null;
    }
  }

  const payload = {
    ticket_id: ticket.id,
    type: ticket.type,
    title: runnerTitle(ticket),
    description: ticket.description ?? '',
    attempt: attemptNo,
    feedback,
    page_url: ticket.page_url ?? null,
    org_id: ticket.org_id,
  };

  try {
    const response = await fetch(`${GITHUB_API}/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'ai-fixer-dispatcher',
      },
      body: JSON.stringify({ event_type: 'ai-fixer', client_payload: payload }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const message = `GitHub dispatch gagal (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`;
      if (db) {
        try {
          await run(
            db,
            'UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?',
            message,
            nowIso(),
            ticket.id
          );
        } catch {
          /* best effort */
        }
      }
      return { ok: false, error: message };
    }
    return { ok: true };
  } catch (error) {
    const message = `GitHub dispatch gagal: ${String(error?.message || error)}`;
    if (db) {
      try {
        await run(
          db,
          'UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?',
          message,
          nowIso(),
          ticket.id
        );
      } catch {
        /* best effort */
      }
    }
    return { ok: false, error: message };
  }
}
