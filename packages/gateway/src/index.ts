// @aegisgate/gateway: public entry point. See SPEC.md.
export type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatUsage,
  Provider,
  ProviderLocation,
  StopReason,
} from "./types.js";
export {
  ProviderError,
  providerError,
  statusToKind,
  toProviderError,
  type FailureStatus,
  type ProviderErrorKind,
} from "./errors.js";
export {
  OllamaProvider,
  createOllamaClient,
  OLLAMA_DEFAULT_BASE_URL,
  type MessagesClient,
  type OllamaProviderOptions,
} from "./providers/ollama.js";
export { assertLocalBaseURL, isLocalHost, parseTrustedHosts } from "./providers/local-host.js";
// Cloud adapters (C1): their SDK client types (GroqChatClient, GeminiModelsClient) are
// test seams and stay in the adapter modules.
export {
  GroqProvider,
  groqProviderFromEnv,
  GROQ_DEFAULT_BASE_URL,
  GROQ_DEFAULT_MODEL,
  type GroqEnv,
  type GroqProviderOptions,
} from "./providers/groq.js";
export {
  GeminiProvider,
  geminiProviderFromEnv,
  GEMINI_DEFAULT_BASE_URL,
  GEMINI_DEFAULT_MODEL,
  type GeminiEnv,
  type GeminiProviderOptions,
} from "./providers/gemini.js";
export {
  scanPii,
  scanRequest,
  parseInternalTerms,
  type PiiFinding,
  type PiiType,
  type RequestFinding,
  type RequestScan,
  type ScanOptions,
} from "./pii/scanner.js";
// Router (Phase 2, AEG-11): difficulty, privacy lock, fallback, route record, cost.
export {
  classifyDifficulty,
  DIFFICULTY_RULES,
  type Difficulty,
  type DifficultyLevel,
} from "./router/difficulty.js";
export {
  DEFAULT_PRICES,
  USD_PER_EUR,
  estimateCostEur,
  findPrice,
  type ModelPrice,
  type PriceTable,
} from "./router/prices.js";
export {
  Router,
  RouterError,
  type AttemptOutcome,
  type ChatOptions,
  type CloudSlot,
  type RoutedResponse,
  type RouteAttempt,
  type RouteRecord,
  type RouterAlert,
  type RouterErrorKind,
  type RouterOptions,
} from "./router/router.js";
export { routerFromEnv, LOCAL_DEFAULT_MODEL, type RouterEnv } from "./router/from-env.js";
