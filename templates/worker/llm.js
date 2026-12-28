// LLM client + SSRF guard for the in-app assistant and the AI fixer settings.
//
// Two providers are supported:
//   workers_ai        — Cloudflare Workers AI binding (env.AI)
//   openai_compatible — any OpenAI-style /chat/completions endpoint
//
// Security: outbound URLs are validated by assertSafeOutboundUrl() before any
// request leaves the Worker. Only https is allowed, and loopback, private,
// link-local, CGNAT, multicast/reserved addresses are rejected. Hostnames are
// resolved with DNS-over-HTTPS (Cloudflare) and every returned address is
// checked; the resolver is injectable for offline tests.
//
// Expected helper modules in your Worker (adjust imports to your layout):
//   ./db.js       -> all(db, sql, ...params)
//   ./validate.js -> ValidationError

import { all } from './db.js';
import { ValidationError } from './validate.js';

export const DEFAULT_LLM_PROVIDER = 'workers_ai';
export const DEFAULT_LLM_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
export const DEFAULT_LLM_MAX_STEPS = 40;

// Reasoning level (low | medium | high | max). Stored in platform_settings as
// `llm_reasoning_level` and forwarded to the provider as `reasoning_effort`
// when supported; providers that reject the field are retried without it.
export const REASONING_LEVELS = Object.freeze(['low', 'medium', 'high', 'max']);
export const DEFAULT_REASONING_LEVEL = 'medium';

const REASONING_EFFORT_MAP = Object.freeze({
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'high',
});

/** Returns a valid reasoning level, falling back to the default. */
export function normalizeReasoningLevel(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return REASONING_LEVELS.includes(text) ? text : DEFAULT_REASONING_LEVEL;
}

/** Strict validation for API input: only low|medium|high|max accepted. */
export function validateReasoningLevel(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!REASONING_LEVELS.includes(text)) {
    throw new ValidationError('Level reasoning harus salah satu dari: low, medium, high, max.');
  }
  return text;
}

export function reasoningEffortFor(level) {
  return REASONING_EFFORT_MAP[normalizeReasoningLevel(level)];
}

const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const DNS_CACHE = new Map();
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '0.0.0.0',
  'metadata.google.internal',
]);

const BLOCKED_SUFFIXES = ['.local', '.localhost', '.internal'];

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

/**
 * True when `ip` is a loopback/private/reserved IPv4 or IPv6 literal.
 * IPv4-mapped IPv6 (::ffff:a.b.c.d) is unwrapped and checked as IPv4.
 */
export function isPrivateIp(ip) {
  if (typeof ip !== 'string') return true;
  let value = ip.trim().toLowerCase();
  if (!value) return true;
  // Strip brackets from [::1] form.
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  // Strip zone id (fe80::1%eth0).
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  if (value.includes(':')) {
    // IPv4-mapped IPv6: ::ffff:127.0.0.1 or ::ffff:7f00:1
    const mapped = value.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateIp(mapped[1]);
    const mappedHex = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return isPrivateIp(dotted);
    }
    // Normalize IPv6: loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10),
    // multicast (ff00::/8).
    if (value === '::1' || value === '::') return true;
    const first = value.split(':')[0];
    const firstInt = first ? parseInt(first, 16) : 0;
    if (Number.isNaN(firstInt)) return true;
    if ((firstInt & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((firstInt & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((firstInt & 0xff00) === 0xff00) return true; // ff00::/8
    // Public IPv6 (e.g. 2606:4700::) is allowed.
    return false;
  }

  const octets = parseIpv4(value);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function isIpLiteral(host) {
  if (!host) return false;
  if (host.includes(':')) return true;
  return parseIpv4(host) !== null;
}

async function defaultResolve(host) {
  const cached = DNS_CACHE.get(host);
  if (cached && cached.expires > Date.now()) return cached.addresses;
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=A`;
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new ValidationError('Gagal memverifikasi alamat server LLM.');
  }
  const payload = await response.json().catch(() => null);
  const addresses = Array.isArray(payload?.Answer)
    ? payload.Answer.filter((a) => a?.type === 1 || a?.type === 28)
        .map((a) => String(a.data || ''))
        .filter(Boolean)
    : [];
  if (addresses.length === 0) {
    throw new ValidationError('Host server LLM tidak dapat diresolusi.');
  }
  DNS_CACHE.set(host, { addresses, expires: Date.now() + DNS_CACHE_TTL_MS });
  return addresses;
}

/**
 * Validates an outbound LLM URL and throws ValidationError when it is unsafe.
 * @param {string} urlString
 * @param {{resolve?: (host:string)=>Promise<string[]>}} [options]
 * @returns {Promise<URL>}
 */
export async function assertSafeOutboundUrl(urlString, options = {}) {
  if (typeof urlString !== 'string' || urlString.trim() === '') {
    throw new ValidationError('URL server LLM wajib diisi.');
  }
  let url;
  try {
    url = new URL(urlString.trim());
  } catch {
    throw new ValidationError('Format URL server LLM tidak valid.');
  }
  if (url.protocol !== 'https:') {
    throw new ValidationError('URL server LLM harus menggunakan https.');
  }
  if (url.username || url.password) {
    throw new ValidationError('URL server LLM tidak boleh berisi kredensial.');
  }
  const host = url.hostname.toLowerCase();
  if (!host) throw new ValidationError('Host server LLM tidak valid.');
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new ValidationError('Alamat server LLM tidak diizinkan.');
  }
  if (isIpLiteral(host)) {
    if (isPrivateIp(host)) throw new ValidationError('Alamat server LLM tidak diizinkan.');
    return url;
  }
  const resolve = typeof options.resolve === 'function' ? options.resolve : defaultResolve;
  let addresses;
  try {
    addresses = await resolve(host);
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    throw new ValidationError('Gagal memverifikasi alamat server LLM.');
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new ValidationError('Host server LLM tidak dapat diresolusi.');
  }
  for (const address of addresses) {
    if (isPrivateIp(String(address))) {
      throw new ValidationError('Alamat server LLM tidak diizinkan.');
    }
  }
  return url;
}

/** Reads LLM settings from platform_settings with defaults. */
export async function getLlmConfig(env) {
  const db = env?.DB;
  const settings = {};
  if (db) {
    try {
      const rows = await all(db, "SELECT key, value FROM platform_settings WHERE key LIKE 'llm_%'");
      for (const row of rows) settings[row.key] = row.value;
    } catch {
      /* table may not exist yet */
    }
  }
  const maxSteps = Number.parseInt(settings.llm_max_steps ?? '', 10);
  return {
    provider: settings.llm_provider || DEFAULT_LLM_PROVIDER,
    base_url: settings.llm_base_url || '',
    model: settings.llm_model || DEFAULT_LLM_MODEL,
    api_key: settings.llm_api_key || '',
    max_steps: Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_LLM_MAX_STEPS,
    reasoning_level: normalizeReasoningLevel(settings.llm_reasoning_level),
  };
}

function joinContentParts(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

function stripThinkingTags(text) {
  return String(text ?? '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^[\s\S]*?<\/think(?:ing)?>/i, '');
}

/** Reads finish_reason from an OpenAI-compatible payload (may be null). */
function extractFinishReason(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const reason = payload.choices?.[0]?.finish_reason;
  return typeof reason === 'string' ? reason : null;
}

/**
 * Normalizes assistant text across the response shapes used by Workers AI
 * (llama chat completions, OpenAI Responses-style output for gpt-oss/glm) and
 * OpenAI-compatible /chat/completions.
 */
export function extractContent(result, depth = 0) {
  if (result === null || result === undefined || depth > 3) return '';
  if (typeof result === 'string') return result;
  if (typeof result.response === 'string') return result.response;
  if (result.response && typeof result.response === 'object') {
    const nested = extractContent(result.response, depth + 1);
    if (nested) return nested;
  }
  if (result.result && typeof result.result === 'object') {
    const nested = extractContent(result.result, depth + 1);
    if (nested) return nested;
  }
  if (typeof result.output_text === 'string') return result.output_text;
  if (Array.isArray(result.choices) && result.choices[0]) {
    const choice = result.choices[0];
    const content = joinContentParts(choice.message?.content);
    if (content) return content;
    // Reasoning models often return the answer in `reasoning_content` /
    // `reasoning` with an empty `content`.
    const reasoning = joinContentParts(
      choice.message?.reasoning_content ?? choice.message?.reasoning ?? ''
    );
    const cleaned = stripThinkingTags(reasoning).trim();
    if (cleaned) return cleaned;
    if (typeof choice.text === 'string') return choice.text;
  }
  // OpenAI Responses API shape: { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
  if (Array.isArray(result.output)) {
    const parts = [];
    for (const item of result.output) {
      if (!item || typeof item !== 'object') continue;
      if (item.type && item.type !== 'message' && item.type !== 'output_text') continue;
      if (typeof item.text === 'string') parts.push(item.text);
      const content = joinContentParts(item.content);
      if (content) parts.push(content);
    }
    if (parts.length > 0) return parts.join('');
  }
  return '';
}

/**
 * Runs a chat completion and returns the assistant text.
 * Throws ValidationError on configuration/transport errors.
 */
export async function callLlm(env, {
  messages,
  temperature = 0.2,
  max_tokens = 512,
  json = false,
  timeoutMs = 25000,
} = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ValidationError('Pesan LLM tidak boleh kosong.');
  }
  const config = await getLlmConfig(env);

  const reasoningEffort = reasoningEffortFor(config.reasoning_level);

  if (config.provider === 'workers_ai') {
    const AI = env?.AI;
    if (!AI || typeof AI.run !== 'function') {
      throw new ValidationError('Binding Workers AI belum tersedia.');
    }
    const baseInput = { messages, max_tokens, temperature };
    let result;
    try {
      result = await AI.run(config.model, { ...baseInput, reasoning_effort: reasoningEffort });
    } catch {
      // Some models/bindings reject reasoning_effort — retry without it.
      try {
        result = await AI.run(config.model, baseInput);
      } catch (retryError) {
        throw new ValidationError(`Gagal memanggil Workers AI: ${String(retryError?.message || retryError)}`);
      }
    }
    const content = extractContent(result);
    if (!content) throw new ValidationError('Respons LLM kosong.');
    return content;
  }

  if (config.provider === 'openai_compatible') {
    if (!config.base_url) {
      throw new ValidationError('Base URL server LLM belum diatur.');
    }
    if (!config.model) {
      throw new ValidationError('Model LLM belum diatur.');
    }
    await assertSafeOutboundUrl(config.base_url);
    const endpoint = `${config.base_url.replace(/\/+$/, '')}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (config.api_key) headers.Authorization = `Bearer ${config.api_key}`;
    let body = {
      model: config.model,
      messages,
      temperature,
      max_tokens,
      reasoning_effort: reasoningEffort,
    };
    if (json) {
      body.response_format = { type: 'json_object' };
    }

    /** POSTs `payload`; on 400 strips reasoning_effort / response_format and retries. */
    async function postOnce(payload) {
      let current = { ...payload };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let response;
        try {
          response = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(current),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          throw new ValidationError(`Gagal menghubungi server LLM: ${String(error?.message || error)}`);
        }
        if (response.status === 400 && ('reasoning_effort' in current || 'response_format' in current)) {
          const retryBody = { ...current };
          if ('reasoning_effort' in retryBody) delete retryBody.reasoning_effort;
          else delete retryBody.response_format;
          current = retryBody;
          continue;
        }
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw new ValidationError(
            `Server LLM mengembalikan status ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`
          );
        }
        const payloadOut = await response.json().catch(() => null);
        return {
          content: extractContent(payloadOut),
          finishReason: extractFinishReason(payloadOut),
          payload: payloadOut,
        };
      }
      throw new ValidationError('Server LLM menolak permintaan (status 400).');
    }

    let { content, finishReason } = await postOnce(body);

    // Reasoning models can spend the whole max_tokens budget on reasoning and
    // return empty content with finish_reason=length. Retry once with a larger
    // budget (capped at 16384, matching the proxy limit).
    if (!content && (finishReason === 'length' || finishReason === null || finishReason === '')) {
      const bigger = Math.min(16384, Math.max(max_tokens * 2, 4096));
      if (bigger > max_tokens) {
        body = { ...body, max_tokens: bigger };
        ({ content, finishReason } = await postOnce(body));
      }
    }

    if (!content) {
      throw new ValidationError(
        `Respons LLM kosong${finishReason ? ` (finish_reason=${finishReason})` : ''}.`
      );
    }
    return content;
  }

  throw new ValidationError('Provider LLM tidak dikenal.');
}
