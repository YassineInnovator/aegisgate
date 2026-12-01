# @aegisgate/gateway: SPEC

## Phase 1: Provider interface + Ollama adapter (AEG-6, AEG-7)

**Goal:** every part of AegisGate talks to any AI model, local or cloud, through ONE interface. Adding a provider = adding an adapter; nothing else changes.

### In scope
- A `Provider` interface: `name`, `model`, `location` ("local" | "cloud"), `chat(request)`.
- AegisGate's own request/response format (`ChatRequest`, `ChatResponse`): no SDK type leaks out of an adapter.
- `OllamaProvider`: talks to local Ollama through its Anthropic-compatible `/v1/messages` API.
- `ProviderError`: one error type for every provider, with a `kind` and `retryable`.

### Out of scope (later phases)
Streaming (Phase 5) · tools (Phase 4) · cloud adapters, router, privacy lock, fallback (Phase 2).

### Acceptance criteria
| ID | Rule |
|---|---|
| AC1 | Every provider implements `Provider`. |
| AC2 | `OllamaProvider.location` is `"local"`: the privacy lock relies on this field. |
| AC3 | `chat()` sends `model`, `max_tokens`, `messages`, and `system` only when given. |
| AC4 | `chat()` returns the text (all text blocks joined), a normalized `stopReason`, usage (input, output, cached), provider, model and latencyMs. |
| AC5 | Stop reasons other than `end_turn`, `max_tokens` and `tool_use` become `"other"`. |
| AC6 | One call per `chat()`: no hidden retries (`maxRetries: 0`). Retries and fallback belong to the router. |
| AC7 | Every failure is thrown as a `ProviderError` (mapping below). |
| AC8 | Unit tests run without Ollama (a fake client is injected); a manual smoke script checks the real Ollama. |

### Error mapping (AC7)
| SDK error | kind | retryable | The router will... |
|---|---|---|---|
| Connection timeout | `timeout` | yes | try the next provider |
| Connection error | `unreachable` | yes | try the next provider |
| 429 | `rate_limited` | yes | try the next provider |
| 5xx | `server` | yes | try the next provider |
| 401 / 403 | `auth` | no | stop and alert |
| Other 4xx (400, 404, 422) | `bad_request` | no | stop: the request itself is wrong |
| Anything else | `unknown` | no | stop |