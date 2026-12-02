// AegisGate's own request/response format. No SDK type appears here, so the
// router and the API never depend on how a given provider is called.

/** "local" never leaves the machine; the privacy lock relies on this field. */
export type ProviderLocation = "local" | "cloud";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  /** Hard cap on output tokens, always sent. No hidden default. */
  maxTokens: number;
  /** Sent only when given. */
  system?: string;
}

/** Every provider's stop reason is mapped onto these four. */
export type StopReason = "end_turn" | "max_tokens" | "tool_use" | "other";

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache (0 when it has none). */
  cachedTokens: number;
}

export interface ChatResponse {
  /** All text blocks joined. */
  text: string;
  stopReason: StopReason;
  usage: ChatUsage;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface Provider {
  readonly name: string;
  readonly model: string;
  readonly location: ProviderLocation;
  /** One call to the model. Throws ProviderError on any failure. */
  chat(request: ChatRequest): Promise<ChatResponse>;
}
