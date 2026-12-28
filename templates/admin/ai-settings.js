// Reference admin panel for the AI fixer + in-app assistant settings.
//
// Drop-in ES module for your admin console (no dependencies, no CDN).
// It renders two sections into a host element:
//   1. "Pengaturan AI" — AI fixer on/off, GitHub repo & branch, max attempts,
//      notify email, LLM provider (Workers AI or OpenAI-compatible base URL /
//      model / API key / reasoning level low|medium|high|max), test
//      connection, fixer token status.
//   2. "Tiket" — ticket list with approve/reject/dispatch buttons (sketch).
//
// View structure in the reference app:
//   Admin tabs:     Tiket, Organisasi
//   Developer tabs: AI & Fixer, Chat, Logs, Credentials
//     - Chat        -> POST /api/platform/developer/chat/message (dispatches
//                      fix/feature jobs via POST /api/platform/developer/jobs)
//     - Logs        -> /api/platform/developer/logs/{audit,emails,tickets,chat,fixer}
//     - Credentials -> /api/platform/developer/credentials (+ /reveal, audited)
//
// Backend contract (cookie-authenticated admin session):
//   GET  /api/platform/settings/ai       -> { ok, settings }
//   PUT  /api/platform/settings/ai       -> { ok, settings }
//   POST /api/platform/settings/ai/test  -> { ok, reply } | { ok:false, error }
//   GET  /api/platform/tickets           -> { ok, tickets }
//   POST /api/platform/tickets/:id/approve  { note }
//   POST /api/platform/tickets/:id/reject   { note }
//   POST /api/platform/tickets/:id/dispatch { force? }
//
// If your console already has helpers (h(), api(), toast()), replace the tiny
// helpers below with them — the structure stays the same.

const $ = (sel, root = document) => root.querySelector(sel);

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

async function api(path, { method = 'GET', body = null } = {}) {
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
    res = await fetch(`/api/platform${path}`, init);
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

function statusPill(label, on) {
  return h('span', {
    class: `ai-pill ${on ? 'ai-pill--on' : 'ai-pill--off'}`,
    text: `${label}: ${on ? 'tersedia' : 'belum diatur'}`,
  });
}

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

/* ------------------------------------------------------------ AI settings */

export async function renderAiSettings(host) {
  host.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat pengaturan AI…' }));

  let settings;
  try {
    const data = await api('/settings/ai');
    settings = data.settings || {};
  } catch (err) {
    host.replaceChildren(alertBox('danger', err.message || 'Gagal memuat pengaturan AI.'));
    return;
  }

  // --- AI fixer switches ---
  const fixerToggle = h('input', { type: 'checkbox' });
  fixerToggle.checked = settings.ai_fixer_enabled !== false;

  const notifyToggle = h('input', { type: 'checkbox' });
  notifyToggle.checked = settings.ai_notify_email !== false;

  const repoInput = h('input', {
    class: 'ai-input',
    type: 'text',
    placeholder: 'owner/repo',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  repoInput.value = settings.github_repo || '';

  const branchInput = h('input', {
    class: 'ai-input',
    type: 'text',
    placeholder: 'main',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  branchInput.value = settings.github_branch || 'main';

  const attemptsInput = h('input', {
    class: 'ai-input',
    type: 'number',
    min: '1',
    max: '10',
    step: '1',
    inputmode: 'numeric',
  });
  attemptsInput.value = String(settings.ai_max_attempts ?? 3);

  // --- LLM provider ---
  const providerSel = h(
    'select',
    { class: 'ai-select' },
    h('option', { value: 'workers_ai', text: 'Cloudflare Workers AI (bawaan)' }),
    h('option', { value: 'openai_compatible', text: 'OpenAI-compatible (custom)' })
  );
  providerSel.value = settings.llm_provider === 'openai_compatible' ? 'openai_compatible' : 'workers_ai';

  const baseUrlInput = h('input', {
    class: 'ai-input',
    type: 'url',
    placeholder: 'https://api.openai.com/v1',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  baseUrlInput.value = settings.llm_base_url || '';

  const modelInput = h('input', {
    class: 'ai-input',
    type: 'text',
    placeholder: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  modelInput.value = settings.llm_model || '';

  const keyInput = h('input', {
    class: 'ai-input',
    type: 'password',
    autocomplete: 'new-password',
    spellcheck: 'false',
  });
  keyInput.placeholder = settings.llm_api_key_set
    ? `Tersimpan: ${settings.llm_api_key_masked || '••••'} — kosongkan untuk mempertahankan`
    : 'Belum ada API key';

  const stepsInput = h('input', {
    class: 'ai-input',
    type: 'number',
    min: '1',
    max: '100',
    step: '1',
    inputmode: 'numeric',
  });
  stepsInput.value = String(settings.llm_max_steps ?? 40);

  const reasoningSel = h(
    'select',
    { class: 'ai-select' },
    h('option', { value: 'low', text: 'Low — cepat, hemat token' }),
    h('option', { value: 'medium', text: 'Medium — seimbang (bawaan)' }),
    h('option', { value: 'high', text: 'High — penalaran lebih dalam' }),
    h('option', { value: 'max', text: 'Max — paling dalam (dipetakan ke high oleh penyedia)' })
  );
  const reasoningLevels = Array.isArray(settings.llm_reasoning_levels)
    ? settings.llm_reasoning_levels
    : ['low', 'medium', 'high', 'max'];
  reasoningSel.replaceChildren(
    ...reasoningLevels.map((level) =>
      h('option', {
        value: level,
        text: `${level[0].toUpperCase()}${level.slice(1)}${level === 'max' ? ' (dipetakan ke high oleh penyedia)' : ''}`,
      })
    )
  );
  reasoningSel.value = reasoningLevels.includes(settings.llm_reasoning_level)
    ? settings.llm_reasoning_level
    : 'medium';

  const customFields = h(
    'div',
    { class: 'ai-stack' },
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Base URL server LLM' }),
      baseUrlInput,
      h('span', { class: 'ai-field__help', text: 'Wajib https. Contoh: https://api.openai.com/v1' })
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Nama model' }),
      modelInput,
      h('span', { class: 'ai-field__help', text: 'Contoh: gpt-4o-mini atau nama model dari penyedia Anda.' })
    )
  );

  function syncProvider() {
    customFields.hidden = providerSel.value !== 'openai_compatible';
  }
  providerSel.addEventListener('change', syncProvider);
  syncProvider();

  const feedback = h('div');
  const saveBtn = h('button', { class: 'ai-btn ai-btn--primary', type: 'button' }, 'Simpan Pengaturan');
  const testBtn = h('button', { class: 'ai-btn', type: 'button' }, 'Tes Koneksi');

  function collect() {
    const provider = providerSel.value === 'openai_compatible' ? 'openai_compatible' : 'workers_ai';
    const body = {
      ai_fixer_enabled: fixerToggle.checked,
      ai_notify_email: notifyToggle.checked,
      github_repo: repoInput.value.trim(),
      github_branch: branchInput.value.trim() || 'main',
      ai_max_attempts: Number(attemptsInput.value),
      llm_provider: provider,
      llm_max_steps: Number(stepsInput.value),
      llm_reasoning_level: reasoningSel.value,
    };
    if (provider === 'openai_compatible') {
      body.llm_base_url = baseUrlInput.value.trim();
      body.llm_model = modelInput.value.trim();
    } else if (modelInput.value.trim()) {
      body.llm_model = modelInput.value.trim();
    }
    if (keyInput.value.trim()) body.llm_api_key = keyInput.value.trim();
    return body;
  }

  function validate(body) {
    if (!Number.isInteger(body.ai_max_attempts) || body.ai_max_attempts < 1 || body.ai_max_attempts > 10) {
      return 'ai_max_attempts harus angka 1–10.';
    }
    if (!Number.isInteger(body.llm_max_steps) || body.llm_max_steps < 1 || body.llm_max_steps > 100) {
      return 'llm_max_steps harus angka 1–100.';
    }
    if (body.github_repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(body.github_repo)) {
      return 'github_repo harus berformat owner/repo.';
    }
    if (body.llm_provider === 'openai_compatible') {
      if (!body.llm_base_url) return 'Base URL wajib diisi untuk provider custom.';
      if (!/^https:\/\//i.test(body.llm_base_url)) return 'Base URL harus menggunakan https://';
      if (!body.llm_model) return 'Nama model wajib diisi untuk provider custom.';
    }
    return '';
  }

  saveBtn.addEventListener('click', async () => {
    feedback.replaceChildren();
    const body = collect();
    const problem = validate(body);
    if (problem) {
      feedback.replaceChildren(alertBox('danger', problem));
      return;
    }
    setBusy(saveBtn, true, 'Menyimpan…');
    try {
      await api('/settings/ai', { method: 'PUT', body });
      keyInput.value = '';
      await renderAiSettings(host);
    } catch (err) {
      setBusy(saveBtn, false);
      feedback.replaceChildren(alertBox('danger', err.message || 'Gagal menyimpan pengaturan.'));
    }
  });

  testBtn.addEventListener('click', async () => {
    feedback.replaceChildren();
    setBusy(testBtn, true, 'Menguji…');
    try {
      const res = await api('/settings/ai/test', { method: 'POST', body: {} });
      feedback.replaceChildren(alertBox('success', 'Koneksi berhasil', `Jawaban model: ${res.reply || '(kosong)'}`));
    } catch (err) {
      feedback.replaceChildren(alertBox('danger', 'Koneksi gagal', err.message || 'Model tidak menjawab.'));
    } finally {
      setBusy(testBtn, false);
    }
  });

  const tokenRow = h(
    'div',
    { class: 'ai-pills' },
    statusPill('FIXER_TOKEN', Boolean(settings.fixer_token_set)),
    statusPill('GITHUB_TOKEN', Boolean(settings.github_token_set))
  );

  const settingsCard = h(
    'section',
    { class: 'ai-card' },
    h('h2', { class: 'ai-card__title', text: 'AI Fixer' }),
    h(
      'label',
      { class: 'ai-check' },
      fixerToggle,
      h('span', { text: 'Aktifkan perbaikan otomatis (AI fixer)' })
    ),
    h(
      'label',
      { class: 'ai-check' },
      notifyToggle,
      h('span', { text: 'Kirim email notifikasi saat status tiket berubah' })
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Repository GitHub (owner/repo)' }),
      repoInput,
      h('span', { class: 'ai-field__help', text: 'Repo tujuan dispatch AI fixer.' })
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Branch' }),
      branchInput
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Batas percobaan sebelum eskalasi' }),
      attemptsInput,
      h('span', { class: 'ai-field__help', text: 'Setelah N percobaan gagal, tiket diteruskan ke manager.' })
    ),
    tokenRow
  );

  const llmCard = h(
    'section',
    { class: 'ai-card' },
    h('h2', { class: 'ai-card__title', text: 'Provider AI' }),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Provider AI' }),
      providerSel,
      h('span', {
        class: 'ai-field__help',
        text: 'Workers AI memakai kredensial Cloudflare bawaan. Pilih custom bila memakai server LLM sendiri.',
      })
    ),
    customFields,
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'API key (opsional)' }),
      keyInput,
      h('span', {
        class: 'ai-field__help',
        text: 'Biarkan kosong untuk mempertahankan key yang tersimpan. Key tidak pernah ditampilkan lagi.',
      })
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Batas langkah fixer (max_steps)' }),
      stepsInput,
      h('span', { class: 'ai-field__help', text: 'Angka 1–100. Menentukan berapa langkah maksimal fixer bekerja.' })
    ),
    h(
      'label',
      { class: 'ai-field' },
      h('span', { class: 'ai-field__label', text: 'Level reasoning' }),
      reasoningSel,
      h('span', {
        class: 'ai-field__help',
        text: 'Diteruskan ke penyedia sebagai reasoning_effort. Jika penyedia menolak, permintaan diulang tanpa field tersebut.',
      })
    )
  );

  host.replaceChildren(
    h(
      'div',
      { class: 'ai-stack' },
      settingsCard,
      llmCard,
      feedback,
      h('div', { class: 'ai-actions' }, saveBtn, testBtn)
    )
  );
}

/* ------------------------------------------------------- ticket list sketch */

export async function renderTicketList(host, { onChanged } = {}) {
  host.replaceChildren(h('div', { class: 'ai-empty', text: 'Memuat tiket…' }));
  let tickets = [];
  try {
    const data = await api('/tickets');
    tickets = Array.isArray(data.tickets) ? data.tickets : [];
  } catch (err) {
    host.replaceChildren(alertBox('danger', err.message || 'Gagal memuat tiket.'));
    return;
  }
  if (!tickets.length) {
    host.replaceChildren(h('div', { class: 'ai-card' }, h('div', { class: 'ai-empty', text: 'Belum ada tiket.' })));
    return;
  }

  const list = h('div', { class: 'ai-list' });
  for (const ticket of tickets) {
    const noteInput = h('input', {
      class: 'ai-input',
      type: 'text',
      placeholder: 'Catatan (opsional)',
    });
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
          else renderTicketList(host, { onChanged });
        } catch (err) {
          alert(err.message || 'Gagal menyetujui tiket.');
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
          else renderTicketList(host, { onChanged });
        } catch (err) {
          alert(err.message || 'Gagal menolak tiket.');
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
          else renderTicketList(host, { onChanged });
        } catch (err) {
          alert(err.message || 'Gagal mengirim ke fixer.');
          setBusy(dispatch, false);
        }
      });
      actions.push(dispatch);
    }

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
        actions.length
          ? h('div', { class: 'ai-ticket__actions' }, noteInput, h('div', { class: 'ai-actions' }, ...actions))
          : null
      )
    );
  }
  host.replaceChildren(list);
}

/* --------------------------------------------------------------- bootstrap */

/** Renders both sections into a host element (demo page / console tab). */
export async function mountAdminAiPanel(host) {
  const settingsHost = h('div');
  const ticketsHost = h('div');
  host.replaceChildren(
    h(
      'div',
      { class: 'ai-page' },
      h('h1', { class: 'ai-page__title', text: 'Admin — AI & Tiket' }),
      h('h2', { class: 'ai-section__title', text: 'Pengaturan AI' }),
      settingsHost,
      h('h2', { class: 'ai-section__title', text: 'Tiket' }),
      ticketsHost
    )
  );
  await Promise.all([renderAiSettings(settingsHost), renderTicketList(ticketsHost)]);
}

if (typeof document !== 'undefined' && $('#admin-ai-root')) {
  mountAdminAiPanel($('#admin-ai-root'));
}
