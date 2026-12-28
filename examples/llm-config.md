# LLM configuration

The fixer never holds an LLM API key. The GitHub Actions runner asks the app's
Worker for completions through `POST /api/fixer/llm`, and the Worker calls the
provider configured in `platform_settings` (admin panel → Pengaturan AI / AI
Settings). The provider key stays in the database or Worker secret.

## Provider options

### 1. Cloudflare Workers AI (`provider = "workers_ai"`)

- Uses the `AI` binding in `wrangler.toml`:
  ```toml
  [ai]
  binding = "AI"
  ```
- No API key stored in the database. Billing is on the Cloudflare account.
- Default model: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (24k context).
- Good for: low setup, no external account. Context window is small, so the
  runner's `contextPlanFor()` trims file reads (~12KB per file) automatically.
- Larger-context options: `@cf/openai/gpt-oss-120b`, `@cf/zai-org/glm-5.3`,
  `@cf/meta/llama-4-scout-17b-16e-instruct` (128k+).

### 2. OpenAI-compatible (`provider = "openai_compatible"`)

- Any endpoint exposing `POST {base_url}/chat/completions`.
- `base_url` must be **https** and must not resolve to a private/loopback/
  link-local/CGNAT address (the Worker checks with DNS-over-HTTPS and rejects
  unsafe URLs before any request leaves the Worker).
- Examples:
  - `https://api.openai.com/v1` — model `gpt-4o-mini`
  - `https://api.deepseek.com/v1` — model `deepseek-chat`
  - `https://openrouter.ai/api/v1` — model `anthropic/claude-3.5-sonnet`
  - Your own proxy/gateway, as long as it is public https.
- The API key is stored in `platform_settings.llm_api_key` and never returned
  to clients (`api_key_set` + masked value only).

## Settings keys (table `platform_settings`)

| Key | Meaning | Default |
| --- | --- | --- |
| `llm_provider` | `workers_ai` or `openai_compatible` | `workers_ai` |
| `llm_base_url` | OpenAI-compatible base URL (https) | empty |
| `llm_model` | Model id | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |
| `llm_api_key` | Provider API key (write-only from the admin UI) | empty |
| `llm_max_steps` | Max LLM turns per fixer run (1–100) | `40` |
| `llm_reasoning_level` | Reasoning effort: `low`, `medium`, `high`, `max` (`max` maps to provider `high`) | `medium` |

### Reasoning models and fallbacks

- `llm_reasoning_level` is sent as `reasoning_effort` to both Workers AI and
  OpenAI-compatible endpoints. Providers that reject the field with HTTP 400 are
  retried automatically without `reasoning_effort` (and then without
  `response_format`).
- `extractContent` accepts `message.content`, then `message.reasoning_content`,
  then `message.reasoning`, strips `<think>` tags, then falls back to
  `choice.text`.
- If the model returns empty content with `finish_reason=length` (or no finish
  reason), the call is retried once with a higher `max_tokens` (up to 16384).
- Setting a level higher than the provider supports is safe: the fallback
  retries without the unsupported field.

Other settings used by the AI agent/fixer (optional keys):

| Key | Meaning | Default |
| --- | --- | --- |
| `ai_fixer_enabled` | Master switch for automatic fixing | `true` |
| `ai_max_attempts` | Failed attempts before escalation | `3` |
| `ai_notify_email` | Email admins/reporter on status changes | `true` |
| `github_repo` | `owner/repo` to dispatch to (or Worker secret `GITHUB_REPO`) | empty |
| `github_branch` | Branch the fixer pushes to | `main` |

## Testing a provider

Admin panel → AI Settings → **Tes Koneksi** (`POST /api/platform/settings/llm/test`)
calls the configured provider with `"Balas: OK"` and returns the reply or the
error. Reasoning models (gpt-oss, glm) may need `max_tokens: 1024` for the test
to return visible content; the endpoint accepts an optional `max_tokens` body.
