// In-app AI assistant widget — reference implementation (plain ES module, no deps).
//
// What it does
//   * Floating "Asisten" button + chat panel, mounted on document.body.
//   * Chat with the server-side agent (GET/POST /api/chat/*). The agent answers
//     with a whitelisted tool call; read-only tools run immediately, mutating
//     tools come back as `pending_action` and render a 2-step confirmation card.
//     Only an explicit "Ya, lanjutkan" posts POST /api/chat/confirm.
//   * "Lapor Bug" / "Minta Fitur" buttons open an in-panel compose sheet that
//     posts multipart/form-data to POST /api/tickets. Screenshots are pasted
//     with Ctrl+V (max 5 images, 5 MB each, JPG/PNG/WEBP/GIF).
//   * Role-aware light mode: crew only get the ticket tools (enforced on the
//     server); other roles get the full tool set.
//
// Backend contract (cookie-authenticated, all same-origin):
//   GET  api/chat/session        -> { ok, enabled, session:{id}|null, messages }
//   POST api/chat/message        -> { ok, reply, pending_action?, action_result?, messages }
//   POST api/chat/confirm        -> { ok, cancelled } | { ok, ok_result, summary, result, error, messages }
//   POST api/chat/session/reset  -> { ok }
//   POST api/tickets             -> { ok, ticket, dispatch? }   (multipart: type, description, page_url, images[], email?)
//
// Usage:
//   import { initAsistenChat } from './asisten-chat.js';
//   initAsistenChat({ role: 'crew', nama: 'Budi', email: 'budi@example.com' });
//
// The widget injects its own <style> once, so it can be dropped into any page
// that defines the CSS variables below (fallbacks are provided).

const STYLE_ID = 'asisten-chat-style';
const MAX_TEXT = 4000;
const INPUT_MAX_HEIGHT = 112;
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const TICKET_CONFIRMATION = {
  bug: (email) =>
    `Laporan bug sudah kami terima dan sedang diperiksa. Hasilnya akan kami kabari lewat email ke ${email}.`,
  feature: (email) =>
    `Usulan fitur sudah kami terima dan menunggu persetujuan manager. Mohon tunggu — kami akan kabari lewat email ke ${email}.`,
};

function ticketConfirmationWording(type, email, status) {
  if (type === 'feature' && status === 'antri') {
    return `Usulan fitur sudah kami terima dan langsung diproses. Hasilnya akan kami kabari lewat email ke ${email}.`;
  }
  return (TICKET_CONFIRMATION[type] || TICKET_CONFIRMATION.bug)(email);
}

const TICKET_CONFIRMATION_MARKERS = ['Laporan bug sudah kami terima', 'Usulan fitur sudah kami terima'];

function isTicketConfirmation(msg) {
  if (!msg) return false;
  if (msg.ticket === true) return true;
  const content = String(msg.content || '');
  return TICKET_CONFIRMATION_MARKERS.some((marker) => content.includes(marker));
}

const COMPOSE_TITLES = {
  bug: { title: 'Lapor Bug', sub: 'Ceritakan masalah yang Anda alami.' },
  feature: { title: 'Minta Fitur', sub: 'Ceritakan fitur yang Anda inginkan.' },
};

const ICONS = {
  close: ['M18 6 6 18M6 6l12 12'],
  reset: ['M3 12a9 9 0 1 0 3-6.7M3 4v5h5'],
  send: ['M22 2 11 13M22 2l-7 20-4-9-9-4 20-7Z'],
  check: ['m20 6-11 11-5-5'],
  alert: ['M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z'],
  bug: ['M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M6 12H3m18 0h-3M6 18l-2 2m14-2 2 2M8 10h8v5a4 4 0 0 1-8 0v-5ZM6 8h12v4M12 9v8'],
  spark: ['M12 3v4m0 10v4M3 12h4m10 0h4M6.3 6.3l2.5 2.5m6.4 6.4 2.5 2.5m0-11.4-2.5 2.5m-6.4 6.4-2.5 2.5'],
};

// Role-aware suggestions. Crew get the light mode (ticket tools only).
const SUGGESTIONS = {
  orgWide: [
    'Ringkas kondisi organisasi hari ini',
    'Izin siapa yang masih menunggu?',
    'Siapa yang belum absen hari ini?',
  ],
  leader: [
    'Siapa yang belum absen hari ini?',
    'Izin siapa yang menunggu persetujuan?',
    'Ringkas kondisi tim saya hari ini',
  ],
  crew: ['Siapa kamu, dan bisa bantu apa?', 'Bantu saya cara absensi', 'Cek status tiket saya'],
};

function suggestionsFor(role) {
  if (role === 'owner' || role === 'assistant_director') return SUGGESTIONS.orgWide;
  if (role === 'leader') return SUGGESTIONS.leader;
  return SUGGESTIONS.crew;
}

/* ------------------------------------------------------------------ helpers */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'hidden') node.hidden = Boolean(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function svg(paths, size = 24) {
  const NS = 'http://www.w3.org/2000/svg';
  const node = document.createElementNS(NS, 'svg');
  node.setAttribute('viewBox', '0 0 24 24');
  node.setAttribute('width', String(size));
  node.setAttribute('height', String(size));
  node.setAttribute('fill', 'none');
  node.setAttribute('stroke', 'currentColor');
  node.setAttribute('stroke-width', '2');
  node.setAttribute('stroke-linecap', 'round');
  node.setAttribute('stroke-linejoin', 'round');
  node.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    node.appendChild(p);
  }
  return node;
}

function prettyArgs(args) {
  try {
    return JSON.stringify(args === undefined ? {} : args, null, 2);
  } catch {
    return '{}';
  }
}

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.asisten-root { --asisten-primary: var(--color-primary, #2563eb); --asisten-primary-dark: var(--color-primary-dark, #1d4ed8); --asisten-primary-soft: var(--color-primary-soft, #eef2ff); --asisten-surface: var(--color-surface, #ffffff); --asisten-sunken: var(--color-surface-sunken, #f6f7f9); --asisten-border: var(--color-border, #e2e5ea); --asisten-border-strong: var(--color-border-strong, #b9c0cb); --asisten-text: var(--color-text-primary, #1a1a1a); --asisten-text-2: var(--color-text-secondary, #55504d); --asisten-muted: var(--color-text-muted, #7d7672); --asisten-success: var(--color-success, #0f6b3e); --asisten-success-soft: var(--color-success-soft, #e7f4ec); --asisten-danger: var(--color-danger, #b8000e); --asisten-danger-soft: var(--color-danger-soft, #fdecea); font-family: inherit; }
.asisten-root .asisten-fab { position: fixed; right: 16px; bottom: 16px; z-index: 60; width: 56px; height: 56px; padding: 0; border: 0; border-radius: 999px; background: linear-gradient(135deg, #3b82f6 0%, #1d4ed8 55%, #1e3a8a 100%); color: #fff; display: flex; align-items: center; justify-content: center; box-shadow: 0 6px 18px rgba(29, 78, 216, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.28); cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }
.asisten-root .asisten-fab:active { transform: scale(0.96); }
.asisten-root .asisten-fab svg { display: block; }
.asisten-root .asisten-panel { position: fixed; left: 0; right: 0; bottom: 0; z-index: 61; display: flex; flex-direction: column; width: 100%; height: min(85dvh, 720px); background: var(--asisten-surface); border-radius: 20px 20px 0 0; box-shadow: 0 -8px 32px rgba(20, 16, 14, 0.22); overflow: hidden; }
.asisten-root .asisten-panel[hidden] { display: none; }
.asisten-root .asisten-head { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; padding: 12px 8px 12px 16px; border-bottom: 1px solid var(--asisten-border); }
.asisten-root .asisten-head__text { flex: 1 1 auto; min-width: 0; }
.asisten-root .asisten-title { margin: 0; font-size: 17px; line-height: 1.25; font-weight: 600; color: var(--asisten-text); }
.asisten-root .asisten-sub { margin: 0; font-size: 13px; line-height: 1.35; color: var(--asisten-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.asisten-root .asisten-iconbtn { flex: 0 0 auto; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--asisten-text-2); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.asisten-root .asisten-iconbtn:disabled { opacity: 0.4; cursor: not-allowed; }
.asisten-root .asisten-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.asisten-root .asisten-list { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px 14px 10px; display: flex; flex-direction: column; gap: 10px; background: var(--asisten-sunken); }
.asisten-root .asisten-list[hidden] { display: none; }
.asisten-root .asisten-row { display: flex; width: 100%; }
.asisten-root .asisten-row--user { justify-content: flex-end; }
.asisten-root .asisten-row--assistant, .asisten-root .asisten-row--system { justify-content: flex-start; }
.asisten-root .asisten-msg { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; max-width: 86%; min-width: 0; }
.asisten-root .asisten-row--user .asisten-msg { align-items: flex-end; }
.asisten-root .asisten-bubble { padding: 10px 13px; border-radius: 16px; font-size: 15px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
.asisten-root .asisten-row--user .asisten-bubble { background: var(--asisten-primary-dark); color: #fff; border-bottom-right-radius: 4px; }
.asisten-root .asisten-row--assistant .asisten-bubble { background: var(--asisten-surface); border: 1px solid var(--asisten-border); color: var(--asisten-text); border-bottom-left-radius: 4px; }
.asisten-root .asisten-row--error .asisten-bubble { background: var(--asisten-danger-soft); border-color: var(--asisten-danger); color: var(--asisten-danger); }
.asisten-root .asisten-chip { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; padding: 3px 9px; border-radius: 999px; background: var(--asisten-success-soft); color: var(--asisten-success); font-size: 12px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.asisten-root .asisten-chip--fail { background: var(--asisten-danger-soft); color: var(--asisten-danger); }
.asisten-root .asisten-typing { display: inline-flex; align-items: center; gap: 5px; padding: 12px 14px; border-radius: 16px; border-bottom-left-radius: 4px; background: var(--asisten-surface); border: 1px solid var(--asisten-border); }
.asisten-root .asisten-typing span { width: 7px; height: 7px; border-radius: 999px; background: var(--asisten-muted); animation: asisten-dot 1s infinite ease-in-out; }
.asisten-root .asisten-typing span:nth-child(2) { animation-delay: 0.15s; }
.asisten-root .asisten-typing span:nth-child(3) { animation-delay: 0.3s; }
@keyframes asisten-dot { 0%, 80%, 100% { opacity: 0.3; transform: translateY(0); } 40% { opacity: 1; transform: translateY(-3px); } }
.asisten-root .asisten-empty { padding: 12px 2px 4px; display: flex; flex-direction: column; gap: 12px; }
.asisten-root .asisten-empty__text { margin: 0; font-size: 15px; line-height: 1.45; color: var(--asisten-text-2); }
.asisten-root .asisten-suggest { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.asisten-root .asisten-suggest__chip { display: inline-flex; align-items: center; min-height: 44px; max-width: 100%; padding: 8px 14px; border: 1px solid var(--asisten-border-strong); border-radius: 14px; background: var(--asisten-surface); color: var(--asisten-primary-dark); font: inherit; font-size: 15px; font-weight: 500; line-height: 1.3; text-align: left; white-space: normal; overflow-wrap: anywhere; cursor: pointer; }
.asisten-root .asisten-notice { margin: 8px 0; padding: 14px; border-radius: 14px; background: #fdf3e2; color: #8a4b00; display: flex; flex-direction: column; gap: 4px; }
.asisten-root .asisten-notice__title { margin: 0; font-size: 15px; font-weight: 600; }
.asisten-root .asisten-notice__sub { margin: 0; font-size: 13px; line-height: 1.45; }
.asisten-root .asisten-pending { padding: 12px 14px; border: 2px solid var(--asisten-primary-dark); border-radius: 14px; background: var(--asisten-surface); display: flex; flex-direction: column; gap: 8px; }
.asisten-root .asisten-pending__title { margin: 0; font-size: 13px; font-weight: 700; letter-spacing: 0.03em; text-transform: uppercase; color: var(--asisten-primary-dark); }
.asisten-root .asisten-pending__summary { margin: 0; font-size: 15px; line-height: 1.45; color: var(--asisten-text); overflow-wrap: anywhere; }
.asisten-root .asisten-pending__details { font-size: 13px; color: var(--asisten-text-2); }
.asisten-root .asisten-pending__details summary { display: inline-flex; align-items: center; min-height: 44px; padding: 0 2px; color: var(--asisten-primary-dark); font-weight: 600; cursor: pointer; }
.asisten-root .asisten-pending__details pre { margin: 0; padding: 10px; border-radius: 10px; background: var(--asisten-sunken); border: 1px solid var(--asisten-border); font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 160px; overflow-y: auto; }
.asisten-root .asisten-pending__actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; align-items: center; }
.asisten-root .asisten-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 12px; border-radius: 12px; font: inherit; font-size: 15px; font-weight: 600; cursor: pointer; }
.asisten-root .asisten-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.asisten-root .asisten-btn--primary { border: 1px solid var(--asisten-primary-dark); background: var(--asisten-primary-dark); color: #fff; }
.asisten-root .asisten-btn--quiet { border: 1px solid var(--asisten-border-strong); background: transparent; color: var(--asisten-text-2); }
.asisten-root .asisten-actions { flex: 0 0 auto; display: flex; gap: 8px; padding: 8px 12px 0; background: var(--asisten-surface); border-top: 1px solid var(--asisten-border); }
.asisten-root .asisten-actions[hidden] { display: none; }
.asisten-root .asisten-action { flex: 1 1 0; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 0 10px; border: 1px solid var(--asisten-border-strong); border-radius: 12px; background: var(--asisten-surface); color: var(--asisten-primary-dark); font: inherit; font-size: 14px; font-weight: 600; line-height: 1.2; white-space: nowrap; cursor: pointer; }
.asisten-root .asisten-action:disabled { opacity: 0.45; cursor: not-allowed; }
.asisten-root .asisten-compose { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; background: var(--asisten-sunken); }
.asisten-root .asisten-compose[hidden] { display: none; }
.asisten-root .asisten-compose__head { display: flex; flex-direction: column; gap: 2px; }
.asisten-root .asisten-compose__title { margin: 0; font-size: 16px; font-weight: 700; color: var(--asisten-text); }
.asisten-root .asisten-compose__sub { margin: 0; font-size: 13px; line-height: 1.4; color: var(--asisten-muted); }
.asisten-root .asisten-compose__field { display: flex; flex-direction: column; gap: 5px; }
.asisten-root .asisten-compose__field[hidden] { display: none; }
.asisten-root .asisten-compose__label { font-size: 13px; font-weight: 600; color: var(--asisten-text-2); }
.asisten-root .asisten-compose__textarea, .asisten-root .asisten-compose__input { width: 100%; padding: 10px 12px; border: 1px solid var(--asisten-border-strong); border-radius: 12px; background: var(--asisten-surface); color: var(--asisten-text); font: inherit; font-size: 16px; line-height: 1.45; }
.asisten-root .asisten-compose__textarea { min-height: 112px; resize: vertical; }
.asisten-root .asisten-compose__hint { margin: 0; font-size: 12px; line-height: 1.45; color: var(--asisten-muted); }
.asisten-root .asisten-compose__error { margin: 0; font-size: 13px; line-height: 1.4; color: var(--asisten-danger); }
.asisten-root .asisten-compose__error:empty { display: none; }
.asisten-root .asisten-compose__imghost[hidden] { display: none; }
.asisten-root .asisten-compose__imgs { display: flex; flex-wrap: wrap; gap: 8px; }
.asisten-root .asisten-compose__img { position: relative; width: 72px; height: 72px; border-radius: 10px; overflow: hidden; border: 1px solid var(--asisten-border-strong); background: var(--asisten-surface); }
.asisten-root .asisten-compose__thumb { width: 100%; height: 100%; object-fit: cover; display: block; }
.asisten-root .asisten-compose__imgremove { position: absolute; top: 3px; right: 3px; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 999px; background: rgba(20, 16, 14, 0.72); color: #fff; font-size: 15px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.asisten-root .asisten-compose__actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 2px; }
.asisten-root .asisten-foot { flex: 0 0 auto; display: flex; align-items: flex-end; gap: 8px; padding: 8px 12px max(10px, env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--asisten-border); background: var(--asisten-surface); }
.asisten-root .asisten-input { flex: 1 1 auto; min-width: 0; min-height: 44px; max-height: 112px; padding: 10px 14px; border: 1px solid var(--asisten-border-strong); border-radius: 22px; background: var(--asisten-surface); color: var(--asisten-text); font: inherit; font-size: 16px; line-height: 1.4; resize: none; overflow-y: hidden; }
.asisten-root .asisten-input:disabled { background: var(--asisten-sunken); color: var(--asisten-muted); cursor: not-allowed; }
.asisten-root .asisten-send { flex: 0 0 auto; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 999px; background: var(--asisten-primary-dark); color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.asisten-root .asisten-send:disabled { background: var(--asisten-sunken); color: var(--asisten-muted); border: 1px solid var(--asisten-border); cursor: not-allowed; }
.asisten-root .asisten-toast { position: fixed; left: 50%; bottom: 96px; transform: translateX(-50%); z-index: 70; max-width: 90vw; padding: 10px 14px; border-radius: 12px; background: #1a1a1a; color: #fff; font-size: 13px; line-height: 1.4; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25); }
.asisten-root .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (min-width: 1024px) { .asisten-root .asisten-fab { right: 24px; bottom: 24px; } .asisten-root .asisten-panel { left: auto; right: 16px; bottom: 84px; width: 380px; height: min(560px, calc(100dvh - 120px)); border-radius: 20px; } }
@media (max-width: 359px) { .asisten-root .asisten-pending__actions { grid-template-columns: 1fr; } }
`;
  document.head.appendChild(style);
}

/* ---------------------------------------------------------------- instance */

let instance = null;

/**
 * Mount the floating assistant widget on document.body.
 * Idempotent: a second call returns the existing instance.
 *
 * @param {{role?:string, nama?:string, email?:string, apiBase?:string, appName?:string}} [sessionCtx]
 */
export function initAsistenChat(sessionCtx = {}) {
  if (instance) return instance;
  if (typeof document === 'undefined') return null;
  if (document.querySelector('.asisten-root')) return null;
  injectStyle();
  instance = mount(sessionCtx || {});
  return instance;
}

function mount(sessionCtx) {
  const role = String(sessionCtx.role || 'crew').toLowerCase();
  const appName = String(sessionCtx.appName || 'Asisten');
  const apiBase = String(sessionCtx.apiBase || '').replace(/\/+$/, '');
  const firstName = String(sessionCtx.nama || '').trim().split(/\s+/)[0] || '';
  const sessionEmail = typeof sessionCtx.email === 'string' ? sessionCtx.email.trim() : '';
  const isCrew = role === 'crew';

  const state = {
    open: false,
    enabled: true,
    loaded: false,
    loading: false,
    confirming: false,
    sessionId: null,
    messages: [],
    pending: null,
    pendingButtons: null,
    lastActionResult: null,
    composeType: null,
    composing: false,
    ticketButtonsVisible: true,
  };
  let sendCounter = 0;

  /* ------------------------------------------------------------ network */

  async function request(path, { method = 'GET', body = null, isForm = false } = {}) {
    const url = `${apiBase}${apiBase ? '/' : ''}${path.replace(/^\/+/, '')}`;
    const init = { method, credentials: 'include', headers: { Accept: 'application/json' } };
    if (body !== null && body !== undefined) {
      if (isForm) init.body = body;
      else {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
    }
    let res;
    try {
      res = await fetch(url, init);
    } catch {
      const error = new Error('Koneksi bermasalah. Periksa internet Anda.');
      error.status = 0;
      throw error;
    }
    const text = await res.text().catch(() => '');
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (res.status === 401) {
      const error = new Error('Sesi berakhir. Silakan masuk kembali.');
      error.status = 401;
      throw error;
    }
    if (!res.ok || (payload && payload.ok === false)) {
      const error = new Error((payload && payload.error) || 'Permintaan gagal. Silakan coba lagi.');
      error.status = res.status;
      throw error;
    }
    return payload ?? { ok: true };
  }

  /* ------------------------------------------------------------ toast */

  let toastTimer = null;
  function toast(message) {
    const node = el('div', { class: 'asisten-toast', role: 'status', text: message });
    root.appendChild(node);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.remove(), 3200);
  }

  /* ------------------------------------------------------------ root */

  const root = el('div', { class: 'asisten-root' });
  document.body.appendChild(root);

  const fab = el(
    'button',
    {
      class: 'asisten-fab',
      type: 'button',
      'aria-label': appName,
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      title: appName,
      onclick: () => toggle(),
    },
    svg(ICONS.spark, 26)
  );

  const titleId = 'asisten-title';
  const resetBtn = el(
    'button',
    {
      class: 'asisten-iconbtn',
      type: 'button',
      'aria-label': 'Mulai baru',
      title: 'Mulai baru',
      onclick: () => resetConversation(),
    },
    svg(ICONS.reset, 20)
  );
  const closeBtn = el(
    'button',
    {
      class: 'asisten-iconbtn',
      type: 'button',
      'aria-label': `Tutup ${appName}`,
      title: 'Tutup',
      onclick: () => close(),
    },
    svg(ICONS.close, 20)
  );

  const headSub = isCrew ? 'Bantu panduan, lapor bug, cek tiket' : 'Bisa bantu atur data dan lapor bug';
  const head = el(
    'div',
    { class: 'asisten-head' },
    el(
      'div',
      { class: 'asisten-head__text' },
      el('p', { class: 'asisten-title', id: titleId, text: appName }),
      el('p', { class: 'asisten-sub', text: headSub })
    ),
    resetBtn,
    closeBtn
  );

  const list = el('div', {
    class: 'asisten-list',
    role: 'log',
    'aria-live': 'polite',
    'aria-relevant': 'additions text',
    'aria-label': 'Percakapan',
  });

  /* ------------------------------------------------------- compose sheet */

  const composeTitle = el('p', { class: 'asisten-compose__title', text: 'Lapor Bug' });
  const composeSub = el('p', { class: 'asisten-compose__sub', text: '' });

  const descInput = el('textarea', {
    class: 'asisten-compose__textarea',
    rows: '4',
    maxlength: '4000',
    placeholder: 'Ceritakan apa yang terjadi dan apa yang Anda harapkan. Screenshot bisa langsung ditempel di sini.',
    'aria-label': 'Pesan laporan',
  });

  const emailField = el('label', { class: 'asisten-compose__field', hidden: true });
  const emailInput = el('input', {
    class: 'asisten-compose__input',
    type: 'email',
    inputmode: 'email',
    autocomplete: 'email',
    placeholder: 'nama@email.com',
    'aria-label': 'Email untuk kabar balasan',
  });
  emailField.append(
    el('span', { class: 'asisten-compose__label', text: 'Email untuk kabar balasan' }),
    emailInput
  );

  const pickError = el('p', { class: 'asisten-compose__error', role: 'alert' });
  const formError = el('p', { class: 'asisten-compose__error', role: 'alert' });

  /** @type {{id:string, file:File, url:string}[]} */
  let imageItems = [];
  const imgList = el('div', { class: 'asisten-compose__imgs' });
  const imgHost = el('div', { class: 'asisten-compose__imghost', hidden: true }, imgList);

  function renderImages() {
    imgList.replaceChildren();
    for (const item of imageItems) {
      const removeBtn = el(
        'button',
        {
          class: 'asisten-compose__imgremove',
          type: 'button',
          'aria-label': 'Hapus gambar',
          onclick: () => removeImage(item.id),
        },
        '×'
      );
      imgList.appendChild(
        el(
          'div',
          { class: 'asisten-compose__img' },
          el('img', { class: 'asisten-compose__thumb', src: item.url, alt: 'Pratinjau gambar' }),
          removeBtn
        )
      );
    }
    imgHost.hidden = imageItems.length === 0;
  }

  function removeImage(id) {
    const idx = imageItems.findIndex((x) => x.id === id);
    if (idx === -1) return;
    try {
      URL.revokeObjectURL(imageItems[idx].url);
    } catch {
      /* ignore */
    }
    imageItems.splice(idx, 1);
    pickError.textContent = '';
    renderImages();
  }

  function addFiles(fileList) {
    const incoming = Array.from(fileList || []).filter((f) => f && typeof f === 'object');
    if (!incoming.length) return;
    let message = '';
    for (const file of incoming) {
      if (imageItems.length >= MAX_IMAGES) {
        message = `Maksimal ${MAX_IMAGES} gambar.`;
        break;
      }
      const type = String(file.type || '').toLowerCase();
      if (!ALLOWED_IMAGE_TYPES.includes(type)) {
        message = 'Format gambar tidak didukung. Gunakan JPG, PNG, WEBP, atau GIF.';
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        message = 'Ukuran gambar melebihi batas 5 MB.';
        continue;
      }
      if (file.size <= 0) {
        message = 'Gambar kosong atau tidak valid.';
        continue;
      }
      const url = URL.createObjectURL(file);
      imageItems.push({ id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, file, url });
    }
    pickError.textContent = message;
    renderImages();
  }

  function clearImages() {
    for (const item of imageItems) {
      try {
        URL.revokeObjectURL(item.url);
      } catch {
        /* ignore */
      }
    }
    imageItems = [];
    pickError.textContent = '';
    renderImages();
  }

  // Ctrl+V screenshot paste straight into the compose textarea (only image path).
  descInput.addEventListener('paste', (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = [];
    if (clipboard.items && clipboard.items.length) {
      for (const item of clipboard.items) {
        if (item && item.kind === 'file' && String(item.type || '').startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (!files.length && clipboard.files && clipboard.files.length) {
      for (const file of clipboard.files) {
        if (file && String(file.type || '').startsWith('image/')) files.push(file);
      }
    }
    if (!files.length) return; // plain text paste — let the browser handle it
    event.preventDefault();
    addFiles(files);
    pickError.textContent = '';
  });

  const composeHint = el(
    'p',
    { class: 'asisten-compose__hint' },
    el('strong', { text: 'Tempel screenshot dengan Ctrl+V' }),
    el('span', { text: ' Hasilnya akan kami kabari lewat email.' })
  );

  const composeCancelBtn = el(
    'button',
    { class: 'asisten-btn asisten-btn--quiet', type: 'button', onclick: () => closeCompose() },
    'Batal'
  );
  const composeSubmitBtn = el(
    'button',
    { class: 'asisten-btn asisten-btn--primary', type: 'button', onclick: () => submitCompose() },
    'Kirim'
  );

  const composeSheet = el(
    'div',
    { class: 'asisten-compose', hidden: true, role: 'group', 'aria-label': 'Formulir laporan' },
    el('div', { class: 'asisten-compose__head' }, composeTitle, composeSub),
    el(
      'label',
      { class: 'asisten-compose__field' },
      el('span', { class: 'asisten-compose__label', text: 'Pesan' }),
      descInput
    ),
    emailField,
    composeHint,
    imgHost,
    pickError,
    formError,
    el('div', { class: 'asisten-compose__actions' }, composeSubmitBtn, composeCancelBtn)
  );

  const input = el('textarea', {
    class: 'asisten-input',
    rows: '1',
    maxlength: String(MAX_TEXT),
    placeholder: 'Tulis pesan…',
    'aria-label': `Tulis pesan untuk ${appName}`,
    enterkeyhint: 'send',
    autocomplete: 'off',
  });

  const sendBtn = el(
    'button',
    { class: 'asisten-send', type: 'button', 'aria-label': 'Kirim pesan', title: 'Kirim', onclick: () => submit() },
    svg(ICONS.send, 20)
  );

  const bugBtn = el(
    'button',
    { class: 'asisten-action', type: 'button', onclick: () => openCompose('bug') },
    svg(ICONS.bug, 16),
    el('span', { text: 'Lapor Bug' })
  );
  const featureBtn = el(
    'button',
    { class: 'asisten-action', type: 'button', onclick: () => openCompose('feature') },
    svg(ICONS.spark, 16),
    el('span', { text: 'Minta Fitur' })
  );

  const actionsRow = el('div', { class: 'asisten-actions' }, bugBtn, featureBtn);

  const panel = el(
    'section',
    { class: 'asisten-panel', role: 'dialog', 'aria-modal': 'false', 'aria-labelledby': titleId, hidden: true },
    head,
    el('div', { class: 'asisten-body' }, list, composeSheet),
    actionsRow,
    el('div', { class: 'asisten-foot' }, input, sendBtn)
  );

  root.append(fab, panel);

  /* ------------------------------------------------------------ controls */

  function updateControls() {
    const hasText = input.value.trim().length > 0;
    const busy = state.loading || state.confirming;
    input.disabled = !state.enabled;
    input.placeholder = state.enabled ? 'Tulis pesan…' : `${appName} belum aktif`;
    sendBtn.disabled = !state.enabled || busy || !hasText;
    resetBtn.disabled = !state.enabled || busy;
    bugBtn.disabled = !state.enabled || busy || state.composing;
    featureBtn.disabled = !state.enabled || busy || state.composing;
    composeSubmitBtn.disabled = state.composing;
    composeCancelBtn.disabled = state.composing;
    composeSubmitBtn.textContent = state.composing ? 'Mengirim…' : 'Kirim';
    descInput.disabled = state.composing;
    emailInput.disabled = state.composing;
  }

  /**
   * Ticket buttons ("Lapor Bug" / "Minta Fitur") are only offered on a fresh
   * chat, or when the conversation already contains a ticket confirmation.
   */
  function updateTicketButtons() {
    const messages = state.messages || [];
    const hasTicket = messages.some((m) => isTicketConfirmation(m));
    const visible = messages.length === 0 || hasTicket;
    state.ticketButtonsVisible = visible;
    actionsRow.hidden = !visible;
  }

  function autoGrow() {
    input.style.height = 'auto';
    const next = Math.min(input.scrollHeight || 44, INPUT_MAX_HEIGHT);
    input.style.height = `${Math.max(44, next)}px`;
    input.style.overflowY = input.scrollHeight > INPUT_MAX_HEIGHT ? 'auto' : 'hidden';
  }

  input.addEventListener('input', () => {
    autoGrow();
    updateControls();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });

  function scrollToBottom() {
    requestAnimationFrame(() => {
      list.scrollTop = list.scrollHeight;
    });
  }

  /* ---------------------------------------------------------- compose */

  function openCompose(type) {
    if (!state.enabled || state.loading || state.confirming || state.composing) return;
    const meta = COMPOSE_TITLES[type] || COMPOSE_TITLES.bug;
    state.composeType = type === 'feature' ? 'feature' : 'bug';
    composeTitle.textContent = meta.title;
    composeSub.textContent = meta.sub;
    // Email is only asked when the session has no email; otherwise the server
    // uses the session email silently.
    emailField.hidden = Boolean(sessionEmail);
    emailInput.value = sessionEmail || '';
    descInput.value = '';
    formError.textContent = '';
    pickError.textContent = '';
    clearImages();
    list.hidden = true;
    composeSheet.hidden = false;
    updateControls();
    setTimeout(() => {
      if (state.composeType && !descInput.disabled) {
        try {
          descInput.focus({ preventScroll: true });
        } catch {
          descInput.focus();
        }
      }
    }, 40);
  }

  function closeCompose() {
    if (state.composing) return;
    state.composeType = null;
    composeSheet.hidden = true;
    list.hidden = false;
    formError.textContent = '';
    pickError.textContent = '';
    clearImages();
    updateControls();
    scrollToBottom();
  }

  function composeEmail() {
    if (sessionEmail) return sessionEmail;
    return emailInput.value.trim();
  }

  async function submitCompose() {
    if (state.composing) return;
    formError.textContent = '';
    pickError.textContent = '';
    const type = state.composeType === 'feature' ? 'feature' : 'bug';
    const description = descInput.value.trim();
    const email = composeEmail();
    const files = imageItems.map((x) => x.file);

    if (!sessionEmail) {
      if (!email) {
        formError.textContent = 'Email wajib diisi.';
        emailInput.focus();
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        formError.textContent = 'Format email tidak valid.';
        emailInput.focus();
        return;
      }
    }
    if (description.length < 5) {
      formError.textContent = 'Pesan minimal 5 karakter.';
      descInput.focus();
      return;
    }
    if (description.length > 4000) {
      formError.textContent = 'Pesan maksimal 4000 karakter.';
      descInput.focus();
      return;
    }

    state.composing = true;
    updateControls();
    try {
      const form = new FormData();
      form.set('type', type);
      form.set('description', description);
      form.set('page_url', `${window.location.pathname}${window.location.hash}`);
      if (!sessionEmail) form.set('email', email);
      for (const file of files) form.append('images', file);
      const res = await request('api/tickets', { method: 'POST', body: form, isForm: true });
      const usedEmail = (res && res.ticket && res.ticket.reporter_email) || email || sessionEmail;
      const usedStatus = res && res.ticket ? res.ticket.status : null;
      const wording = ticketConfirmationWording(type, usedEmail, usedStatus);
      state.composing = false;
      state.composeType = null;
      composeSheet.hidden = true;
      list.hidden = false;
      descInput.value = '';
      clearImages();
      formError.textContent = '';
      appendLocalAssistant(wording, { ticket: true });
      toast(type === 'bug' ? 'Laporan bug terkirim.' : 'Usulan fitur terkirim.');
      updateControls();
      updateTicketButtons();
      if (!state.sessionId) syncSessionId();
    } catch (err) {
      state.composing = false;
      updateControls();
      if (err && err.status === 401) return;
      formError.textContent = (err && err.message) || 'Gagal mengirim laporan. Periksa koneksi Anda.';
    }
  }

  /* -------------------------------------------------------------- rendering */

  function messageRow(msg) {
    const kind = msg.role === 'user' ? 'user' : msg.role === 'system' ? 'system' : 'assistant';
    const bubble = el('div', { class: 'asisten-bubble', text: msg.content || '' });
    const stack = el('div', { class: 'asisten-msg' }, bubble);
    if (isTicketConfirmation(msg)) stack.classList.add('asisten-msg--ticket');
    if (kind !== 'user' && msg.action_summary && !String(msg.content || '').includes(String(msg.action_summary))) {
      stack.appendChild(
        el('span', { class: 'asisten-chip' }, svg(ICONS.check, 13), el('span', { text: String(msg.action_summary) }))
      );
    }
    return el('div', { class: `asisten-row asisten-row--${kind}` }, stack);
  }

  function typingRow() {
    return el(
      'div',
      { class: 'asisten-row asisten-row--assistant asisten-typing-row', role: 'status' },
      el('span', { class: 'sr-only', text: 'Asisten sedang mengetik…' }),
      el('div', { class: 'asisten-typing', 'aria-hidden': 'true' }, el('span', {}), el('span', {}), el('span', {}))
    );
  }

  function disabledNotice() {
    return el(
      'div',
      { class: 'asisten-notice', role: 'status' },
      el('p', { class: 'asisten-notice__title', text: 'Asisten AI belum diaktifkan oleh admin.' }),
      el('p', {
        class: 'asisten-notice__sub',
        text: 'Fitur ini akan tersedia setelah admin mengaktifkan pengaturan AI.',
      })
    );
  }

  function emptyState() {
    const greeting = firstName
      ? `Halo, ${firstName}! Ada yang bisa saya bantu? Pilih salah satu atau tulis pertanyaan Anda.`
      : 'Halo! Ada yang bisa saya bantu? Pilih salah satu atau tulis pertanyaan Anda.';
    const chips = el('div', { class: 'asisten-suggest' });
    for (const label of suggestionsFor(role)) {
      chips.appendChild(
        el(
          'button',
          {
            class: 'asisten-suggest__chip',
            type: 'button',
            onclick: () => {
              if (!state.enabled || state.loading || state.confirming || state.composing) return;
              input.value = label;
              autoGrow();
              submit();
            },
          },
          el('span', { text: label })
        )
      );
    }
    return el('div', { class: 'asisten-empty' }, el('p', { class: 'asisten-empty__text', text: greeting }), chips);
  }

  function pendingCard(pending) {
    const yes = el(
      'button',
      { class: 'asisten-btn asisten-btn--primary', type: 'button', onclick: () => decide(true) },
      'Ya, lanjutkan'
    );
    const no = el(
      'button',
      { class: 'asisten-btn asisten-btn--quiet', type: 'button', onclick: () => decide(false) },
      'Batal'
    );
    state.pendingButtons = { yes, no };
    const details = el(
      'details',
      { class: 'asisten-pending__details' },
      el('summary', { text: 'Lihat detail' }),
      el('pre', { text: `${pending.tool || 'aksi'}\n${prettyArgs(pending.args)}` })
    );
    return el(
      'div',
      { class: 'asisten-pending', role: 'group', 'aria-label': 'Perlu konfirmasi' },
      el('p', { class: 'asisten-pending__title', text: 'Perlu konfirmasi' }),
      el('p', {
        class: 'asisten-pending__summary',
        text: pending.summary || 'Aksi ini akan dijalankan setelah Anda konfirmasi.',
      }),
      details,
      el('div', { class: 'asisten-pending__actions' }, yes, no)
    );
  }

  function renderList() {
    list.replaceChildren();
    state.pendingButtons = null;
    updateTicketButtons();

    if (!state.enabled) {
      list.appendChild(disabledNotice());
      updateControls();
      return;
    }

    if (!state.messages.length) {
      list.appendChild(emptyState());
    } else {
      for (const msg of state.messages) list.appendChild(messageRow(msg));
    }

    // Subtle result chip when the summary is not already in the reply.
    const ar = state.lastActionResult;
    if (ar && ar.summary) {
      const summary = String(ar.summary);
      const last = state.messages[state.messages.length - 1];
      const already = last && last.role === 'assistant' && String(last.content || '').includes(summary);
      if (!already) {
        list.appendChild(
          el(
            'div',
            { class: 'asisten-row asisten-row--assistant' },
            el(
              'div',
              { class: 'asisten-msg' },
              el(
                'span',
                { class: `asisten-chip${ar.ok ? '' : ' asisten-chip--fail'}` },
                svg(ar.ok ? ICONS.check : ICONS.alert, 13),
                el('span', { text: summary })
              )
            )
          )
        );
      }
    }

    if (state.pending) list.appendChild(pendingCard(state.pending));
    updateControls();
  }

  function appendErrorBubble(message) {
    list.appendChild(
      el(
        'div',
        { class: 'asisten-row asisten-row--assistant asisten-row--error', role: 'alert' },
        el('div', { class: 'asisten-msg' }, el('div', { class: 'asisten-bubble', text: message }))
      )
    );
    scrollToBottom();
  }

  function appendLocalAssistant(content, extra = {}) {
    state.messages = [
      ...state.messages,
      {
        id: `local-${Date.now()}`,
        role: 'assistant',
        content,
        created_at: new Date().toISOString(),
        ...(extra && extra.ticket ? { ticket: true } : {}),
      },
    ];
    renderList();
    scrollToBottom();
  }

  /* ---------------------------------------------------------------- network */

  async function loadHistory() {
    const before = sendCounter;
    state.loading = true;
    list.replaceChildren(typingRow());
    updateControls();
    try {
      const data = await request('api/chat/session');
      if (sendCounter !== before) return; // a send raced ahead; keep its state
      state.loading = false;
      state.enabled = !(data && data.enabled === false);
      state.sessionId = data && data.session && data.session.id ? data.session.id : null;
      state.messages = Array.isArray(data && data.messages) ? data.messages : [];
      state.pending = null;
      state.lastActionResult = null;
      state.loaded = true;
      updateTicketButtons();
      renderList();
      scrollToBottom();
    } catch (err) {
      state.loading = false;
      state.loaded = true;
      if (err && err.status === 401) return;
      renderList();
      appendErrorBubble((err && err.message) || 'Gagal memuat riwayat. Periksa koneksi Anda.');
    }
  }

  async function syncSessionId() {
    try {
      const data = await request('api/chat/session');
      if (data && data.session && data.session.id) state.sessionId = data.session.id;
    } catch {
      /* non-critical: the server reuses the latest open session anyway */
    }
  }

  async function submit() {
    if (!state.enabled || state.loading || state.confirming || state.composing) return;
    const text = input.value.trim();
    if (!text) return;
    if (text.length > MAX_TEXT) {
      toast('Pesan terlalu panjang. Maksimal 4000 karakter.');
      return;
    }

    sendCounter += 1;
    const localMsg = {
      id: `local-${Date.now()}`,
      role: 'user',
      content: text,
      created_at: new Date().toISOString(),
    };
    input.value = '';
    autoGrow();
    state.messages = [...state.messages, localMsg];
    state.pending = null; // a new message supersedes any old pending card
    state.lastActionResult = null;
    state.loading = true;
    updateTicketButtons();
    renderList();
    list.appendChild(typingRow());
    updateControls();
    scrollToBottom();

    try {
      const body = state.sessionId ? { session_id: state.sessionId, text } : { text };
      const data = await request('api/chat/message', { method: 'POST', body });
      state.loading = false;
      if (data && Array.isArray(data.messages) && data.messages.length) {
        state.messages = data.messages;
      } else if (data && typeof data.reply === 'string') {
        state.messages = [
          ...state.messages,
          { id: `local-${Date.now()}`, role: 'assistant', content: data.reply, created_at: new Date().toISOString() },
        ];
      }
      state.pending = data && data.pending_action ? data.pending_action : null;
      state.lastActionResult = data && data.action_result ? data.action_result : null;
      renderList();
      scrollToBottom();
      if (!state.sessionId) syncSessionId();
    } catch (err) {
      state.loading = false;
      // Drop the optimistic bubble and put the text back so retry is one tap.
      state.messages = state.messages.filter((m) => m !== localMsg);
      if (!input.value) input.value = text;
      autoGrow();
      renderList();
      if (err && err.status === 401) return;
      const message = (err && err.message) || 'Koneksi bermasalah. Periksa internet Anda.';
      appendErrorBubble(message);
      toast(message);
    }
  }

  function setPendingButtonsDisabled(disabled) {
    const buttons = state.pendingButtons;
    if (!buttons) return;
    buttons.yes.disabled = disabled;
    buttons.no.disabled = disabled;
  }

  async function decide(confirm) {
    const pending = state.pending;
    if (!pending || state.confirming) return;
    state.confirming = true;
    setPendingButtonsDisabled(true);
    updateControls();

    try {
      const data = await request('api/chat/confirm', {
        method: 'POST',
        body: { pending_action_id: pending.id, confirm: Boolean(confirm) },
      });
      state.pending = null;
      state.confirming = false;

      if (data && data.cancelled) {
        appendLocalAssistant('Baik, aksi dibatalkan.');
        toast('Dibatalkan.');
        return;
      }
      if (data && Array.isArray(data.messages) && data.messages.length) {
        state.messages = data.messages;
        renderList();
        scrollToBottom();
      } else if (data) {
        const text = data.ok_result
          ? `Berhasil: ${data.summary || ''}`.trim()
          : data.error || 'Aksi gagal dijalankan.';
        appendLocalAssistant(text);
      }
      if (data && data.ok_result === false) {
        toast(data.error || 'Aksi gagal dijalankan.');
      } else if (data) {
        toast('Aksi berhasil dijalankan.');
      }
    } catch (err) {
      state.confirming = false;
      if (err && err.status === 401) return;
      const status = (err && err.status) || 0;
      const message = (err && err.message) || 'Koneksi bermasalah. Periksa internet Anda.';
      if (status === 400 || status === 403 || status === 404) {
        // Expired / already processed / permission revoked: the card is dead.
        state.pending = null;
        renderList();
        const fallback =
          status === 403
            ? 'Maaf, Anda tidak punya akses untuk itu.'
            : status === 404
              ? 'Aksi tidak ditemukan.'
              : 'Konfirmasi sudah kedaluwarsa. Silakan minta lagi.';
        appendErrorBubble(message || fallback);
        toast(message || fallback);
      } else {
        // Transient failure: keep the card so the user can try again.
        setPendingButtonsDisabled(false);
        updateControls();
        appendErrorBubble(message);
        toast(message);
      }
    }
  }

  async function resetConversation() {
    if (!state.enabled || state.loading || state.confirming || state.composing) return;
    resetBtn.disabled = true;
    try {
      await request('api/chat/session/reset', { method: 'POST', body: {} });
      state.sessionId = null;
      state.messages = [];
      state.pending = null;
      state.lastActionResult = null;
      if (state.composeType) closeCompose();
      updateTicketButtons();
      renderList();
      scrollToBottom();
      toast('Percakapan baru dimulai.');
      if (!input.disabled) input.focus({ preventScroll: true });
    } catch (err) {
      if (err && err.status === 401) return;
      toast((err && err.message) || 'Gagal memulai percakapan baru.');
    } finally {
      updateControls();
    }
  }

  /* ------------------------------------------------------------ open/close */

  function open() {
    if (state.open) return;
    state.open = true;
    panel.hidden = false;
    fab.setAttribute('aria-expanded', 'true');
    if (!state.loaded) loadHistory();
    else {
      renderList();
      scrollToBottom();
    }
    setTimeout(() => {
      if (!state.open || input.disabled) return;
      try {
        input.focus({ preventScroll: true });
      } catch {
        input.focus();
      }
    }, 60);
  }

  function close() {
    if (!state.open) return;
    if (state.composeType) closeCompose();
    state.open = false;
    panel.hidden = true;
    fab.setAttribute('aria-expanded', 'false');
    try {
      fab.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }

  function toggle() {
    if (state.open) close();
    else open();
  }

  function onKeydown(event) {
    if (event.key !== 'Escape' || !state.open) return;
    if (state.composeType) {
      closeCompose();
      return;
    }
    close();
  }
  document.addEventListener('keydown', onKeydown);

  renderImages();
  renderList();

  return {
    open,
    close,
    toggle,
    destroy() {
      document.removeEventListener('keydown', onKeydown);
      root.remove();
      instance = null;
    },
  };
}
