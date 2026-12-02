import Anthropic from "@anthropic-ai/sdk";

export type ProviderErrorKind =
  | "timeout"
  | "unreachable"
  | "rate_limited"
  | "server"
  | "auth"
  | "bad_request"
  | "unknown";

// retryable = "the router may try the next provider". The adapter itself never retries.
const RETRYABLE: Record<ProviderErrorKind, boolean> = {
  timeout: true,
  unreachable: true,
  rate_limited: true,
  server: true,
  auth: false,
  bad_request: false,
  unknown: false,
};

/** The one error type every provider throws. */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly provider: string;
  /** HTTP status, when the provider answered with one. */
  readonly status: number | undefined;

  constructor(opts: {
    kind: ProviderErrorKind;
    provider: string;
    message: string;
    status?: number | undefined;
    cause?: unknown;
  }) {
    super(opts.message, { cause: opts.cause });
    this.name = "ProviderError";
    this.kind = opts.kind;
    this.retryable = RETRYABLE[opts.kind];
    this.provider = opts.provider;
    this.status = opts.status;
  }
}

/** HTTP status -> kind, following the SPEC's error table. */
function kindFromStatus(status: number): ProviderErrorKind {
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  if (status === 401 || status === 403) return "auth";
  if (status >= 400) return "bad_request";
  return "unknown";
}

/**
 * Converts anything an Anthropic-SDK-based adapter can throw into a ProviderError.
 * Order matters: APIConnectionTimeoutError extends APIConnectionError, and both
 * (like APIUserAbortError) extend APIError, so the specific classes come first.
 */
export function toProviderError(err: unknown, provider: string): ProviderError {
  if (err instanceof ProviderError) return err;

  const message = err instanceof Error ? err.message : String(err);
  const base = { provider, cause: err };

  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError({ ...base, kind: "timeout", message: `${provider}: timed out. ${message}` });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ProviderError({ ...base, kind: "unreachable", message: `${provider}: unreachable. ${message}` });
  }
  if (err instanceof Anthropic.APIError && typeof err.status === "number") {
    return new ProviderError({
      ...base,
      kind: kindFromStatus(err.status),
      status: err.status,
      message: `${provider}: HTTP ${err.status}. ${message}`,
    });
  }
  // Includes APIUserAbortError (our own cancellation) and non-SDK errors.
  return new ProviderError({ ...base, kind: "unknown", message: `${provider}: ${message}` });
}
