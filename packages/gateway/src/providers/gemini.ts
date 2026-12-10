import {
  ApiError,
  FinishReason,
  GoogleGenAI,
  type Content,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from "@google/genai";
import { ProviderError, providerError, type FailureStatus } from "../errors.js";
import type { ChatRequest, ChatResponse, Provider, StopReason } from "../types.js";

/**
 * The one SDK call the adapter makes. Tests inject a fake with this shape.
 * A test seam only: it is not exported from the package (C1, no SDK type leaks out).
 */
export interface GeminiModelsClient {
  models: {
    generateContent(params: GenerateContentParameters): PromiseLike<GenerateContentResponse>;
  };
}

export interface GeminiProviderOptions {
  /** GEMINI_API_KEY. Required unless `client` is given. Never logged (C2). */
  apiKey?: string;
  /** Default: GEMINI_DEFAULT_MODEL. */
  model?: string;
  /** Default: https://generativelanguage.googleapis.com. Set here, never read from GOOGLE_GEMINI_BASE_URL. */
  baseURL?: string;
  /** Default 60 s. */
  timeoutMs?: number;
  /** Inject a fake client in unit tests; built from the options above otherwise. */
  client?: GeminiModelsClient;
  /** Clock used for latencyMs. Default: performance.now. */
  now?: () => number;
}

/**
 * Free tier default (checked 2026-12-08): stable, free of charge, and it thinks at the
 * "minimal" level by default, so thinking rarely eats the caller's maxTokens. See SPEC C2.
 */
export const GEMINI_DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_TIMEOUT_MS = 60_000;

/** Builds the SDK client the adapter uses when none is injected. */
export function createGeminiClient(
  opts: { apiKey: string } & Pick<GeminiProviderOptions, "baseURL" | "timeoutMs">,
): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: opts.apiKey, // sent in the x-goog-api-key header, never in the URL
    enterprise: false, // the Gemini API, whatever GOOGLE_GENAI_USE_VERTEXAI says
    httpOptions: {
      // Explicit, so a GOOGLE_GEMINI_BASE_URL in the environment can't redirect the requests.
      baseUrl: opts.baseURL ?? GEMINI_DEFAULT_BASE_URL,
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      retryOptions: { attempts: 1 }, // C4: one attempt, no SDK retry
    },
  });
}

/** C6. Anything else (SAFETY, RECITATION, PROHIBITED_CONTENT, ..., no candidate) is "other". */
const STOP_REASONS = new Map<string | undefined, StopReason>([
  [FinishReason.STOP, "end_turn"],
  [FinishReason.MAX_TOKENS, "max_tokens"],
]);

/**
 * @google/genai error -> FailureStatus (C5). The SDK throws ApiError for HTTP 4xx/5xx
 * and lets fetch errors through: the timeout aborts the request (AbortError), and
 * Node's fetch reports a network failure as TypeError "fetch failed".
 */
function geminiFailureStatus(err: unknown): FailureStatus {
  if (err instanceof ApiError && typeof err.status === "number") return err.status;
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return "timeout";
  if (err instanceof TypeError && err.message === "fetch failed") return "network";
  return "other";
}

/**
 * Decision 7 (settled in AEG-11): Gemini answers a wrong or expired key with HTTP 400
 * INVALID_ARGUMENT, not 401. The SDK puts the JSON error body in ApiError.message, whose
 * ErrorInfo reason is API_KEY_INVALID (message "API key not valid...") or API_KEY_EXPIRED.
 */
const INVALID_KEY = /\bAPI_KEY_(?:INVALID|EXPIRED)\b|\bAPI key (?:not valid|expired)\b/i;

/** Converts anything the Gemini SDK can throw into a ProviderError, with the key masked. */
export function toGeminiError(err: unknown, apiKey?: string): ProviderError {
  const error = providerError(err, "gemini", geminiFailureStatus(err), apiKey);
  // A key Gemini rejects is an `auth` failure, like Groq's 401, so the router's auth alert
  // fires for it (F3). The status stays the 400 Gemini sent.
  if (error.kind === "bad_request" && error.status === 400 && err instanceof ApiError && INVALID_KEY.test(err.message)) {
    return new ProviderError({ kind: "auth", provider: error.provider, status: error.status, message: error.message, cause: err });
  }
  return error;
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";
  readonly location = "cloud" as const; // C1: the privacy lock keeps locked requests away
  readonly model: string;

  // #private, not `private`: the client holds the key, and #fields stay out of
  // console.log and JSON.stringify (C2).
  readonly #client: GeminiModelsClient;
  readonly #apiKey: string | undefined;
  readonly #now: () => number;

  constructor(opts: GeminiProviderOptions) {
    const apiKey = opts.apiKey?.trim() || undefined;
    if (!opts.client && !apiKey) {
      // A programming error, not "not configured": geminiProviderFromEnv() handles a missing key (C3).
      throw new Error("GeminiProvider needs an apiKey. Use geminiProviderFromEnv() to skip Gemini when GEMINI_API_KEY is not set.");
    }
    this.model = opts.model ?? GEMINI_DEFAULT_MODEL;
    this.#apiKey = apiKey;
    this.#client =
      opts.client ?? createGeminiClient({ apiKey: apiKey!, baseURL: opts.baseURL, timeoutMs: opts.timeoutMs });
    this.#now = opts.now ?? (() => performance.now());
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    // C8: assistant -> "model"; system -> systemInstruction, only when given.
    const contents: Content[] = request.messages.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
    const config: GenerateContentConfig = { maxOutputTokens: request.maxTokens };
    if (request.system !== undefined) config.systemInstruction = request.system;
    const params: GenerateContentParameters = { model: this.model, contents, config };

    const start = this.#now();
    let response: GenerateContentResponse;
    try {
      response = await this.#client.models.generateContent(params);
    } catch (err) {
      throw toGeminiError(err, this.#apiKey);
    }
    const latencyMs = this.#now() - start;

    const candidate = response.candidates?.[0];
    // Text parts of the first candidate, thoughts left out. A blocked prompt has no candidate.
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => typeof part.text === "string" && !part.thought)
      .map((part) => part.text)
      .join("");

    // C7: promptTokenCount includes the cached tokens; inputTokens excludes them (Phase 1
    // meaning). Thinking is output: it is generated, billed, and counted in maxOutputTokens.
    const usage = response.usageMetadata;
    const cachedTokens = usage?.cachedContentTokenCount ?? 0;

    return {
      text,
      stopReason: STOP_REASONS.get(candidate?.finishReason) ?? "other",
      usage: {
        inputTokens: Math.max(0, (usage?.promptTokenCount ?? 0) - cachedTokens),
        outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        cachedTokens,
      },
      provider: this.name,
      model: response.modelVersion || this.model,
      latencyMs,
    };
  }
}

/** The config GeminiProvider reads. Only these two variables. */
export interface GeminiEnv {
  GEMINI_API_KEY?: string | undefined;
  GEMINI_MODEL?: string | undefined;
}

/**
 * C3: builds GeminiProvider from config, or returns undefined when GEMINI_API_KEY is
 * missing or blank. Gemini is then "not configured": the router leaves it out and
 * says so in the route. It is not an error.
 */
export function geminiProviderFromEnv(env: GeminiEnv = process.env): GeminiProvider | undefined {
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return undefined;
  return new GeminiProvider({ apiKey, model: env.GEMINI_MODEL?.trim() || GEMINI_DEFAULT_MODEL });
}
