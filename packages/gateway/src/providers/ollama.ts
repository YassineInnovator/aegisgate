import Anthropic from "@anthropic-ai/sdk";
import { toProviderError } from "../errors.js";
import type { ChatRequest, ChatResponse, Provider, StopReason } from "../types.js";
import { assertLocalBaseURL, parseTrustedHosts } from "./local-host.js";

/** The one SDK call the adapter makes. Tests inject a fake with this shape. */
export interface MessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): PromiseLike<Anthropic.Message>;
  };
}

export interface OllamaProviderOptions {
  /** Ollama model tag, e.g. "qwen2.5:3b". */
  model: string;
  /** Ollama's Anthropic-compatible endpoint. Default: http://127.0.0.1:11434 */
  baseURL?: string;
  /** Ollama ignores it, but the SDK requires one. Default: "ollama". */
  apiKey?: string;
  /** Default 60 s (the SDK's is 10 min): a hung local model must fail fast. */
  timeoutMs?: number;
  /**
   * Hosts besides loopback that `baseURL` may point at (L4). Default: LOCAL_TRUSTED_HOSTS
   * from the environment, read when the provider is built.
   */
  trustedHosts?: readonly string[];
  /** Inject a fake client in unit tests; built from the options above otherwise. */
  client?: MessagesClient;
  /** Clock used for latencyMs. Default: performance.now. */
  now?: () => number;
}

export const OLLAMA_DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_TIMEOUT_MS = 60_000;

/** Builds the SDK client the adapter uses when none is injected. */
export function createOllamaClient(
  opts: Pick<OllamaProviderOptions, "baseURL" | "apiKey" | "timeoutMs"> = {},
): Anthropic {
  return new Anthropic({
    baseURL: opts.baseURL ?? OLLAMA_DEFAULT_BASE_URL,
    apiKey: opts.apiKey ?? "ollama",
    timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: 0, // AC6: one call per chat(); retries and fallback belong to the router
  });
}

const KNOWN_STOP_REASONS = new Set<StopReason>(["end_turn", "max_tokens", "tool_use"]);

function normalizeStopReason(reason: Anthropic.Message["stop_reason"]): StopReason {
  return reason !== null && KNOWN_STOP_REASONS.has(reason as StopReason) ? (reason as StopReason) : "other";
}

export class OllamaProvider implements Provider {
  readonly name = "ollama";
  readonly location = "local" as const; // AC2: the privacy lock relies on this
  readonly model: string;

  private readonly client: MessagesClient;
  private readonly now: () => number;

  constructor(opts: OllamaProviderOptions) {
    // L4: checked even when a client is injected, so the declared baseURL is always local.
    assertLocalBaseURL(
      opts.baseURL ?? OLLAMA_DEFAULT_BASE_URL,
      opts.trustedHosts ?? parseTrustedHosts(process.env.LOCAL_TRUSTED_HOSTS),
      "OllamaProvider",
    );
    this.model = opts.model;
    this.client = opts.client ?? createOllamaClient(opts);
    this.now = opts.now ?? (() => performance.now());
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    // AC3: model, max_tokens, messages, and system only when given.
    const params: Anthropic.MessageCreateParamsNonStreaming = {
      model: this.model,
      max_tokens: request.maxTokens,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (request.system !== undefined) params.system = request.system;

    const start = this.now();
    let message: Anthropic.Message;
    try {
      message = await this.client.messages.create(params);
    } catch (err) {
      throw toProviderError(err, this.name); // AC7
    }
    const latencyMs = this.now() - start;

    // AC4
    const text = message.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");

    return {
      text,
      stopReason: normalizeStopReason(message.stop_reason), // AC5
      usage: {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cachedTokens: message.usage.cache_read_input_tokens ?? 0,
      },
      provider: this.name,
      model: message.model || this.model,
      latencyMs,
    };
  }
}
