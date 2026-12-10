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

## Phase 2: Cloud AI + router (spec AEG-8, build AEG-9 to AEG-12)

**Goal:** every request goes through one `Router`. It scans the request for private data, picks local or cloud, and falls back to the next provider when one fails. Private data never leaves the machine, even when the local model is down.

### The two examples it must handle
1. *"Client jean.dupont@acme.fr, IBAN FR76 3000 6000 0112 3456 7890 189, can't download invoices, error 502 since deploy v2.14."* An email and an IBAN are found, so the request is locked to Ollama. `502` and `v2.14` are not phone numbers.
2. *"Compare Redis and Memcached for our session cache, with pros and cons."* No PII and complex, so it goes to Groq; if Groq fails with a retryable error, Gemini answers. The route says `complex + groq failed (rate_limited) -> gemini`.

### In scope
- `scanPii(text)`: a local, deterministic detector for emails, IBANs, phone numbers, card numbers and a configurable list of internal terms (patterns + IBAN and Luhn checksums). No model call.
- Privacy lock: a request with any finding may only go to providers whose `location` is `"local"`.
- `classifyDifficulty(request)`: `"simple"` or `"complex"` from rules you can explain on the dashboard. No model call.
- `GroqProvider`, `GeminiProvider`: `location: "cloud"`, same `Provider` contract and `ProviderError` table as Phase 1.
- `Router`: builds the ordered list of candidates, walks it on retryable failures, and returns the answer with a `route` record (what the dashboard will show).
- An estimated cost per request, from a price table.

### Out of scope (later phases)
Streaming (5) · tools and the agent (4) · RAG context (3) · storing route records, dashboard, HTTP API (5) · an LLM-based difficulty classifier tuned with evals (6) · health checks, circuit breaker, `retry-after` scheduling · a Claude adapter (no free tier; it would be one more adapter, nothing else changes) · names, postal addresses and other PII that needs a model to detect.

### PII scanner
| ID | Rule |
|---|---|
| P1 | `scanPii(text)` returns findings `{ type: "email" \| "iban" \| "phone" \| "card" \| "internal_term", start, end }`. It never calls a model or the network. |
| P2 | The router scans everything that would be sent: the system prompt and every message, not only the last one. |
| P3 | Email: `local-part@domain.tld`. |
| P4 | IBAN: 2 letters, 2 check digits, then 11 to 30 letters or digits (at least 8 of them digits), with optional spaces between groups of 4, in upper or lower case. It is flagged even when the mod-97 checksum fails (a mistyped IBAN is still private); the finding records `checksumValid`. |
| P5 | Phone: `+` or `00`, then 9 to 15 digits (country code included), or a national number `0` + 9 digits (French and Moroccan formats), with optional spaces, dots or dashes between groups. |
| P6 | Not PII: HTTP codes (`502`), versions (`v2.14`), dates, times, short numbers. The test corpus holds both lists and includes example 1. |
| P7 | When in doubt, flag it: a false positive only keeps a request local, a false negative leaks it. |
| P8 | Findings carry types and positions, never the matched text, so nothing downstream can log what was detected. |
| P9 | Card number: 13 to 19 digits with optional spaces or dashes, flagged when the Luhn check passes (the check keeps long order or ticket IDs out). Digits that follow it after a space or dash (a CVV, a phone number) don't hide it. |
| P10 | Internal terms: a list from config (`PII_INTERNAL_TERMS`, comma-separated: project code names, internal domains), matched as whole words, case-insensitive. Empty by default. |

### Privacy lock
| ID | Rule |
|---|---|
| L1 | A request with at least one finding is *locked*: only providers with `location: "local"` are candidates. Difficulty, cost and caller options cannot unlock it. |
| L2 | Locked, and the local provider fails with any error: the router throws `RouterError` kind `privacy_lock`. It never falls back to the cloud. |
| L3 | The caller may pass `forceLocal: true` to lock a request without PII. There is no option to force the cloud. |
| L4 | `OllamaProvider` throws at construction when its `baseURL` host is not loopback (`127.0.0.1`, `localhost`, `::1`) or listed in `LOCAL_TRUSTED_HOSTS`. A "local" provider pointed at a cloud URL would silently break the lock (the Phase 1 smoke run hit exactly this through `ANTHROPIC_BASE_URL`). |

### Difficulty
| ID | Rule |
|---|---|
| D1 | `classifyDifficulty(request)` returns `{ level: "simple" \| "complex", reasons: string[] }`. Deterministic, no model call. |
| D2 | `complex` when any rule fires: input over 1,500 characters; a code block; an analysis keyword in English or French (compare, vs, pros and cons, trade-off, design, architecture, analyze, step by step, why / comparer, avantages et inconvénients, analyser, concevoir, pourquoi); `maxTokens` over 1,000; more than 6 messages. Otherwise `simple`. |
| D3 | Thresholds and keywords live as constants in one file, to be tuned with evals in Phase 6. Example 2 is `complex`; "What does an API gateway do?" is `simple`. |

### Cloud adapters (Groq, Gemini)
| ID | Rule |
|---|---|
| C1 | `GroqProvider` and `GeminiProvider` implement `Provider` with `location: "cloud"`, using the official SDKs (`groq-sdk`, `@google/genai`). No SDK type leaks out: `chat()` takes and returns AegisGate types and throws `ProviderError`. The SDK client types (`GroqChatClient`, `GeminiModelsClient`) are test seams for the `client` option and are not exported from the package. |
| C2 | Key and model come from config: `GROQ_API_KEY` / `GROQ_MODEL`, `GEMINI_API_KEY` / `GEMINI_MODEL`. Defaults (free tiers, checked 2026-12-08): Groq `openai/gpt-oss-120b`, Gemini `gemini-3.5-flash-lite` (why: decision 6). Keys are never logged: the provider keeps its SDK client in a `#private` field, so `console.log` and `JSON.stringify` never show the key; error messages mask it; Gemini sends it in the `x-goog-api-key` header, never in the URL. Base URLs are set by the adapter, never read from `GROQ_BASE_URL` / `GOOGLE_GEMINI_BASE_URL`. |
| C3 | A provider without its key is *not configured*: the router leaves it out and says so in the route. It is not an error. `groqProviderFromEnv()` / `geminiProviderFromEnv()` return `undefined` when the key is missing or blank. |
| C4 | One call per `chat()`: SDK retries are turned off (Groq `maxRetries: 0`, Gemini `retryOptions: { attempts: 1 }`), checked with a stub server as in Phase 1 AC6. |
| C5 | Errors follow the Phase 1 table through one shared status-to-kind function exported from `errors.ts`, `statusToKind(status)`: 429 `rate_limited`, 5xx `server`, 401/403 `auth`, other 4xx `bad_request`, `"network"` `unreachable`, `"timeout"` `timeout`, anything else `unknown`. Each adapter only maps its SDK's errors to a status: Groq like the Anthropic SDK (same error classes); Gemini `ApiError.status`, an aborted request (`AbortError`) is the deadline, `TypeError: fetch failed` is a network failure. Ollama uses the same function. One exception: Gemini's HTTP 400 for a rejected key is `auth` (decision 9). |
| C6 | Stop reasons: Groq `stop` -> `end_turn`, `length` -> `max_tokens`, `tool_calls` -> `tool_use`; Gemini `STOP` -> `end_turn`, `MAX_TOKENS` -> `max_tokens`. Anything else, safety blocks included, -> `other` (Groq `function_call`, deprecated; Gemini `SAFETY`, `RECITATION`, `PROHIBITED_CONTENT`, ...). A Gemini prompt blocked before any answer has no candidate: empty text, `other`, not an error. |
| C7 | Usage keeps the Phase 1 meaning: `inputTokens` excludes cached tokens. Groq and Gemini count cached tokens inside their prompt total, so the adapter subtracts them. Groq: `prompt_tokens`, `completion_tokens` (reasoning tokens included), `prompt_tokens_details.cached_tokens`. Gemini: `promptTokenCount`, `candidatesTokenCount` + `thoughtsTokenCount`, `cachedContentTokenCount`. Every one of these fields is optional in the SDKs (Groq's whole `usage` too): 0 when absent. Groq gets `maxTokens` as `max_completion_tokens` (`max_tokens` is deprecated). |
| C8 | Gemini receives `assistant` messages as role `model`, and `system` as `systemInstruction`. |

C6 and C7 were checked in AEG-10 against the installed SDKs (`groq-sdk` 1.6.0, `@google/genai` 3.8.0): the field names and stop reasons match. The SDKs only added detail: every usage field is optional, and the Groq and Gemini enums have more values that fall into `other`. The rows above now say so.

### Router and fallback
| ID | Rule |
|---|---|
| F1 | `router.chat(request)` runs: scan, lock, classify, build the candidate list, walk it. |
| F2 | Candidates: locked -> `[local]`. Not locked and `simple` -> `[local, groq, gemini]`. Not locked and `complex` -> `[groq, gemini, local]`: local is the last resort, and the `reason` says so when it answers. Providers that are not configured are left out. |
| F3 | Each candidate is called once. A `retryable` error moves to the next candidate. A non-retryable error stops the walk: `RouterError` kind `stopped`, with that `ProviderError` as `cause`. An `auth` error is also logged as an alert. |
| F4 | Every candidate failed with a retryable error: `RouterError` kind `exhausted`, listing all attempts. |
| F5 | The router never sleeps and never calls the same provider twice for one request. |

### Route record and cost
| ID | Rule |
|---|---|
| R1 | `router.chat()` returns the answering provider's `ChatResponse` plus `route`: `privacyLock`, `piiTypes` (types only), `difficulty` and its reasons, the ordered `attempts` (`provider`, `model`, `location`, `outcome` = `ok` or the error kind, `latencyMs`, `freeTier`), one readable `reason` line, `estimatedCostEur`, `totalLatencyMs`. |
| R2 | The route record never contains message text or detected PII. |
| R3 | `estimatedCostEur` = input, output and cached tokens times each provider's paid list prices, from a config table per provider and model, even on a free tier. The attempt's `freeTier: true` says nothing was actually charged, so the dashboard can show the savings. Local costs 0. |
| R4 | `RouterError` carries the same partial route record (lock, attempts), so a failure is as visible on the dashboard as a success. |

The `reason` line (AEG-11) is built from names, kinds and rule labels only: `<head>` + one `+ <provider> failed (<kind>)` per failed attempt + `<ending>`, then `; not configured: <names>` when a cloud provider was left out (not for a locked request, where the cloud was never a candidate). `<head>` is `simple`, `complex`, `locked (pii: email, iban)` or `locked (forceLocal)`. `<ending>` is `-> <provider>`, `-> ollama (last resort)` (local answering a complex request), `: locked, never sent to the cloud`, `: stopped, not retryable` or `: every candidate failed`. Example 2: `complex + groq failed (rate_limited) -> gemini`.

### Tests
| ID | Rule |
|---|---|
| T1 | Every rule above has a unit test with fake providers: no network, no Ollama, no API key. |
| T2 | Privacy lock tests assert the cloud fakes were called **zero** times, including when the local provider fails. |
| T3 | Each cloud adapter has a smoke script (one real call, needs its key). `scripts/try-router.ts` replays examples 1 and 2, with Groq forced down, so you can watch the routing. |

### Build order
| Ticket | What | Needs |
|---|---|---|
| AEG-9 | `scanPii` and its test corpus (P1-P10) | nothing |
| AEG-10 | Groq and Gemini adapters, shared status-to-kind function, smoke scripts (C1-C8) | free API keys |
| AEG-11 | Difficulty, privacy lock, router, route record, cost, `LOCAL_TRUSTED_HOSTS` (D, L, F, R) | AEG-9, AEG-10 |
| AEG-12 | `try-router` demo of examples 1 and 2 (T3) | AEG-11 |

### Decisions (AEG-8)
| # | Question | Decision | Where |
|---|---|---|---|
| 1 | Every cloud provider fails on a complex request without PII | The local model answers as a last resort, and the `reason` says so | F2 |
| 2 | Cost on free tiers | Paid list price as `estimatedCostEur`, plus `freeTier: true` on the attempt | R1, R3 |
| 3 | More PII types | Card numbers (Luhn) and a configurable list of internal terms (the README's "internal info") | P9, P10 |
| 4 | Cloud order | Groq before Gemini (lower latency); the order is one config line | F2 |
| 5 | `bad_request` on one cloud provider (e.g. a prompt too long for that model) | Stops the walk, as in the Phase 1 table; revisit if it gets in the way | F3 |

### Decisions (AEG-10)
| # | Question | Decision | Where |
|---|---|---|---|
| 6 | Default cloud models (free tiers on 2026-12-08) | Groq `openai/gpt-oss-120b`: the Llama models were shut down on the free plan on 2026-08-16, and Groq names it as their replacement. Gemini `gemini-3.5-flash-lite`: stable and free of charge. It thinks at the `minimal` level by default, so thinking rarely uses up the caller's `maxTokens`, and its free daily quota is reported to be much larger than Flash's (exact limits: AI Studio's rate-limit page). Both reasoning and thinking count as output (C7): a small `maxTokens` can end in `max_tokens` with empty text. One env line changes either model | C2 |
| 7 | Gemini answers an invalid key with HTTP 400 (`INVALID_ARGUMENT`), not 401 (known behavior, not yet seen in a smoke run) | Kept as `bad_request` (the shared table), which still stops the walk; the router's auth alert won't fire for it. Revisit in AEG-11 if the alert matters. **Settled in AEG-11 by decision 9** | C5, F3 |
| 8 | Free-tier data use | The Gemini free tier may use requests to improve Google's products. Acceptable because the privacy lock (L1) never sends a request with PII to the cloud | L1 |

### Decisions (AEG-11)
| # | Question | Decision | Where |
|---|---|---|---|
| 9 | Gemini answers a rejected key with HTTP 400, so F3's auth alert would not fire (decision 7) | The Gemini adapter turns a 400 whose body names a rejected key (`API_KEY_INVALID` / "API key not valid", `API_KEY_EXPIRED` / "API key expired") into `auth`, keeping `status: 400`; any other 400 stays `bad_request` (decision 5). The alert exists for exactly this case, and the router stays free of provider-specific rules. The walk is the same either way (both stop). Checked with the real SDK against a stub (it puts the JSON error body in `ApiError.message`); not yet seen in a smoke run: try one with a wrong key once the real key is in `.env` | C5, F3 |
| 10 | List prices for R3 (checked 2026-12-10, in USD) | Groq `openai/gpt-oss-120b`: $0.33 input, $0.17 cached input, $0.71 output per 1M tokens (the model page, console.groq.com/docs/model/openai/gpt-oss-120b: groq.com/pricing no longer lists per-model prices; cached input is Groq's 50% discount). Gemini `gemini-3.5-flash-lite`, Standard paid tier: $0.30 input, $0.03 context caching, $2.50 output per 1M tokens (aistudio.google.com/docs/pricing, "Free of charge" on the free tier; the explicit-cache storage price, $1.00 per 1M tokens per hour, is left out: the gateway creates no cache). Converted at the ECB euro reference rate of 2026-12-09: 1 EUR = 1.0880 USD. Table (`DEFAULT_PRICES`) and rate (`USD_PER_EUR`) in `src/router/prices.ts`; the Router takes others as options | R3 |
| 11 | Cost edge cases | Only the answer is priced: a failed attempt returns no usage and counts 0, and so does a `RouterError`'s route. A cloud model missing from the price table gives `estimatedCostEur: null` and `freeTier: false` (unknown, never shown as free): changing `GROQ_MODEL` or `GEMINI_MODEL` needs a price line. Local: 0 and `freeTier: false` (free, but not a free tier). Prices are looked up by the configured model, not the version string the API returns | R1, R3 |
| 12 | What D2's rules read | Size rules (characters, messages) count everything sent. Content rules (code block, keywords) read the user's messages only: a fixed system prompt ("You are a design assistant") or a past answer ("here is why") would make every request complex. Keywords match whole words, ignoring case and accents, with a trailing "s" allowed and spaces or hyphens interchangeable ("step-by-step", "tradeoffs"); a few inflections are added (comparing, comparison, versus, analyse, analysis, comparaison). A code block is a ``` or ~~~ fence. `simple` has no reasons; a `complex` reason names the rule, its numbers and the keyword from `DIFFICULTY_RULES`, never the request (R2) | D2, D3, R2 |
| 13 | Router wiring | `new Router({ local, cloud: [{ name: "groq", provider: groqProviderFromEnv() }, { name: "gemini", provider: geminiProviderFromEnv() }] })`: the slots' order is the fallback order (decision 4), and `provider: undefined` is not configured (C3). The constructor refuses a local provider whose location is not `"local"`, a cloud slot whose provider is not `"cloud"` or has another name, and a name listed twice (F5). `routerFromEnv()` builds it from `.env` (`OLLAMA_BASE_URL`, `MODEL_NAME`, `LOCAL_TRUSTED_HOSTS`, `PII_INTERNAL_TERMS`, the cloud keys) without any call. A provider that throws something other than a `ProviderError` counts as `unknown`. The auth alert goes to the `onAlert` option, by default one `console.warn` line without the key. `RouterError` has `kind`, `route`, `errors` (every `ProviderError`, in order) and `cause` (the last one) | F2, F3, F5, C3 |
| 14 | L4 details | The host is read with the URL parser, so `127.0.0.1.evil.com` and `127.0.0.1@evil.com` are the remote hosts they are. Loopback means exactly `127.0.0.1`, `localhost` and `::1`, as listed in L4 (another 127.x address goes in the list). `LOCAL_TRUSTED_HOSTS`: host names or IPs, comma-separated, no scheme or port, case ignored. `OllamaProvider` reads it from the environment unless given `trustedHosts`, and checks its `baseURL` even when a test client is injected; `routerFromEnv` passes the variable from the env it is given | L4 |