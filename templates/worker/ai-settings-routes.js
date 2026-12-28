// Admin platform settings for the AI agent + AI fixer — reference Hono routes.
//
// Mount at /api/platform (same router as your ticket admin routes).
//   GET  /api/platform/settings/ai      -> current AI settings (never raw keys)
//   PUT  /api/platform/settings/ai      -> update AI settings
//   POST /api/platform/settings/ai/test -> test the configured LLM provider
//
// Settings live in `platform_settings`:
//   ai_fixer_enabled  'true' | 'false'   master switch for automatic fixing
//   github_repo       'owner/repo'       repo the fixer dispatches to
//   github_branch     'main'             branch the fixer pushes to
//   ai_max_attempts   '3'                failed attempts before escalation
//   ai_notify_email   'true' | 'false'   send status emails
//   llm_provider      'workers_ai' | 'openai_compatible'
//   llm_base_url      https URL          (openai_compatible only)
//   llm_model         model id
//   llm_api_key       provider key       (write-only: never returned to clients)
//   llm_max_steps     '40'               max LLM turns per fixer run
//   llm_reasoning_level 'medium'         'low' | 'medium' | 'high' | 'max' (max -> provider 'high')
//
// The fixer token status is read from the Worker secret env.FIXER_TOKEN and is
// reported as a boolean only (set / not set).
//
// Expected helpers in your Worker (adjust imports to your layout):
//   ./db.js             -> all, run
//   ./llm.js            -> assertSafeOutboundUrl, callLlm, getLlmConfig
//   ./validate.js       -> readJson, ValidationError

import { Hono } from 'hono';

import { all, run } from './db.js';
import {
  assertSafeOutboundUrl,
  callLlm,
  getLlmConfig,
  REASONING_LEVELS,
  validateReasoningLevel,
} from './llm.js';
import { readJson, ValidationError } from './validate.js';

export const aiSettingsRouter = new Hono();

function nowIso() {
  return new Date().toISOString();
}

function maskApiKey(key) {
  const value = String(key || '');
  if (!value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 3)}••••${value.slice(-4)}`;
}

async function readSettings(db) {
  const rows = await all(
    db,
    `SELECT key, value FROM platform_settings
      WHERE key LIKE 'llm_%' OR key LIKE 'ai_%' OR key IN ('github_repo', 'github_branch')`
  );
  const out = {};
  for (const row of rows) out[row.key] = row.value;
  return out;
}

async function upsertSetting(db, key, value, updatedBy, now) {
  await run(
    db,
    `INSERT INTO platform_settings (key, value, updated_at, updated_by)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                    updated_at = excluded.updated_at,
                                    updated_by = excluded.updated_by`,
    key,
    value,
    now,
    updatedBy
  );
}

function boolSetting(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}

async function publicAiSettings(env) {
  const db = env.DB;
  const settings = await readSettings(db);
  const llm = await getLlmConfig(env);
  const maxAttempts = Number.parseInt(settings.ai_max_attempts ?? '', 10);
  return {
    ai_fixer_enabled: boolSetting(settings.ai_fixer_enabled, true),
    github_repo: settings.github_repo || env.GITHUB_REPO || '',
    github_branch: settings.github_branch || env.GITHUB_BRANCH || 'main',
    ai_max_attempts: Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3,
    ai_notify_email: boolSetting(settings.ai_notify_email, true),
    llm_provider: llm.provider,
    llm_base_url: llm.base_url || '',
    llm_model: llm.model,
    llm_api_key_set: Boolean(llm.api_key),
    llm_api_key_masked: maskApiKey(llm.api_key),
    llm_max_steps: llm.max_steps,
    llm_reasoning_level: llm.reasoning_level,
    llm_reasoning_levels: [...REASONING_LEVELS],
    // Secret status only — the value itself is never exposed.
    fixer_token_set: Boolean(env.FIXER_TOKEN),
    github_token_set: Boolean(env.GITHUB_TOKEN),
  };
}

// GET /api/platform/settings/ai
aiSettingsRouter.get('/settings/ai', async (c) => {
  return c.json({ ok: true, settings: await publicAiSettings(c.env) });
});

// PUT /api/platform/settings/ai
aiSettingsRouter.put('/settings/ai', async (c) => {
  const admin = c.get('platformAdmin') || { email: 'admin' };
  const db = c.env.DB;
  const body = await readJson(c.req.raw);
  const now = nowIso();

  // --- AI fixer switches ---
  if (body.ai_fixer_enabled !== undefined) {
    await upsertSetting(db, 'ai_fixer_enabled', String(Boolean(body.ai_fixer_enabled)), admin.email, now);
  }
  if (body.ai_notify_email !== undefined) {
    await upsertSetting(db, 'ai_notify_email', String(Boolean(body.ai_notify_email)), admin.email, now);
  }
  if (typeof body.github_repo === 'string') {
    const repo = body.github_repo.trim();
    if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw new ValidationError('github_repo harus berformat owner/repo.');
    }
    await upsertSetting(db, 'github_repo', repo, admin.email, now);
  }
  if (typeof body.github_branch === 'string') {
    const branch = body.github_branch.trim();
    if (branch && !/^[A-Za-z0-9._\/-]+$/.test(branch)) {
      throw new ValidationError('github_branch tidak valid.');
    }
    await upsertSetting(db, 'github_branch', branch || 'main', admin.email, now);
  }
  if (body.ai_max_attempts !== undefined && body.ai_max_attempts !== null && body.ai_max_attempts !== '') {
    const parsed = Number(body.ai_max_attempts);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      throw new ValidationError('ai_max_attempts harus berupa angka 1–10.');
    }
    await upsertSetting(db, 'ai_max_attempts', String(parsed), admin.email, now);
  }

  // --- LLM reasoning level (accepted with or without a provider update) ---
  if (body.llm_reasoning_level !== undefined && body.llm_reasoning_level !== null && body.llm_reasoning_level !== '') {
    const level = validateReasoningLevel(body.llm_reasoning_level);
    await upsertSetting(db, 'llm_reasoning_level', level, admin.email, now);
  }

  // --- LLM provider ---
  if (body.llm_provider !== undefined) {
    const provider = String(body.llm_provider ?? '').trim();
    if (provider !== 'workers_ai' && provider !== 'openai_compatible') {
      throw new ValidationError('Provider LLM tidak valid.');
    }
    const existing = await getLlmConfig(c.env);
    let baseUrl = typeof body.llm_base_url === 'string' ? body.llm_base_url.trim() : existing.base_url;
    let model = typeof body.llm_model === 'string' ? body.llm_model.trim() : existing.model;
    let maxSteps = existing.max_steps;
    if (body.llm_max_steps !== undefined && body.llm_max_steps !== null && body.llm_max_steps !== '') {
      const parsed = Number(body.llm_max_steps);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
        throw new ValidationError('llm_max_steps harus berupa angka 1–100.');
      }
      maxSteps = parsed;
    }
    if (provider === 'openai_compatible') {
      if (!baseUrl) throw new ValidationError('Base URL server LLM wajib diisi.');
      await assertSafeOutboundUrl(baseUrl);
      if (!model) throw new ValidationError('Model LLM wajib diisi.');
    } else if (!model) {
      model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
    }
    await upsertSetting(db, 'llm_provider', provider, admin.email, now);
    await upsertSetting(db, 'llm_base_url', baseUrl || '', admin.email, now);
    await upsertSetting(db, 'llm_model', model, admin.email, now);
    await upsertSetting(db, 'llm_max_steps', String(maxSteps), admin.email, now);
    if (typeof body.llm_api_key === 'string' && body.llm_api_key.trim() !== '') {
      await upsertSetting(db, 'llm_api_key', body.llm_api_key.trim(), admin.email, now);
    }
  }

  return c.json({ ok: true, settings: await publicAiSettings(c.env) });
});

// POST /api/platform/settings/ai/test — test the configured LLM provider
aiSettingsRouter.post('/settings/ai/test', async (c) => {
  let body = {};
  try {
    body = await readJson(c.req.raw);
  } catch {
    body = {};
  }
  let maxTokens = 256;
  if (body.max_tokens !== undefined && body.max_tokens !== null) {
    const parsed = Number(body.max_tokens);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 2048) maxTokens = parsed;
  }
  try {
    const reply = await callLlm(c.env, {
      messages: [{ role: 'user', content: 'Balas: OK' }],
      max_tokens: maxTokens,
      temperature: 0,
      timeoutMs: 30000,
    });
    return c.json({ ok: true, reply });
  } catch (error) {
    return c.json({ ok: false, error: String(error?.message || error) }, 400);
  }
});
