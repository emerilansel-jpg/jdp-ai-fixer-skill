// In-app assistant chat backend — reference implementation.
//
// Mount at /api/chat (cookie-authenticated, org-scoped).
//   GET  /api/chat/session        -> { ok, enabled, session, messages }
//   POST /api/chat/message        -> { ok, reply, pending_action?, action_result?, messages }
//   POST /api/chat/confirm        -> { ok, cancelled } | { ok, ok_result, summary, result, error, messages }
//   POST /api/chat/session/reset  -> { ok }
//
// Safety model (the "AI agent cannot break code" guarantee):
//   1. The LLM is only asked for a JSON reply: {"reply": "...", "action": {"tool": "...", "args": {...}} | null}.
//   2. Every tool name is validated against a fixed whitelist and every arg is
//      validated per tool. org_id / user_id always come from the session.
//   3. Read-only tools execute immediately after a permission check.
//   4. Mutating tools are NEVER executed inline: they create a pending action
//      row and require an explicit POST /api/chat/confirm by the same user.
//      Permission is re-checked at confirm time (the role may have changed).
//   5. Every executed mutation writes a chat_audit row. Mutating tools have a
//      10 minute TTL, max 5 pending per user, and one pending action per turn.
//   6. Crew callers are restricted server-side to the ticket tools only.
//
// The example tools here are deliberately generic (create_ticket, list_my_tickets,
// get_my_ticket + a demo mutation `update_profile_note`). Replace the demo
// read/mutation tools with your own — the whitelist, confirmation and audit
// mechanics stay identical.
//
// Expected helpers in your Worker (adjust imports to your layout):
//   ./db.js          -> all, first, newId, nowIso, run
//   ./llm.js         -> callLlm, extractContent, getLlmConfig
//   ./tickets.js     -> createTicket, publicTicket, TICKET_TYPES
//   ./validate.js    -> readJson, ValidationError
//   ./audit.js       -> logAudit (optional)

import { Hono } from 'hono';

import { all, first, newId, nowIso, run } from './db.js';
import { callLlm, getLlmConfig } from './llm.js';
import { createTicket, publicTicket, TICKET_TYPES } from './tickets.js';
import { readJson, ValidationError } from './validate.js';

export const chatRouter = new Hono();

const MAX_TEXT_LENGTH = 4000;
const MAX_HISTORY_MESSAGES = 30;
const DAILY_MESSAGE_LIMIT = 60;
const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_ACTIONS = 5;

// --- Tool whitelist ---------------------------------------------------------

const TICKET_TOOLS = new Set(['create_ticket', 'list_my_tickets', 'get_my_ticket']);
// Add your own read-only / mutating tools here.
const READ_ONLY_TOOLS = new Set(['list_my_tickets', 'get_my_ticket']);
const MUTATING_TOOLS = new Set(['update_profile_note']);
const ALL_TOOLS = new Set([...READ_ONLY_TOOLS, ...MUTATING_TOOLS, ...TICKET_TOOLS]);
const CREW_ALLOWED_TOOLS = new Set(TICKET_TOOLS);

function isCrewCaller(caller) {
  return String(caller?.role || '').toLowerCase() === 'crew';
}

function allowedToolsFor(caller) {
  return isCrewCaller(caller) ? CREW_ALLOWED_TOOLS : ALL_TOOLS;
}

const TOOL_DOCS = `TOOLS (whitelist; one action per turn):
1. list_my_tickets — args: {} — daftar tiket laporan milik pengguna.
2. get_my_ticket — args: {ticket_id: string} — detail satu tiket milik pengguna.
3. create_ticket — args: {type: "bug"|"feature", description: string, page_url?: string} — buat laporan bug / usulan fitur.
4. update_profile_note — args: {note: string} — MUTASI, perlu konfirmasi. Menyimpan catatan profil pengguna.

ATURAN TOOLS:
- Satu action per giliran. Jika action bukan null, reply harus menjelaskan apa yang akan dilakukan.
- Tool MUTASI tidak langsung dijalankan: sistem menampilkan kartu konfirmasi ke pengguna.
- Jika pengguna meminta aksi di luar daftar tool, jelaskan bahwa Anda tidak bisa melakukannya.
- Balas HANYA JSON valid: {"reply":"<balasan>","action":{"tool":"<nama>","args":{...}} | null}`;

const CREW_TOOL_DOCS = `TOOLS (whitelist; one action per turn):
1. list_my_tickets — args: {} — daftar tiket laporan milik pengguna.
2. get_my_ticket — args: {ticket_id: string} — detail satu tiket milik pengguna.
3. create_ticket — args: {type: "bug"|"feature", description: string, page_url?: string} — buat laporan bug / usulan fitur.

ATURAN TOOLS:
- Kamu hanya punya tiga tool tiket di atas. Kamu TIDAK punya tool untuk melihat atau mengubah data organisasi.
- Balas HANYA JSON valid: {"reply":"<balasan>","action":{"tool":"<nama>","args":{...}} | null}`;

/* ------------------------------------------------------------------ helpers */

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function parseAssistantJson(text) {
  let raw = String(text ?? '').trim();
  const fence = raw.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  if (fence) raw = fence[1].trim();
  if (!raw.startsWith('{')) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) raw = raw.slice(start, end + 1);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeAction(value) {
  if (value === null || value === undefined) return null;
  const obj = asObject(value);
  if (typeof obj.tool !== 'string' || !obj.tool.trim()) return null;
  return { tool: obj.tool.trim(), args: asObject(obj.args) };
}

async function writeAudit(db, orgId, userId, tool, args, ok, result) {
  try {
    await run(
      db,
      `INSERT INTO chat_audit (id, org_id, user_id, tool, args, ok, result, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      orgId,
      userId,
      tool,
      JSON.stringify(args ?? {}),
      ok ? 1 : 0,
      String(result ?? '').slice(0, 2000),
      nowIso()
    );
  } catch (error) {
    console.error('[chat] Gagal menulis chat_audit:', error);
  }
}

/** Daily quota: 60 user messages per user per rolling 24h. */
async function overDailyQuota(db, orgId, userId) {
  const cutoff = new Date(Date.now() - DAILY_WINDOW_MS).toISOString();
  const row = await first(
    db,
    `SELECT COUNT(*) AS total
       FROM chat_messages m
       JOIN chat_sessions s ON s.id = m.session_id AND s.org_id = m.org_id
      WHERE m.org_id = ? AND m.role = 'user' AND s.user_id = ? AND m.created_at >= ?`,
    orgId,
    userId,
    cutoff
  );
  return Number(row?.total ?? 0) >= DAILY_MESSAGE_LIMIT;
}

async function isEnabled(env) {
  try {
    const config = await getLlmConfig(env);
    if (config.provider === 'workers_ai') return Boolean(env?.AI && typeof env.AI.run === 'function');
    if (config.provider === 'openai_compatible') return Boolean(config.base_url && config.model);
    return false;
  } catch {
    return false;
  }
}

async function findLatestOpenSession(db, orgId, userId) {
  return await first(
    db,
    `SELECT id, title, created_at, updated_at
       FROM chat_sessions
      WHERE org_id = ? AND user_id = ? AND closed_at IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1`,
    orgId,
    userId
  );
}

async function insertMessage(db, orgId, sessionId, role, content, meta = null) {
  const id = newId();
  const now = nowIso();
  await run(
    db,
    `INSERT INTO chat_messages (id, session_id, org_id, role, content, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    sessionId,
    orgId,
    role,
    content,
    meta ? JSON.stringify(meta) : null,
    now
  );
  await run(db, 'UPDATE chat_sessions SET updated_at = ? WHERE id = ?', now, sessionId);
  return { id, role, content, created_at: now };
}

async function listMessages(db, orgId, sessionId) {
  const rows = await all(
    db,
    `SELECT id, role, content, meta, created_at
       FROM chat_messages
      WHERE session_id = ? AND org_id = ?
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?`,
    sessionId,
    orgId,
    MAX_HISTORY_MESSAGES
  );
  return rows.map((row) => {
    let meta = null;
    try {
      meta = row.meta ? JSON.parse(row.meta) : null;
    } catch {
      meta = null;
    }
    return {
      id: row.id,
      role: row.role,
      content: row.content,
      created_at: row.created_at,
      ...(meta && meta.action_summary ? { action_summary: meta.action_summary } : {}),
    };
  });
}

async function resolveSession(db, orgId, userId, sessionId, title) {
  if (sessionId) {
    const existing = await first(
      db,
      'SELECT id, title, created_at, updated_at FROM chat_sessions WHERE id = ? AND org_id = ? AND user_id = ? LIMIT 1',
      sessionId,
      orgId,
      userId
    );
    if (existing) return existing;
  }
  const open = await findLatestOpenSession(db, orgId, userId);
  if (open) return open;
  const id = newId();
  const now = nowIso();
  await run(
    db,
    `INSERT INTO chat_sessions (id, org_id, user_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    orgId,
    userId,
    String(title ?? '').slice(0, 80) || null,
    now,
    now
  );
  return { id, title: title ?? null, created_at: now, updated_at: now };
}

/* --------------------------------------------------- auth (replace me) */

// Replace with your real session lookup. `loadCaller` must return
// { env, db, orgId, user: { id, nama, email, role } } or throw 401.
async function loadCaller(c) {
  const env = c.env ?? {};
  const user = c.get('user');
  const orgId = c.get('orgId');
  if (!user || !orgId) {
    const error = new Error('Sesi tidak valid.');
    error.status = 401;
    throw error;
  }
  return { env, db: env.DB, orgId, user, role: String(user.role || '').toLowerCase() };
}

/* ----------------------------------------------------------- tool exec */

async function toolPermissionError(caller, tool, args) {
  if (isCrewCaller(caller) && !CREW_ALLOWED_TOOLS.has(tool)) {
    return 'Anda tidak memiliki akses untuk aksi ini.';
  }
  if (!ALL_TOOLS.has(tool)) return 'Tool tidak dikenal.';
  if (tool === 'create_ticket') {
    const type = String(asObject(args).type ?? 'bug').trim().toLowerCase();
    if (!TICKET_TYPES.includes(type)) return "Tipe tiket harus 'bug' atau 'feature'.";
    const description = String(asObject(args).description ?? '').trim();
    if (description.length < 5) return 'Deskripsi minimal 5 karakter.';
    if (description.length > 4000) return 'Deskripsi maksimal 4000 karakter.';
  }
  if (tool === 'get_my_ticket') {
    if (!String(asObject(args).ticket_id ?? '').trim()) return 'ticket_id wajib diisi.';
  }
  if (tool === 'update_profile_note') {
    const note = String(asObject(args).note ?? '').trim();
    if (note.length < 1 || note.length > 200) return 'Catatan harus 1–200 karakter.';
  }
  return null;
}

/** Read-only tools execute immediately (org-scoped). */
async function runReadOnlyTool(caller, tool, args) {
  const { db, orgId, user } = caller;
  if (tool === 'list_my_tickets') {
    const rows = await all(
      db,
      `SELECT * FROM tickets
        WHERE org_id = ? AND reporter_user_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 20`,
      orgId,
      user.id
    );
    return { ok: true, result: { tickets: rows.map((r) => publicTicket(r)) }, summary: `${rows.length} tiket ditemukan.` };
  }
  if (tool === 'get_my_ticket') {
    const ticketId = String(asObject(args).ticket_id ?? '').trim();
    const row = await first(
      db,
      'SELECT * FROM tickets WHERE id = ? AND org_id = ? AND reporter_user_id = ? LIMIT 1',
      ticketId,
      orgId,
      user.id
    );
    if (!row) return { ok: false, error: 'Tiket tidak ditemukan.', summary: 'Tiket tidak ditemukan.' };
    const messages = await all(
      db,
      'SELECT id, author_type, author_nama, body, created_at FROM ticket_messages WHERE ticket_id = ? AND org_id = ? ORDER BY created_at ASC LIMIT 50',
      ticketId,
      orgId
    );
    return { ok: true, result: { ticket: publicTicket(row), messages }, summary: `Tiket ${row.id} (${row.status}).` };
  }
  return { ok: false, error: 'Tool tidak dikenal.' };
}

/** Mutating tools: validate + build a human summary. Never executed here. */
function prepareMutation(caller, tool, args) {
  if (tool === 'update_profile_note') {
    const note = String(asObject(args).note ?? '').trim();
    return { args: { note }, summary: `Simpan catatan profil: "${note.slice(0, 80)}"` };
  }
  return null;
}

/** Executes a confirmed mutation (re-checks permission first). */
async function executeMutation(caller, tool, args) {
  const { db, orgId, user } = caller;
  if (tool === 'update_profile_note') {
    const note = String(asObject(args).note ?? '').trim();
    await run(db, 'UPDATE users SET profile_note = ? WHERE id = ? AND org_id = ?', note, user.id, orgId);
    return { ok: true, summary: 'Catatan profil disimpan.', result: { note } };
  }
  return { ok: false, error: 'Tool tidak dikenal.' };
}

/** Ticket creation is immediate (user-initiated, benign, no confirmation card). */
async function runTicketTool(caller, tool, args) {
  const { env, db, orgId, user, role } = caller;
  if (tool === 'create_ticket') {
    const a = asObject(args);
    const type = String(a.type ?? 'bug').trim().toLowerCase() === 'feature' ? 'feature' : 'bug';
    const description = String(a.description ?? '').trim();
    const pageUrl = typeof a.page_url === 'string' ? a.page_url.trim().slice(0, 500) || null : null;
    const { ticket, dispatch } = await createTicket(env, db, {
      orgId,
      user,
      role,
      type,
      title: '',
      description,
      pageUrl,
      reporterEmail: user.email ?? null,
      images: [],
    });
    return {
      ok: true,
      summary: type === 'bug' ? 'Laporan bug dibuat.' : 'Usulan fitur dibuat.',
      result: { ticket: publicTicket(ticket), dispatched: Boolean(dispatch && dispatch.ok) },
    };
  }
  return null;
}

/* ----------------------------------------------------------- system prompt */

function buildSystemPrompt(caller, { orgName = null } = {}) {
  const roleLabels = { owner: 'Owner', assistant_director: 'Assistant Director', leader: 'Leader', crew: 'Crew' };
  const toolDocs = isCrewCaller(caller) ? CREW_TOOL_DOCS : TOOL_DOCS;
  return [
    `Kamu adalah Asisten AI untuk aplikasi ini${orgName ? ` (${orgName})` : ''}.`,
    'Kamu membantu pengguna dengan panduan, laporan bug, dan usulan fitur.',
    '',
    'FORMAT BALASAN WAJIB — satu objek JSON valid, tanpa teks lain, tanpa code fence:',
    '{"reply":"<balasan>","action":{"tool":"<nama tool>","args":{...}} | null}',
    '',
    toolDocs,
    '',
    'KONTEKS PENGGUNA:',
    `- Nama: ${caller.user.nama || '-'}`,
    `- Peran: ${roleLabels[caller.role] ?? caller.role}`,
    `- Organisasi: ${orgName || '-'}`,
    '',
    'ATURAN UMUM:',
    '- Balas dalam bahasa Indonesia yang ramah dan singkat.',
    '- Jangan pernah mengarang data; gunakan tool untuk membaca data.',
    '- Untuk melaporkan bug, gunakan tool create_ticket dengan type "bug" dan deskripsi dari pengguna.',
    '- Untuk usulan fitur, gunakan tool create_ticket dengan type "feature".',
  ].join('\n');
}

/* ------------------------------------------------------------------ routes */

// GET /api/chat/session — latest open session + messages
chatRouter.get('/session', async (c) => {
  const env = c.env ?? {};
  const caller = await loadCaller(c);
  const db = caller.db;
  const enabled = await isEnabled(env);

  const session = await findLatestOpenSession(db, caller.orgId, caller.user.id);
  if (!session) return c.json({ ok: true, enabled, session: null, messages: [] });
  const messages = await listMessages(db, caller.orgId, session.id);
  return c.json({
    ok: true,
    enabled,
    session: { id: session.id, title: session.title ?? null, updated_at: session.updated_at ?? session.created_at ?? null },
    messages,
  });
});

// POST /api/chat/message — send a user message
chatRouter.post('/message', async (c) => {
  const env = c.env ?? {};
  const caller = await loadCaller(c);
  const db = caller.db;
  const body = await readJson(c.req.raw);

  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (text.length < 1 || text.length > MAX_TEXT_LENGTH) {
    throw new ValidationError(`Pesan harus 1–${MAX_TEXT_LENGTH} karakter.`);
  }
  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';

  if (await overDailyQuota(db, caller.orgId, caller.user.id)) {
    return c.json({ ok: false, error: 'Batas pesan harian tercapai. Coba lagi besok.' }, 429);
  }

  const session = await resolveSession(db, caller.orgId, caller.user.id, sessionId, text.slice(0, 80));
  await insertMessage(db, caller.orgId, session.id, 'user', text);

  if (!(await isEnabled(env))) {
    return c.json({ ok: false, error: 'Asisten AI sedang tidak tersedia.' }, 503);
  }

  const org = await first(db, 'SELECT id, nama FROM orgs WHERE id = ? LIMIT 1', caller.orgId);
  const history = await listMessages(db, caller.orgId, session.id);
  const messages = [
    { role: 'system', content: buildSystemPrompt(caller, { orgName: org?.nama ?? null }) },
    ...history.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content })),
  ];

  let reply = '';
  let action = null;
  try {
    const raw = await callLlm(env, { messages, max_tokens: 1024, temperature: 0.2, timeoutMs: 60000 });
    const parsed = parseAssistantJson(raw);
    reply = parsed && typeof parsed.reply === 'string' ? parsed.reply.trim() : raw.trim().slice(0, 4000);
    action = parsed ? normalizeAction(parsed.action) : null;
  } catch (error) {
    const message = String(error?.message || error || 'Gagal memanggil LLM.');
    await insertMessage(db, caller.orgId, session.id, 'assistant', message, { action_summary: message });
    return c.json({ ok: false, error: message.slice(0, 300) }, 502);
  }
  if (!reply) reply = 'Baik.';

  // No action: plain chat reply.
  if (!action) {
    await insertMessage(db, caller.orgId, session.id, 'assistant', reply);
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply, pending_action: null, messages: messagesOut });
  }

  // Whitelist + arg validation.
  const tool = action.tool;
  if (!allowedToolsFor(caller).has(tool)) {
    const msg = 'Tool tidak tersedia untuk peran Anda.';
    await writeAudit(db, caller.orgId, caller.user.id, tool, action.args, false, msg);
    await insertMessage(db, caller.orgId, session.id, 'assistant', `${reply}\n\n${msg}`, { action_summary: msg });
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply: `${reply}\n\n${msg}`, pending_action: null, messages: messagesOut });
  }
  const permError = await toolPermissionError(caller, tool, action.args);
  if (permError) {
    await writeAudit(db, caller.orgId, caller.user.id, tool, action.args, false, permError);
    await insertMessage(db, caller.orgId, session.id, 'assistant', `${reply}\n\n${permError}`, { action_summary: permError });
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply: `${reply}\n\n${permError}`, pending_action: null, messages: messagesOut });
  }

  // Ticket tools execute immediately (user-initiated, benign).
  if (TICKET_TOOLS.has(tool)) {
    const outcome = await runTicketTool(caller, tool, action.args);
    if (!outcome) {
      const result = await runReadOnlyTool(caller, tool, action.args);
      await writeAudit(db, caller.orgId, caller.user.id, tool, action.args, result.ok, result.summary || result.error || '');
      const suffix = result.ok ? result.summary : result.error;
      await insertMessage(db, caller.orgId, session.id, 'assistant', `${reply}\n\n${suffix}`, { action_summary: suffix });
      const messagesOut = await listMessages(db, caller.orgId, session.id);
      return c.json({ ok: true, reply: `${reply}\n\n${suffix}`, action_result: result, pending_action: null, messages: messagesOut });
    }
    await writeAudit(db, caller.orgId, caller.user.id, tool, action.args, outcome.ok, outcome.summary || outcome.error || '');
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply, action_result: outcome, pending_action: null, messages: messagesOut });
  }

  // Read-only tools execute immediately.
  if (READ_ONLY_TOOLS.has(tool)) {
    const result = await runReadOnlyTool(caller, tool, action.args);
    await writeAudit(db, caller.orgId, caller.user.id, tool, action.args, result.ok, result.summary || result.error || '');
    const suffix = result.ok ? result.summary : result.error;
    await insertMessage(db, caller.orgId, session.id, 'assistant', `${reply}\n\n${suffix}`, { action_summary: suffix });
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply: `${reply}\n\n${suffix}`, action_result: result, pending_action: null, messages: messagesOut });
  }

  // Mutating tools: NEVER execute inline. Create a pending action + confirmation card.
  const prepared = prepareMutation(caller, tool, action.args);
  if (!prepared) {
    const msg = 'Aksi tidak dapat dijalankan.';
    await insertMessage(db, caller.orgId, session.id, 'assistant', `${reply}\n\n${msg}`, { action_summary: msg });
    const messagesOut = await listMessages(db, caller.orgId, session.id);
    return c.json({ ok: true, reply: `${reply}\n\n${msg}`, pending_action: null, messages: messagesOut });
  }

  const pendingCount = await first(
    db,
    "SELECT COUNT(*) AS total FROM chat_pending_actions WHERE org_id = ? AND user_id = ? AND status = 'pending'",
    caller.orgId,
    caller.user.id
  );
  if (Number(pendingCount?.total ?? 0) >= MAX_PENDING_ACTIONS) {
    return c.json(
      { ok: false, error: 'Terlalu banyak aksi yang menunggu konfirmasi. Selesaikan atau batalkan dulu.' },
      429
    );
  }

  const pendingId = newId();
  const now = nowIso();
  const expiresAt = new Date(Date.now() + PENDING_TTL_MS).toISOString();
  await run(
    db,
    `INSERT INTO chat_pending_actions
       (id, session_id, org_id, user_id, tool, args, summary, status, result, created_at, decided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
    pendingId,
    session.id,
    caller.orgId,
    caller.user.id,
    tool,
    JSON.stringify(prepared.args),
    prepared.summary,
    now
  );
  await insertMessage(db, caller.orgId, session.id, 'assistant', reply, { action_summary: prepared.summary });
  const messagesOut = await listMessages(db, caller.orgId, session.id);
  return c.json({
    ok: true,
    reply,
    pending_action: { id: pendingId, tool, summary: prepared.summary, args: prepared.args, expires_at: expiresAt },
    messages: messagesOut,
  });
});

// POST /api/chat/confirm — confirm or dismiss a pending action
chatRouter.post('/confirm', async (c) => {
  const caller = await loadCaller(c);
  const db = caller.db;
  const body = await readJson(c.req.raw);
  const pendingId = typeof body.pending_action_id === 'string' ? body.pending_action_id.trim() : '';
  if (!pendingId) throw new ValidationError('pending_action_id wajib diisi.');
  const confirm = body.confirm === true || body.confirm === 'true' || body.confirm === 1;

  const pending = await first(
    db,
    'SELECT * FROM chat_pending_actions WHERE id = ? AND org_id = ? AND user_id = ? LIMIT 1',
    pendingId,
    caller.orgId,
    caller.user.id
  );
  if (!pending) {
    const error = new Error('Aksi tidak ditemukan.');
    error.status = 404;
    throw error;
  }
  if (pending.status !== 'pending') {
    const error = new Error('Aksi ini sudah diproses atau kedaluwarsa.');
    error.status = 400;
    throw error;
  }
  const age = Date.now() - new Date(pending.created_at).getTime();
  if (Number.isFinite(age) && age > PENDING_TTL_MS) {
    await run(db, "UPDATE chat_pending_actions SET status = 'expired', decided_at = ? WHERE id = ?", nowIso(), pending.id);
    const error = new Error('Konfirmasi sudah kedaluwarsa. Silakan minta lagi.');
    error.status = 400;
    throw error;
  }

  if (!confirm) {
    await run(db, "UPDATE chat_pending_actions SET status = 'dismissed', decided_at = ? WHERE id = ?", nowIso(), pending.id);
    return c.json({ ok: true, cancelled: true });
  }

  // Re-check permission at confirm time: the role may have changed.
  const tool = pending.tool;
  let args = {};
  try {
    args = JSON.parse(pending.args || '{}');
  } catch {
    args = {};
  }
  const permError = await toolPermissionError(caller, tool, args);
  if (permError) {
    await run(db, "UPDATE chat_pending_actions SET status = 'failed', result = ?, decided_at = ? WHERE id = ?", permError, nowIso(), pending.id);
    await writeAudit(db, caller.orgId, caller.user.id, tool, args, false, permError);
    const error = new Error(permError);
    error.status = 403;
    throw error;
  }

  await run(db, "UPDATE chat_pending_actions SET status = 'executing', decided_at = ? WHERE id = ?", nowIso(), pending.id);
  try {
    const outcome = await executeMutation(caller, tool, args);
    await run(
      db,
      'UPDATE chat_pending_actions SET status = ?, result = ?, decided_at = ? WHERE id = ?',
      outcome.ok ? 'done' : 'failed',
      JSON.stringify(outcome),
      nowIso(),
      pending.id
    );
    await writeAudit(db, caller.orgId, caller.user.id, tool, args, outcome.ok, outcome.summary || outcome.error || '');
    await insertMessage(db, caller.orgId, pending.session_id, 'assistant', outcome.ok ? `Berhasil: ${outcome.summary || ''}`.trim() : outcome.error || 'Aksi gagal dijalankan.', {
      action_summary: outcome.ok ? outcome.summary || 'Aksi selesai.' : outcome.error || 'Aksi gagal.',
    });
    const messages = await listMessages(db, caller.orgId, pending.session_id);
    return c.json({ ok: true, ok_result: outcome.ok, summary: outcome.summary || '', result: outcome.result ?? null, error: outcome.error || null, messages });
  } catch (error) {
    const message = String(error?.message || error || 'Aksi gagal dijalankan.');
    await run(db, "UPDATE chat_pending_actions SET status = 'failed', result = ?, decided_at = ? WHERE id = ?", message, nowIso(), pending.id);
    await writeAudit(db, caller.orgId, caller.user.id, tool, args, false, message);
    return c.json({ ok: false, error: message }, 500);
  }
});

// POST /api/chat/session/reset — close the open session and start fresh
chatRouter.post('/session/reset', async (c) => {
  const caller = await loadCaller(c);
  const db = caller.db;
  const now = nowIso();
  await run(
    db,
    'UPDATE chat_sessions SET closed_at = ?, updated_at = ? WHERE org_id = ? AND user_id = ? AND closed_at IS NULL',
    now,
    now,
    caller.orgId,
    caller.user.id
  );
  return c.json({ ok: true });
});
