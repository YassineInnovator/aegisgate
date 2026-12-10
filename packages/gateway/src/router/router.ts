// Router (SPEC Phase 2, L1-L3, F1-F5, R1-R4): scan, lock, classify, build the candidate
// list, walk it. Private data never leaves the machine, even when the local model is down.
// The router only knows the Provider interface: adding a provider changes nothing here.
import { ProviderError, providerError, type ProviderErrorKind } from "../errors.js";
import { scanRequest, type PiiType } from "../pii/scanner.js";
import type { ChatRequest, ChatResponse, Provider, ProviderLocation } from "../types.js";
import { classifyDifficulty, type Difficulty } from "./difficulty.js";
import { DEFAULT_PRICES, USD_PER_EUR, estimateCostEur, findPrice, type PriceTable } from "./prices.js";

/**
 * One cloud provider in the fallback order. `provider: undefined` means not configured
 * (C3, e.g. groqProviderFromEnv() found no key): left out of the candidates, named in the route.
 */
export interface CloudSlot {
  name: string;
  provider: Provider | undefined;
}

/** F3: raised when a provider rejects its credentials. */
export interface RouterAlert {
  kind: "auth";
  provider: string;
  model: string;
  /** The HTTP status the provider answered with (Gemini sends 400 for a bad key, decision 9). */
  status: number | undefined;
  error: ProviderError;
}

export interface RouterOptions {
  /** The local provider: the only candidate for a locked request. Its location must be "local". */
  local: Provider;
  /** Cloud providers in fallback order (decision 4: Groq, then Gemini). Default: none. */
  cloud?: readonly CloudSlot[];
  /** Internal terms that lock a request (P10, PII_INTERNAL_TERMS). Default: none. */
  internalTerms?: readonly string[];
  /** Paid list prices for estimatedCostEur (R3). Default: DEFAULT_PRICES. */
  prices?: PriceTable;
  /** US dollars per euro. Default: USD_PER_EUR. */
  usdPerEur?: number;
  /** Called on every auth failure (F3). Default: a console.warn line, the key never shown. */
  onAlert?: (alert: RouterAlert) => void;
  /** Clock for the latencies. Default: performance.now. */
  now?: () => number;
}

/** What the caller may ask per request. There is no option to force the cloud (L3). */
export interface ChatOptions {
  /** Lock this request to local providers even without PII (L3). */
  forceLocal?: boolean;
}

/** "ok", or the kind of the ProviderError the attempt ended with. */
export type AttemptOutcome = "ok" | ProviderErrorKind;

export interface RouteAttempt {
  provider: string;
  model: string;
  location: ProviderLocation;
  outcome: AttemptOutcome;
  latencyMs: number;
  /** True when this model is on the provider's free tier: nothing was charged (R3). Local: false. */
  freeTier: boolean;
}

/** R1: what the dashboard shows. Never message text or detected PII (R2). */
export interface RouteRecord {
  privacyLock: boolean;
  /** The PII types found, sorted. Types only: never the matched text (R2). */
  piiTypes: PiiType[];
  difficulty: Difficulty;
  /** Cloud providers left out because they are not configured (C3). */
  notConfigured: string[];
  /** The candidates called, in order. */
  attempts: RouteAttempt[];
  /** One readable line, e.g. "complex + groq failed (rate_limited) -> gemini". */
  reason: string;
  /**
   * The answer's tokens at paid list prices, in EUR (R3). 0 for local, and when nothing
   * answered. null when a cloud model has no line in the price table.
   */
  estimatedCostEur: number | null;
  totalLatencyMs: number;
}

/** R1: the answering provider's ChatResponse plus its route. */
export type RoutedResponse = ChatResponse & { route: RouteRecord };

export type RouterErrorKind = "stopped" | "exhausted" | "privacy_lock";

/** Thrown when no provider answered. Carries the route so far (R4) and every provider error. */
export class RouterError extends Error {
  readonly kind: RouterErrorKind;
  /** The same record as a success (R4): lock, difficulty, attempts, reason. */
  readonly route: RouteRecord;
  /** Every ProviderError of the walk, in order. */
  readonly errors: readonly ProviderError[];
  /** The ProviderError that ended the walk (the last one). */
  declare cause: ProviderError;

  constructor(opts: { kind: RouterErrorKind; message: string; route: RouteRecord; errors: readonly ProviderError[] }) {
    super(opts.message, { cause: opts.errors[opts.errors.length - 1] });
    this.name = "RouterError";
    this.kind = opts.kind;
    this.route = opts.route;
    this.errors = opts.errors;
  }
}

function defaultAlert(alert: RouterAlert): void {
  const status = alert.status === undefined ? "" : `, HTTP ${alert.status}`;
  console.warn(
    `[aegisgate] ALERT ${alert.provider} (${alert.model}) rejected its credentials (auth${status}). Check its API key.`,
  );
}

type Ending = { ok: Provider } | { failed: RouterErrorKind };

export class Router {
  readonly #local: Provider;
  readonly #cloud: readonly Provider[];
  readonly #notConfigured: readonly string[];
  readonly #internalTerms: readonly string[];
  readonly #prices: PriceTable;
  readonly #usdPerEur: number;
  readonly #onAlert: (alert: RouterAlert) => void;
  readonly #now: () => number;

  constructor(opts: RouterOptions) {
    if (opts.local.location !== "local") {
      // The lock trusts this field: a cloud provider here would receive locked requests.
      throw new Error(`Router: the local provider "${opts.local.name}" has location "${opts.local.location}", not "local".`);
    }
    const slots = opts.cloud ?? [];
    for (const slot of slots) {
      if (slot.provider && slot.provider.name !== slot.name) {
        throw new Error(`Router: the cloud slot "${slot.name}" holds the provider "${slot.provider.name}".`);
      }
      if (slot.provider && slot.provider.location !== "cloud") {
        throw new Error(`Router: the cloud slot "${slot.name}" holds a provider whose location is not "cloud".`);
      }
    }
    // F5: one provider, one call. Two slots with the same name would call it twice.
    const names = [opts.local.name, ...slots.map((slot) => slot.name)];
    const duplicate = names.find((name, i) => names.indexOf(name) !== i);
    if (duplicate !== undefined) throw new Error(`Router: the provider "${duplicate}" is listed twice.`);

    this.#local = opts.local;
    this.#cloud = slots.flatMap((slot) => (slot.provider ? [slot.provider] : []));
    this.#notConfigured = slots.filter((slot) => !slot.provider).map((slot) => slot.name);
    this.#internalTerms = opts.internalTerms ?? [];
    this.#prices = opts.prices ?? DEFAULT_PRICES;
    this.#usdPerEur = opts.usdPerEur ?? USD_PER_EUR;
    this.#onAlert = opts.onAlert ?? defaultAlert;
    this.#now = opts.now ?? (() => performance.now());
  }

  /** F1: scan, lock, classify, build the candidate list, walk it. */
  async chat(request: ChatRequest, options: ChatOptions = {}): Promise<RoutedResponse> {
    const start = this.#now();

    const scan = scanRequest(request, { internalTerms: this.#internalTerms }); // P2: system + every message
    const privacyLock = scan.hasPii || options.forceLocal === true; // L1, L3: nothing unlocks it
    const difficulty = classifyDifficulty(request);
    const candidates = this.#candidates(privacyLock, difficulty);

    const attempts: RouteAttempt[] = [];
    const errors: ProviderError[] = [];
    const record = (ending: Ending, estimatedCostEur: number | null): RouteRecord => ({
      privacyLock,
      piiTypes: scan.types,
      difficulty,
      notConfigured: [...this.#notConfigured],
      attempts,
      reason: this.#reason({ privacyLock, piiTypes: scan.types, difficulty, attempts, ending }),
      estimatedCostEur,
      totalLatencyMs: this.#now() - start,
    });

    // F3, F5: each candidate once, in order, with no wait between them.
    for (const provider of candidates) {
      const attemptStart = this.#now();
      try {
        const response = await provider.chat(request);
        attempts.push(this.#attempt(provider, "ok", this.#now() - attemptStart));
        const cost = estimateCostEur(
          { location: provider.location, provider: provider.name, model: provider.model, usage: response.usage },
          this.#prices,
          this.#usdPerEur,
        );
        return { ...response, route: record({ ok: provider }, cost) };
      } catch (err) {
        // A provider that breaks the contract and throws something else is an `unknown` failure.
        const error = err instanceof ProviderError ? err : providerError(err, provider.name, "other");
        attempts.push(this.#attempt(provider, error.kind, this.#now() - attemptStart));
        errors.push(error);
        if (error.kind === "auth") {
          this.#onAlert({ kind: "auth", provider: provider.name, model: provider.model, status: error.status, error });
        }
        // L2: locked, the local provider failed: never fall back to the cloud, whatever the error.
        if (privacyLock) throw this.#fail("privacy_lock", record({ failed: "privacy_lock" }, 0), errors);
        // F3: a non-retryable error means the request itself (or a key) is wrong: stop.
        if (!error.retryable) throw this.#fail("stopped", record({ failed: "stopped" }, 0), errors);
      }
    }
    // F4: every candidate failed with a retryable error.
    throw this.#fail("exhausted", record({ failed: "exhausted" }, 0), errors);
  }

  /** F2: locked -> [local]; simple -> [local, cloud...]; complex -> [cloud..., local]. */
  #candidates(privacyLock: boolean, difficulty: Difficulty): Provider[] {
    if (privacyLock) return [this.#local]; // L1: only location "local"
    return difficulty.level === "simple" ? [this.#local, ...this.#cloud] : [...this.#cloud, this.#local];
  }

  #attempt(provider: Provider, outcome: AttemptOutcome, latencyMs: number): RouteAttempt {
    const freeTier =
      provider.location === "cloud" && (findPrice(this.#prices, provider.name, provider.model)?.freeTier ?? false);
    return { provider: provider.name, model: provider.model, location: provider.location, outcome, latencyMs, freeTier };
  }

  /** The route's one readable line. Built from names, kinds and rule labels only (R2). */
  #reason(parts: {
    privacyLock: boolean;
    piiTypes: readonly PiiType[];
    difficulty: Difficulty;
    attempts: readonly RouteAttempt[];
    ending: Ending;
  }): string {
    const { privacyLock, piiTypes, difficulty, attempts, ending } = parts;
    const head = privacyLock
      ? `locked (${piiTypes.length > 0 ? `pii: ${piiTypes.join(", ")}` : "forceLocal"})`
      : difficulty.level;
    const failures = attempts.filter((a) => a.outcome !== "ok").map((a) => `${a.provider} failed (${a.outcome})`);
    let line = [head, ...failures].join(" + ");

    if ("ok" in ending) {
      line += ` -> ${ending.ok.name}`;
      // F2 / decision 1: local answering a complex request is the last resort.
      if (!privacyLock && difficulty.level === "complex" && ending.ok.location === "local") line += " (last resort)";
    } else if (ending.failed === "privacy_lock") {
      line += ": locked, never sent to the cloud";
    } else if (ending.failed === "stopped") {
      line += ": stopped, not retryable";
    } else {
      line += ": every candidate failed";
    }

    if (!privacyLock && this.#notConfigured.length > 0) line += `; not configured: ${this.#notConfigured.join(", ")}`;
    return line;
  }

  #fail(kind: RouterErrorKind, route: RouteRecord, errors: ProviderError[]): RouterError {
    const messages: Record<RouterErrorKind, string> = {
      privacy_lock: "the request is locked to local providers and the local provider failed; it is never sent to the cloud",
      stopped: "a provider failed with an error that retrying elsewhere would not fix",
      exhausted: "every candidate failed",
    };
    return new RouterError({ kind, message: `${kind}: ${messages[kind]}. Route: ${route.reason}`, route, errors: [...errors] });
  }
}
