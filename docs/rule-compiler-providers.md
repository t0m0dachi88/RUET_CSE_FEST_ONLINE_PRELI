# Rule Compiler LLM Providers

The rule compiler uses an OpenAI-compatible chat-completions interface with this provider order:

1. **Groq (primary)** — `GROQ_API_KEY`, `GROQ_MODEL`, `GROQ_BASE_URL`.
2. **OpenRouter (backup)** — `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL`.

Groq is attempted first. If its request fails (HTTP error, network error, timeout, or invalid JSON response), the compiler attempts OpenRouter. If Groq returns parseable JSON that fails local AST validation, the compiler makes one correction attempt using the other configured provider when available. All returned ASTs are validated locally before they can be activated.

No provider is called during `evaluateRules`; LLM calls occur only while compiling a ruleset on `SESSION_START` or `RULES_UPDATE`. The compiler keeps the existing overall compilation deadline (default 4500 ms), bounded concurrency, and versioned semantic AST cache.

## Environment

```dotenv
GROQ_API_KEY=your_groq_api_key
GROQ_MODEL=openai/gpt-oss-120b
GROQ_BASE_URL=https://api.groq.com/openai/v1/chat/completions

OPENROUTER_API_KEY=your_openrouter_api_key
OPENROUTER_MODEL=openai/gpt-oss-120b
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1/chat/completions
OPENROUTER_SITE_URL=https://your-deployed-service.example
OPENROUTER_APP_NAME=Night Watch
```

Set both API keys in the hosting provider's secret/environment settings. Never commit `.env` or API keys. `OPENROUTER_SITE_URL` is optional and is sent as the `HTTP-Referer` header; `OPENROUTER_APP_NAME` is sent as `X-Title`.

## Response format and validation

Both providers receive `response_format: { "type": "json_object" }` for broad OpenAI-compatible JSON-mode support. The system prompt supplies the expected AST contract. The application then performs strict local validation of condition shape, allowed facts, operators, integer types, decisions, reasons, freeze and stop flags. Provider output is never trusted directly.

If all configured providers fail, compilation returns the official `COMPILATION_FAILED` result. The existing small local fallback parser remains available only when no provider key is configured; it is not a substitute for general hidden-rule language coverage.

## Verification

`tests/rules/provider-failover.test.js` verifies Groq-first ordering, OpenRouter failover, primary success without backup invocation, and absence of secrets in compiled metadata. These tests mock HTTP responses; they do not verify live provider credentials or model quality.

## Default model choice

The default model is `openai/gpt-oss-120b` on both providers. Groq's current model catalogue lists this as a production model with JSON mode support. The previous default `llama-3.3-70b-versatile` was deprecated for developer-tier use with shutdown on 16 August 2026, so it must not be used as the default for this December 2026 deployment.
