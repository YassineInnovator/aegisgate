import Groq from "groq-sdk";
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "groq-sdk/resources/chat/completions";
import { providerError, type FailureStatus, type ProviderError } from "../errors.js";
import type { ChatRequest, ChatResponse, Provider, StopReason } from "../types.js";

/**
 * The one SDK call the adapter makes. Tests inject a fake with this shape.
 * A test seam only: it is not exported from the package (C1, no SDK type leaks out).
 */
export interface GroqChatClient {
  chat: {
    completions: {
      create(params: ChatCompletionCreateParamsNonStreaming): PromiseLike<ChatCompletion>;
    };
  };
}

export interface GroqProviderOptions {
  /** GROQ_API_KEY. Required unless `client` is given. Never logged (C2). */
  apiKey?: string;
  /** Default: GROQ_DEFAULT_MODEL. */
  model?: string;
  /** Default: https://api.groq.com. Set here, never read from GROQ_BASE_URL. */
  baseURL?: string;
  /** Default 60 s. */
  timeoutMs?: number;
  /** Inject a fake client in unit tests; built from the options above otherwise. */
  client?: GroqChatClient;
  /** Clock used for latencyMs. Default: performance.now. */
  now?: () => number;
}

/**
 * Free plan default (checked 2026-12-08). The Llama models were shut down on the free
 * plan on 2026-08-16; Groq names gpt-oss-120b as their replacement. It is a reasoning
 * model: its reasoning tokens count as output and against maxTokens. See SPEC C2.
 */
export const GROQ_DEFAULT_MODEL = "openai/gpt-oss-120b";
export const GROQ_DEFAULT_BASE_URL = "https://api.groq.com";
const DEFAULT_TIMEOUT_MS = 60_000;

/** Builds the SDK client the adapter uses when none is injected. */
export function createGroqClient(
  opts: { apiKey: string } & Pick<GroqProviderOptions, "baseURL" | "timeoutMs">,
): Groq {
  return new Groq({
    apiKey: opts.apiKey,
    // Explicit, so a GROQ_BASE_URL in the environment can't redirect the requests.
    baseURL: opts.baseURL ?? GROQ_DEFAULT_BASE_URL,
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: 0, // C4: one call per chat(); retries and fallback belong to the router
  });
}

/** C6. Anything else (function_call, null) is "other". */
const STOP_REASONS = new Map<string | null, StopReason>([
  ["stop", "end_turn"],
  ["length", "max_tokens"],
  ["tool_calls", "tool_use"],
]);

/**
 * groq-sdk error -> FailureStatus (C5). Same class tree as the Anthropic SDK: the
 * timeout class extends the connection class, and both extend APIError.
 */
function groqFailureStatus(err: unknown): FailureStatus {
  if (err instanceof Groq.APIConnectionTimeoutError) return "timeout";
  if (err instanceof Groq.APIConnectionError) return "network";
  if (err instanceof Groq.APIError && typeof err.status === "number") return err.status;
  return "other";
}

/** Converts anything the Groq SDK can throw into a ProviderError, with the key masked. */
export function toGroqError(err: unknown, apiKey?: string): ProviderError {
  return providerError(err, "groq", groqFailureStatus(err), apiKey);
}

export class GroqProvider implements Provider {
  readonly name = "groq";
  readonly location = "cloud" as const; // C1: the privacy lock keeps locked requests away
  readonly model: string;

  // #private, not `private`: the client holds the key, and #fields stay out of
  // console.log and JSON.stringify (C2).
  readonly #client: GroqChatClient;
  readonly #apiKey: string | undefined;
  readonly #now: () => number;

  constructor(opts: GroqProviderOptions) {
    const apiKey = opts.apiKey?.trim() || undefined;
    if (!opts.client && !apiKey) {
      // A programming error, not "not configured": groqProviderFromEnv() handles a missing key (C3).
      throw new Error("GroqProvider needs an apiKey. Use groqProviderFromEnv() to skip Groq when GROQ_API_KEY is not set.");
    }
    this.model = opts.model ?? GROQ_DEFAULT_MODEL;
    this.#apiKey = apiKey;
    this.#client =
      opts.client ?? createGroqClient({ apiKey: apiKey!, baseURL: opts.baseURL, timeoutMs: opts.timeoutMs });
    this.#now = opts.now ?? (() => performance.now());
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const messages: ChatCompletionMessageParam[] = [];
    if (request.system !== undefined) messages.push({ role: "system", content: request.system });
    for (const m of request.messages) {
      messages.push(m.role === "user" ? { role: "user", content: m.content } : { role: "assistant", content: m.content });
    }
    const params: ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
      max_completion_tokens: request.maxTokens, // max_tokens is deprecated in groq-sdk
      messages,
    };

    const start = this.#now();
    let completion: ChatCompletion;
    try {
      completion = await this.#client.chat.completions.create(params);
    } catch (err) {
      throw toGroqError(err, this.#apiKey);
    }
    const latencyMs = this.#now() - start;

    const choice = completion.choices[0];
    // C7: prompt_tokens includes the cached tokens; inputTokens excludes them (Phase 1 meaning).
    const promptTokens = completion.usage?.prompt_tokens ?? 0;
    const cachedTokens = completion.usage?.prompt_tokens_details?.cached_tokens ?? 0;

    return {
      text: choice?.message.content ?? "",
      stopReason: STOP_REASONS.get(choice?.finish_reason ?? null) ?? "other",
      usage: {
        inputTokens: Math.max(0, promptTokens - cachedTokens),
        outputTokens: completion.usage?.completion_tokens ?? 0, // reasoning tokens included
        cachedTokens,
      },
      provider: this.name,
      model: completion.model || this.model,
      latencyMs,
    };
  }
}

/** The config GroqProvider reads. Only these two variables. */
export interface GroqEnv {
  GROQ_API_KEY?: string | undefined;
  GROQ_MODEL?: string | undefined;
}

/**
 * C3: builds GroqProvider from config, or returns undefined when GROQ_API_KEY is
 * missing or blank. Groq is then "not configured": the router leaves it out and
 * says so in the route. It is not an error.
 */
export function groqProviderFromEnv(env: GroqEnv = process.env): GroqProvider | undefined {
  const apiKey = env.GROQ_API_KEY?.trim();
  if (!apiKey) return undefined;
  return new GroqProvider({ apiKey, model: env.GROQ_MODEL?.trim() || GROQ_DEFAULT_MODEL });
}
