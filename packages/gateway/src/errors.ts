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

/**
 * A failure as an adapter saw it, with no SDK type: the HTTP status the provider
 * answered with, or what happened instead ("network": no answer at all, "timeout":
 * the deadline passed, "other": anything else). Each adapter maps its own SDK's
 * errors onto this; statusToKind does the rest.
 */
export type FailureStatus = number | "timeout" | "network" | "other";

/** C5: the one table from a failure to a kind, shared by every adapter (SPEC error table). */
export function statusToKind(status: FailureStatus): ProviderErrorKind {
  if (status === "timeout") return "timeout";
  if (status === "network") return "unreachable";
  if (status === "other") return "unknown";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  if (status === 401 || status === 403) return "auth";
  if (status >= 400) return "bad_request";
  return "unknown";
}

/**
 * Builds the ProviderError for a failure an adapter has classified, with the same
 * message format for every provider. When `secret` (an API key) is given, it is
 * masked in the message: keys are never logged (C2).
 */
export function providerError(
  err: unknown,
  provider: string,
  status: FailureStatus,
  secret?: string,
): ProviderError {
  if (err instanceof ProviderError) return err;

  const kind = statusToKind(status);
  let detail = err instanceof Error ? err.message : String(err);
  if (secret) detail = detail.split(secret).join("[redacted]");

  const what =
    typeof status === "number"
      ? `HTTP ${status}`
      : kind === "timeout"
        ? "timed out"
        : kind === "unreachable"
          ? "unreachable"
          : undefined;
  return new ProviderError({
    kind,
    provider,
    cause: err,
    status: typeof status === "number" ? status : undefined,
    message: what === undefined ? `${provider}: ${detail}` : `${provider}: ${what}. ${detail}`,
  });
}

/**
 * Anthropic SDK error -> FailureStatus. Order matters: APIConnectionTimeoutError
 * extends APIConnectionError, and both (like APIUserAbortError) extend APIError,
 * so the specific classes come first.
 */
function anthropicFailureStatus(err: unknown): FailureStatus {
  if (err instanceof Anthropic.APIConnectionTimeoutError) return "timeout";
  if (err instanceof Anthropic.APIConnectionError) return "network";
  if (err instanceof Anthropic.APIError && typeof err.status === "number") return err.status;
  return "other"; // includes APIUserAbortError (our own cancellation) and non-SDK errors
}

/** Converts anything an Anthropic-SDK-based adapter can throw into a ProviderError. */
export function toProviderError(err: unknown, provider: string): ProviderError {
  return providerError(err, provider, anthropicFailureStatus(err));
}
