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
export { ProviderError, toProviderError, type ProviderErrorKind } from "./errors.js";
export {
  OllamaProvider,
  createOllamaClient,
  OLLAMA_DEFAULT_BASE_URL,
  type MessagesClient,
  type OllamaProviderOptions,
} from "./providers/ollama.js";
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
