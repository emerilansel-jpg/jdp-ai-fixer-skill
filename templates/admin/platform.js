// Reference two-view platform console (Admin view + Developer view).
//
// No dependencies, no CDN. Drop-in ES module; replace h()/api()/toast with
// your console helpers if you already have them.
//
// Views:
//   Admin view      -> Tiket, Organisasi
//                      (read-only AI status strip, ticket detail with email
//                       follow-ups, approve/reject/dispatch)
//   Developer view  -> AI & Fixer, Chat, Logs, Credentials
//                      (chat action cards dispatch fix/feature jobs, logs
//                       sub-tabs, credential reveal)
//   Owner view      -> placeholder
//   Crew view       -> placeholder
//
// Shared layout: desktop left sidebar (>=768px) / mobile bottom tab bar (<768px)
// via .view-layout / .view-nav / .view-nav__item / .view-content.
// Deep links: #admin/tiket, #admin/organisasi, #developer/ai,
//             #developer/chat, #developer/logs, #developer/credentials.

import { renderAiSettings } from './ai-settings.js';

const $ = (sel, root = document) => root.querySelector(sel);

/* --------------------------------------------------------------- helpers */

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'hidden') node.hidden = Boolean(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(
      typeof child === 'string' || typeof child === 'number'
        ? document.createTextNode(String(child))
        : child
    );
  }
  return node;
}

async function request(url, { method = 'GET', body = null } = {}) {
  const init = {
    method,
    credentials: 'include',
    headers: { Accept: 'application/json' },
  };
  if (body !== null && body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new Error('Koneksi bermasalah. Periksa internet Anda.');
  }
  let payload = null;
  const text = await res.text().catch(() => '');
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!res.ok || (payload && payload.ok === false)) {
    throw new Error((payload && payload.error) || 'Permintaan gagal. Silakan coba lagi.');
  }
  return payload ?? { ok: true };
}

const api = (path, opts) => request(`/api/platform${path}`, opts);
const devApi = (path, opts) => request(`/api/platform/developer${path}`, opts);

function setBusy(btn, busy, label) {
  if (!btn) return;
  if (busy) {
    if (!btn.dataset.idleLabel) btn.dataset.idleLabel = btn.textContent;
    btn.textContent = label || 'Memproses…';
    btn.disabled = true;
  } else {
    btn.textContent = btn.dataset.idleLabel || btn.textContent;
    delete btn.dataset.idleLabel;
    btn.disabled = false;
  }
}

function alertBox(variant, title, text = '') {
  return h(
    'div',
    { class: `ai-alert ai-alert--${variant}`, role: variant === 'danger' ? 'alert' : 'status' },
    h('p', { class: 'ai-alert__title', text: title }),
    text ? h('p', { class: 'ai-alert__text', text }) : null
  );
}

function emptyBox(text) {
  return h('div', { class: 'ai-card' }, h('div', { class: 'ai-empty', text }));
}

function pill(label, on, onText = 'tersedia', offText = 'belum diatur') {
  return h('span', {
    class: `ai-pill ${on ? 'ai-pill--on' : 'ai-pill--off'}`,
    text: `${label}: ${on ? onText : offText}`,
  });
}

function fmtTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

function toast(message) {
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(message);
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy path */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ nav model */

const VIEWS = {
  admin: {
    label: 'Admin',
    title: 'Admin',
    sub: 'Operasional: tiket bug/fitur dan organisasi.',
    tabs: [
      { id: 'tiket', label: 'Tiket' },
      { id: 'organisasi', label: 'Organisasi' },
    ],
  },
  developer: {
    label: 'Developer',
    title: 'Developer',
    sub: 'Teknis: pengaturan AI & Fixer, chat, log, dan kredensial.',
    tabs: [
      { id: 'ai', label: 'AI & Fixer' },
      { id: 'chat', label: 'Chat' },
      { id: 'logs', label: 'Logs' },
      { id: 'credentials', label: 'Credentials' },
    ],
  },
  owner: {
    label: 'Owner',
    title: 'Owner',
    sub: 'Ringkasan bisnis (placeholder).',
    tabs: [{ id: 'ringkasan', label: 'Ringkasan' }],
  },
  crew: {
    label: 'Crew',
    title: 'Crew',
    sub: 'Area tim (placeholder).',
    tabs: [{ id: 'tugas', label: 'Tugas' }],
  },
};

const STATUS_LABELS = {
  menunggu_approval: 'Menunggu Persetujuan',
  antri: 'Antre',
  diproses: 'Sedang Diproses',
  menunggu_verifikasi: 'Menunggu Verifikasi',
  revisi: 'Revisi',
  selesai: 'Selesai',
  ditolak: 'Ditolak',
  gagal: 'Gagal',
  eskalasi: 'Diteruskan ke Manager',
};

const FIXER_CONCLUSION_CLASS = {
  success: 'ai-pill--on',
  failure: 'ai-pill--off',
  cancelled: 'ai-pill--off',
  skipped: 'ai-pill--off',
  timed_out: 'ai-pill--off',
};

/* -------------------------------------------------------------- routing */

function parseHash() {
  const raw = String(window.location.hash || '').replace(/^#\/?/, '').trim();
  const parts = raw.split('/').filter(Boolean);
  let view = parts[0];
  if (!VIEWS[view]) view = 'admin';
  const tabs = VIEWS[view].tabs;
  let tab = parts[1];
  if (!tabs.some((t) => t.id === tab)) tab = tabs[0].id;
  return { view, tab };
}

function hashFor(view, tab) {
  return `#${view}/${tab}`;
}

const state = { view: 'admin', tab: 'tiket', cleanups: [] };

function runCleanups() {
  for (const fn of state.cleanups.splice(0)) {
    try {
      fn();
    } catch {
      /* ignore */
    }
  }
}

/* --------------------------------------------------------- view: Admin */

function statusStrip() {
  const strip = h('div', { class: 'pf-status-strip' }, h('span', { class: 'pf-status-strip__label', text: 'Status AI (read-only)' }));
  api('/ai-status')
    .then((data) => {
      const s = data.status || data || {};
      strip.replaceChildren(
        h('span', { class: 'pf-status-strip__label', text: 'Status AI (read-only)' }),
        pill('Fixer', s.ai_fixer_enabled !== false, 'aktif', 'nonaktif'),
        pill('LLM', Boolean(s.llm_provider), s.llm_provider || '-', 'belum diatur'),
        pill('GitHub', Boolean(s.github_repo), s.github_repo || '-', 'belum diatur'),
        h('span', { class: 'ai-pill ai-pill--off', text: `Model: ${s.llm_model || '-'}` }),
        h('span', { class: 'ai-pill ai-pill--off', text: `Maks percobaan: ${s.ai_max_attempts ?? '-'}` }),
        pill('Token fixer', Boolean(s.fixer_token_set)),
        pill('Token GitHub', Boolean(s.github_token_set))
      );
    })
    .catch((err) => {
      strip.replaceChildren(
        h('span', { class: 'pf-status-strip__label', text: 'Status AI (read-only)' }),
        h('span', { class: 'pf-row__muted', text: err.message || 'Status tidak tersedia.' })
      );
    });
  return strip;
}

async function renderAdminTickets(host) {
  const listHost = h('div', { class: 'pf-stack' });
  const detailHost = h('div', { class: 'pf-stack' });
  host.replaceChildren(statusStrip(), listHost, detailHost);

  let currentId = null;
  let refresh = null;

  async function openTicket(ticketId) {
    currentId = ticketId;
    detailHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat detail tiket…' }));
    let data;
    try {
      data = await api(`/tickets/${encodeURIComponent(ticketId)}`);
    } catch (err) {
      detailHost.replaceChildren(alertBox('danger', err.message || 'Gagal memuat tiket.'));
      return;
    }
    renderTicketDetail(detailHost, data, () => {
      if (refresh) refresh();
      openTicket(currentId);
    });
  }

  async function loadList() {
    listHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat tiket…' }));
    let tickets = [];
    try {
      const data = await api('/tickets');
      tickets = Array.isArray(data.tickets) ? data.tickets : [];
    } catch (err) {
      listHost.replaceChildren(alertBox('danger', err.message || 'Gagal memuat tiket.'));
      return;
    }
    if (!tickets.length) {
      listHost.replaceChildren(emptyBox('Belum ada tiket.'));
      return;
    }
    const list = h('div', { class: 'ai-list' });
    for (const ticket of tickets) {
      const open = h('button', { class: 'ai-btn', type: 'button' }, 'Lihat detail');
      open.addEventListener('click', () => openTicket(ticket.id));
      list.appendChild(
        h(
          'article',
          { class: 'ai-ticket' },
          h(
            'div',
            { class: 'ai-ticket__head' },
            h('span', { class: `ai-chip ai-chip--${ticket.type === 'feature' ? 'amber' : 'neutral'}`, text: ticket.type }),
            h('span', { class: 'ai-chip', text: STATUS_LABELS[ticket.status] || ticket.status }),
            h('span', { class: 'ai-ticket__id', text: ticket.id })
          ),
          h('p', { class: 'ai-ticket__title', text: ticket.title || ticket.description || '(Tanpa pesan)' }),
          h('p', {
            class: 'ai-ticket__meta',
            text: [
              ticket.reporter_nama || ticket.reporter_email || 'Pelapor',
              `percobaan ${Number(ticket.fix_attempts ?? 0)}`,
              ticket.commit_sha ? `commit ${String(ticket.commit_sha).slice(0, 7)}` : '',
            ]
              .filter(Boolean)
              .join(' · '),
          }),
          ticket.last_error ? h('p', { class: 'ai-ticket__error', text: ticket.last_error }) : null,
          h('div', { class: 'ai-actions' }, open)
        )
      );
    }
    listHost.replaceChildren(list);
  }

  refresh = loadList;
  await loadList();
}

function renderTicketDetail(host, data, onChanged) {
  const ticket = data.ticket || {};
  const messages = Array.isArray(data.messages) ? data.messages : [];
  const emails = Array.isArray(data.emails) ? data.emails : [];

  const noteInput = h('input', { class: 'ai-input', type: 'text', placeholder: 'Catatan (opsional)' });
  const actions = [];

  if (ticket.type === 'feature' && ticket.status === 'menunggu_approval') {
    const approve = h('button', { class: 'ai-btn ai-btn--primary', type: 'button' }, 'Setujui');
    approve.addEventListener('click', async () => {
      setBusy(approve, true, 'Menyetujui…');
      try {
        await api(`/tickets/${encodeURIComponent(ticket.id)}/approve`, {
          method: 'POST',
          body: { note: noteInput.value.trim() },
        });
        if (onChanged) onChanged();
      } catch (err) {
        toast(err.message || 'Gagal menyetujui tiket.');
        setBusy(approve, false);
      }
    });
    const reject = h('button', { class: 'ai-btn', type: 'button' }, 'Tolak');
    reject.addEventListener('click', async () => {
      setBusy(reject, true, 'Menolak…');
      try {
        await api(`/tickets/${encodeURIComponent(ticket.id)}/reject`, {
          method: 'POST',
          body: { note: noteInput.value.trim() },
        });
        if (onChanged) onChanged();
      } catch (err) {
        toast(err.message || 'Gagal menolak tiket.');
        setBusy(reject, false);
      }
    });
    actions.push(approve, reject);
  }

  if (['antri', 'revisi', 'gagal', 'eskalasi'].includes(ticket.status)) {
    const dispatch = h('button', { class: 'ai-btn', type: 'button' }, 'Jalankan Fixer');
    dispatch.addEventListener('click', async () => {
      setBusy(dispatch, true, 'Mengirim…');
      try {
        await api(`/tickets/${encodeURIComponent(ticket.id)}/dispatch`, { method: 'POST', body: {} });
        if (onChanged) onChanged();
      } catch (err) {
        toast(err.message || 'Gagal mengirim ke fixer.');
        setBusy(dispatch, false);
      }
    });
    actions.push(dispatch);
  }

  const messageNodes = messages.length
    ? messages.map((msg) =>
        h(
          'div',
          { class: `pf-msg pf-msg--${msg.author_type || 'system'}` },
          h('span', {
            class: 'pf-msg__meta',
            text: `${msg.author_nama || msg.author_type || 'sistem'} · ${fmtTime(msg.created_at)}`,
          }),
          String(msg.body || '')
        )
      )
    : [h('div', { class: 'ai-empty', text: 'Belum ada pesan.' })];

  const emailNodes = emails.length
    ? emails.map((mail) =>
        h(
          'div',
          { class: 'pf-email' },
          h('span', { class: 'pf-email__subject', text: mail.subject || '(Tanpa subjek)' }),
          h('span', {
            class: 'pf-row__muted',
            text: `${mail.direction === 'inbound' ? 'Masuk' : 'Keluar'} · ${mail.to_email || '-'} · ${fmtTime(mail.created_at)}`,
          }),
          h('p', { class: 'pf-email__body', text: mail.body || '' })
        )
      )
    : [h('div', { class: 'ai-empty', text: 'Belum ada email follow-up.' })];

  host.replaceChildren(
    h(
      'div',
      { class: 'ai-card' },
      h(
        'div',
        { class: 'ai-ticket__head' },
        h('span', { class: `ai-chip ai-chip--${ticket.type === 'feature' ? 'amber' : 'neutral'}`, text: ticket.type || 'bug' }),
        h('span', { class: 'ai-chip', text: STATUS_LABELS[ticket.status] || ticket.status || '-' }),
        h('span', { class: 'ai-ticket__id', text: ticket.id || '' })
      ),
      h('p', { class: 'ai-ticket__title', text: ticket.title || ticket.description || '(Tanpa pesan)' }),
      h('p', {
        class: 'ai-ticket__meta',
        text: [
          ticket.reporter_nama || ticket.reporter_email || 'Pelapor',
          ticket.org_nama ? `org ${ticket.org_nama}` : '',
          `percobaan ${Number(ticket.fix_attempts ?? 0)}`,
          ticket.commit_sha ? `commit ${String(ticket.commit_sha).slice(0, 7)}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      }),
      ticket.last_error ? h('p', { class: 'ai-ticket__error', text: ticket.last_error }) : null,
      actions.length ? h('div', { class: 'ai-stack' }, noteInput, h('div', { class: 'ai-actions' }, ...actions)) : null
    ),
    h('h3', { class: 'ai-section__title', text: 'Percakapan' }),
    h('div', { class: 'pf-messages' }, ...messageNodes),
    h('h3', { class: 'ai-section__title', text: 'Email follow-up' }),
    h('div', { class: 'pf-stack' }, ...emailNodes)
  );
}

async function renderAdminOrganisasi(host) {
  host.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat organisasi…' }));
  try {
    const data = await api('/organizations');
    const orgs = Array.isArray(data.organizations) ? data.organizations : [];
    if (!orgs.length) {
      host.replaceChildren(emptyBox(data.warning || 'Belum ada organisasi.'));
      return;
    }
    host.replaceChildren(
      h(
        'div',
        { class: 'pf-stack' },
        ...orgs.map((org) =>
          h(
            'div',
            { class: 'pf-row' },
            h('span', { class: 'pf-row__grow', text: org.nama || org.id }),
            h('span', { class: 'pf-row__muted', text: org.id }),
            h('span', { class: 'pf-row__muted', text: fmtTime(org.created_at) })
          )
        )
      )
    );
  } catch (err) {
    host.replaceChildren(alertBox('danger', err.message || 'Gagal memuat organisasi.'));
  }
}

/* ----------------------------------------------------- view: Developer */

async function renderDeveloperAi(host) {
  const inner = h('div', { class: 'ai-stack' });
  host.replaceChildren(inner);
  try {
    await renderAiSettings(inner);
  } catch (err) {
    inner.replaceChildren(alertBox('danger', err.message || 'Gagal memuat pengaturan AI.'));
  }
}

async function renderDeveloperChat(host) {
  const chatHost = h('div', { class: 'pf-chat' });
  const cardsHost = h('div', { class: 'pf-stack' });
  const input = h('textarea', {
    class: 'ai-input',
    rows: '3',
    placeholder: 'Tulis instruksi untuk asisten developer…',
  });
  const sendBtn = h('button', { class: 'ai-btn ai-btn--primary', type: 'button' }, 'Kirim');
  const resetBtn = h('button', { class: 'ai-btn', type: 'button' }, 'Reset chat');
  const statusHost = h('div');

  host.replaceChildren(
    h(
      'div',
      { class: 'ai-card' },
      h('p', { class: 'ai-field__help', text: 'Chat developer: minta perbaikan atau fitur, lalu jalankan sebagai job fixer tanpa approval manual.' }),
      chatHost,
      cardsHost,
      input,
      h('div', { class: 'ai-actions' }, sendBtn, resetBtn),
      statusHost
    )
  );

  function bubble(role, content) {
    return h('div', { class: `pf-bubble ${role === 'user' ? 'pf-bubble--user' : ''}`, text: content });
  }

  async function load() {
    chatHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat chat…' }));
    let data;
    try {
      data = await devApi('/chat');
    } catch (err) {
      chatHost.replaceChildren(alertBox('danger', err.message || 'Gagal memuat chat.'));
      return;
    }
    const messages = Array.isArray(data.messages) ? data.messages : [];
    chatHost.replaceChildren(
      ...(messages.length ? messages.map((m) => bubble(m.role, m.content)) : [h('div', { class: 'ai-empty', text: 'Belum ada percakapan.' })])
    );
  }

  function actionCard(action) {
    const kind = action.kind === 'feature' ? 'feature' : 'fix';
    const label = kind === 'feature' ? 'Jalankan Upgrade Feature' : 'Jalankan Fix';
    const btn = h('button', { class: 'ai-btn ai-btn--primary', type: 'button' }, label);
    const note = h('span', { class: 'pf-row__muted' });
    btn.addEventListener('click', async () => {
      setBusy(btn, true, 'Mengirim…');
      try {
        const data = await devApi('/jobs', {
          method: 'POST',
          body: { kind, instruction: action.instruction || '', chat_message_id: action.chat_message_id || undefined },
        });
        note.textContent = data.duplicate
          ? data.message || 'Job yang sama sedang berjalan.'
          : `${data.message || 'Job dibuat.'} Status: ${STATUS_LABELS[data.status] || data.status || '-'}`;
        setBusy(btn, false);
        await load();
      } catch (err) {
        note.textContent = err.message || 'Gagal menjalankan job.';
        setBusy(btn, false);
      }
    });
    return h(
      'div',
      { class: 'pf-action-card' },
      h('p', { class: 'pf-action-card__title', text: kind === 'feature' ? 'Upgrade Feature' : 'Perbaikan Bug' }),
      h('p', { class: 'pf-action-card__instruction', text: action.instruction || '(Tanpa instruksi)' }),
      h('div', { class: 'ai-actions' }, btn, note)
    );
  }

  sendBtn.addEventListener('click', async () => {
    const message = input.value.trim();
    if (!message) return;
    setBusy(sendBtn, true, 'Mengirim…');
    statusHost.replaceChildren();
    try {
      const data = await devApi('/chat/message', { method: 'POST', body: { message } });
      input.value = '';
      cardsHost.replaceChildren();
      if (data.action && data.action.instruction) {
        cardsHost.appendChild(actionCard({ ...data.action, chat_message_id: data.message_id }));
      }
      await load();
    } catch (err) {
      statusHost.replaceChildren(alertBox('danger', err.message || 'Gagal mengirim pesan.'));
    } finally {
      setBusy(sendBtn, false);
    }
  });

  resetBtn.addEventListener('click', async () => {
    setBusy(resetBtn, true, 'Mereset…');
    try {
      await devApi('/chat/reset', { method: 'POST', body: {} });
      cardsHost.replaceChildren();
      await load();
    } catch (err) {
      statusHost.replaceChildren(alertBox('danger', err.message || 'Gagal reset chat.'));
    } finally {
      setBusy(resetBtn, false);
    }
  });

  await load();
}

function logRow(title, meta, body) {
  return h(
    'div',
    { class: 'pf-log' },
    h('div', { class: 'pf-log__head' }, h('strong', { text: title }), meta ? h('span', { class: 'pf-row__muted', text: meta }) : null),
    body ? h('p', { class: 'pf-log__body', text: body }) : null
  );
}

function pretty(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function renderDeveloperLogs(host) {
  const subTabs = [
    { id: 'fixer', label: 'Fixer / Actions' },
    { id: 'audit', label: 'Audit' },
    { id: 'tickets', label: 'Tiket & Email' },
    { id: 'chat', label: 'Chat & Error' },
  ];
  const tabsHost = h('div', { class: 'view-tabs' });
  const bodyHost = h('div', { class: 'pf-stack' });
  let active = 'fixer';

  const loaders = {
    async fixer() {
      bodyHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat log fixer…' }));
      const data = await devApi('/logs/fixer');
      const items = Array.isArray(data.items) ? data.items : [];
      const nodes = [];
      if (data.warning) nodes.push(alertBox('danger', 'Peringatan', data.warning));
      if (!items.length) nodes.push(emptyBox('Belum ada run fixer.'));
      for (const run of items) {
        const detailHost = h('div', { class: 'pf-stack' });
        const btn = h('button', { class: 'ai-btn', type: 'button' }, 'Lihat detail');
        btn.addEventListener('click', async () => {
          setBusy(btn, true, 'Memuat…');
          try {
            const detail = await devApi(`/logs/fixer/${encodeURIComponent(run.id)}`);
            const jobs = Array.isArray(detail.jobs) ? detail.jobs : [];
            detailHost.replaceChildren(
              ...(detail.warning ? [alertBox('danger', 'Peringatan', detail.warning)] : []),
              ...(jobs.length
                ? jobs.map((job) =>
                    logRow(
                      job.name || 'job',
                      `${job.status || ''} ${job.conclusion || ''}`.trim(),
                      (job.steps || []).map((s) => `${s.number ?? ''}. ${s.name || ''} — ${s.status || ''} ${s.conclusion || ''}`).join('\n')
                    )
                  )
                : [h('div', { class: 'ai-empty', text: 'Tidak ada job.' })])
            );
          } catch (err) {
            detailHost.replaceChildren(alertBox('danger', err.message || 'Gagal memuat detail run.'));
          } finally {
            setBusy(btn, false);
          }
        });
        nodes.push(
          h(
            'div',
            { class: 'pf-log' },
            h(
              'div',
              { class: 'pf-log__head' },
              h('strong', { text: run.display_title || `Run #${run.run_number || run.id}` }),
              h('span', { class: `ai-pill ${FIXER_CONCLUSION_CLASS[run.conclusion] || 'ai-pill--off'}`, text: run.conclusion || run.status || '-' }),
              h('span', { class: 'pf-row__muted', text: fmtTime(run.created_at) }),
              run.html_url ? h('a', { href: run.html_url, target: '_blank', rel: 'noopener', text: 'GitHub' }) : null
            ),
            h('div', { class: 'ai-actions' }, btn),
            detailHost
          )
        );
      }
      bodyHost.replaceChildren(...nodes);
    },

    async audit() {
      bodyHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat audit…' }));
      const data = await devApi('/logs/audit');
      const items = Array.isArray(data.items) ? data.items : [];
      bodyHost.replaceChildren(
        ...(items.length
          ? items.map((row) => logRow(row.aksi || 'aksi', `${row.actor || '-'} · ${fmtTime(row.created_at)}`, pretty(row.detail)))
          : [emptyBox('Belum ada audit.')])
      );
    },

    async tickets() {
      bodyHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat log tiket & email…' }));
      const [ticketsData, emailsData] = await Promise.all([devApi('/logs/tickets'), devApi('/logs/emails')]);
      const tickets = Array.isArray(ticketsData.items) ? ticketsData.items : [];
      const emails = Array.isArray(emailsData.items) ? emailsData.items : [];
      bodyHost.replaceChildren(
        h('h3', { class: 'ai-section__title', text: 'Pesan tiket' }),
        ...(tickets.length
          ? tickets.map((row) =>
              logRow(
                `${row.ticket_id || '-'} · ${row.author_type || '-'}`,
                `${row.type || ''} / ${row.status || ''} · ${fmtTime(row.created_at)}`,
                row.body
              )
            )
          : [emptyBox('Belum ada pesan tiket.')]),
        h('h3', { class: 'ai-section__title', text: 'Email tiket' }),
        ...(emails.length
          ? emails.map((row) =>
              logRow(
                row.subject || '(Tanpa subjek)',
                `${row.direction || '-'} · ${row.to_email || '-'} · ${fmtTime(row.created_at)}`,
                row.body
              )
            )
          : [emptyBox('Belum ada email tiket.')])
      );
    },

    async chat() {
      bodyHost.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat log chat & error…' }));
      const data = await devApi('/logs/chat');
      const items = Array.isArray(data.items) ? data.items : [];
      const errors = Array.isArray(data.errors) ? data.errors : [];
      bodyHost.replaceChildren(
        h('h3', { class: 'ai-section__title', text: 'Chat audit' }),
        ...(items.length
          ? items.map((row) =>
              logRow(
                `${row.tool || 'tool'} ${row.ok ? 'OK' : 'GAGAL'}`,
                `${row.user_id || '-'} · ${fmtTime(row.created_at)}`,
                [row.error ? `Error: ${row.error}` : '', row.args ? `Args: ${pretty(row.args)}` : ''].filter(Boolean).join('\n')
              )
            )
          : [emptyBox('Belum ada chat audit.')]),
        h('h3', { class: 'ai-section__title', text: 'Error tiket' }),
        ...(errors.length
          ? errors.map((row) =>
              logRow(
                `${row.id} · ${STATUS_LABELS[row.status] || row.status || '-'}`,
                `percobaan ${row.fix_attempts ?? 0} · ${fmtTime(row.updated_at)}`,
                row.last_error
              )
            )
          : [emptyBox('Tidak ada error tiket.')])
      );
    },
  };

  function renderTabs() {
    tabsHost.replaceChildren(
      ...subTabs.map((t) => {
        const btn = h('button', {
          class: `view-tab ${t.id === active ? 'is-active' : ''}`,
          type: 'button',
          text: t.label,
        });
        btn.addEventListener('click', () => {
          active = t.id;
          renderTabs();
          runLoader();
        });
        return btn;
      })
    );
  }

  async function runLoader() {
    try {
      await loaders[active]();
    } catch (err) {
      bodyHost.replaceChildren(alertBox('danger', err.message || 'Gagal memuat log.'));
    }
  }

  host.replaceChildren(tabsHost, bodyHost);
  renderTabs();
  await runLoader();
}

async function renderDeveloperCredentials(host) {
  host.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat kredensial…' }));
  let credentials = [];
  try {
    const data = await devApi('/credentials');
    credentials = Array.isArray(data.credentials) ? data.credentials : [];
  } catch (err) {
    host.replaceChildren(alertBox('danger', err.message || 'Gagal memuat kredensial.'));
    return;
  }
  if (!credentials.length) {
    host.replaceChildren(emptyBox('Belum ada kredensial terdaftar.'));
    return;
  }
  const list = h('div', { class: 'pf-stack' });
  for (const cred of credentials) {
    const valueBox = h('div', { class: 'pf-reveal pf-hidden' });
    let revealed = false;
    let secret = '';
    const toggle = h('button', { class: 'ai-btn', type: 'button' }, cred.revealable ? 'Reveal' : 'Tidak tersedia');
    if (!cred.revealable) toggle.disabled = true;
    const copy = h('button', { class: 'ai-btn', type: 'button' }, 'Salin');
    copy.disabled = true;

    toggle.addEventListener('click', async () => {
      if (revealed) {
        revealed = false;
        secret = '';
        valueBox.classList.add('pf-hidden');
        valueBox.replaceChildren();
        toggle.textContent = 'Reveal';
        copy.disabled = true;
        return;
      }
      setBusy(toggle, true, 'Membuka…');
      try {
        const data = await devApi('/credentials/reveal', { method: 'POST', body: { id: cred.id } });
        secret = String(data.value ?? '');
        revealed = true;
        valueBox.replaceChildren(h('span', { class: 'pf-reveal__value', text: secret }));
        valueBox.classList.remove('pf-hidden');
        toggle.textContent = 'Sembunyikan';
        copy.disabled = false;
      } catch (err) {
        toast(err.message || 'Gagal membuka kredensial.');
      } finally {
        setBusy(toggle, false);
      }
    });

    copy.addEventListener('click', async () => {
      if (!secret) return;
      const ok = await copyText(secret);
      copy.textContent = ok ? 'Tersalin' : 'Gagal salin';
      setTimeout(() => {
        copy.textContent = 'Salin';
      }, 1500);
    });

    list.appendChild(
      h(
        'div',
        { class: 'pf-row' },
        h(
          'div',
          { class: 'pf-row__grow' },
          h('strong', { text: cred.name || cred.id }),
          h('div', { class: 'pf-row__muted', text: `${cred.category || '-'} · ${cred.source || '-'} · ${cred.status || '-'} · ${cred.masked || '••••••••'}` }),
          cred.note ? h('div', { class: 'pf-row__muted', text: cred.note }) : null
        ),
        h('div', { class: 'ai-actions' }, toggle, copy),
        valueBox
      )
    );
  }
  host.replaceChildren(list);
}

/* -------------------------------------------------------- placeholder */

function renderPlaceholder(host, viewKey) {
  const view = VIEWS[viewKey];
  host.replaceChildren(
    emptyBox(`${view.title} view masih placeholder. Ganti dengan modul ${view.title.toLowerCase()} Anda; layout dan view switcher sudah tersedia.`)
  );
}

/* ------------------------------------------------------------- render */

async function renderTab(host) {
  const { view, tab } = state;
  host.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat…' }));
  if (view === 'admin' && tab === 'tiket') return renderAdminTickets(host);
  if (view === 'admin' && tab === 'organisasi') return renderAdminOrganisasi(host);
  if (view === 'developer' && tab === 'ai') return renderDeveloperAi(host);
  if (view === 'developer' && tab === 'chat') return renderDeveloperChat(host);
  if (view === 'developer' && tab === 'logs') return renderDeveloperLogs(host);
  if (view === 'developer' && tab === 'credentials') return renderDeveloperCredentials(host);
  return renderPlaceholder(host, view);
}

let mounted = false;

function renderShell() {
  const root = $('#platform-root');
  if (!root) return;

  const { view, tab } = state;
  const viewDef = VIEWS[view];

  const nav = h('nav', { class: 'view-nav', 'aria-label': 'Navigasi utama' });
  nav.appendChild(h('div', { class: 'view-nav__brand', text: 'Platform' }));
  for (const [key, def] of Object.entries(VIEWS)) {
    const item = h(
      'button',
      {
        class: `view-nav__item ${key === view ? 'is-active' : ''}`,
        type: 'button',
        'data-view': key,
        text: key === view ? `${def.label} · ${viewDef.tabs.find((t) => t.id === tab)?.label || ''}` : def.label,
      }
    );
    item.addEventListener('click', () => {
      const targetTab = VIEWS[key].tabs[0].id;
      window.location.hash = hashFor(key, targetTab);
    });
    nav.appendChild(item);
  }

  const switcher = h('div', { class: 'view-switcher', role: 'tablist', 'aria-label': 'Pilih view' });
  for (const [key, def] of Object.entries(VIEWS)) {
    const btn = h('button', {
      class: `view-switcher__btn ${key === view ? 'is-active' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': key === view ? 'true' : 'false',
      text: def.label,
    });
    btn.addEventListener('click', () => {
      window.location.hash = hashFor(key, VIEWS[key].tabs[0].id);
    });
    switcher.appendChild(btn);
  }

  const tabs = h('div', { class: 'view-tabs', role: 'tablist', 'aria-label': `Tab ${viewDef.label}` });
  for (const t of viewDef.tabs) {
    const btn = h('button', {
      class: `view-tab ${t.id === tab ? 'is-active' : ''}`,
      type: 'button',
      role: 'tab',
      'aria-selected': t.id === tab ? 'true' : 'false',
      text: t.label,
    });
    btn.addEventListener('click', () => {
      window.location.hash = hashFor(view, t.id);
    });
    tabs.appendChild(btn);
  }

  const content = h(
    'main',
    { class: 'view-content' },
    h(
      'div',
      { class: 'view-content__head' },
      h('div', { class: 'pf-stack' }, h('h1', { class: 'view-content__title', text: viewDef.title }), h('p', { class: 'view-content__sub', text: viewDef.sub })),
      switcher
    ),
    tabs,
    h('div', { id: 'platform-tab-body', class: 'pf-stack' })
  );

  root.replaceChildren(h('div', { class: 'view-layout' }, nav, content));
  const body = $('#platform-tab-body');
  renderTab(body).catch((err) => {
    body.replaceChildren(alertBox('danger', err.message || 'Gagal memuat halaman.'));
  });
}

function onHashChange() {
  const next = parseHash();
  if (next.view === state.view && next.tab === state.tab && mounted) return;
  state.view = next.view;
  state.tab = next.tab;
  runCleanups();
  mounted = true;
  renderShell();
}

function init() {
  if (!$('#platform-root')) return;
  const initial = parseHash();
  state.view = initial.view;
  state.tab = initial.tab;
  mounted = true;
  renderShell();
  window.addEventListener('hashchange', onHashChange);
}

init();
