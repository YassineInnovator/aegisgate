// Router tests (SPEC Phase 2, L1-L3, F1-F5, R1-R4) with fake providers: no network, no
// Ollama, no API key (T1). Privacy lock tests count the cloud calls: always zero (T2).
import { ApiError } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError, type ProviderErrorKind } from "../errors.js";
import { EXAMPLE_1, EXAMPLE_2 } from "../pii/corpus.js";
import { GEMINI_DEFAULT_MODEL, GeminiProvider, type GeminiModelsClient } from "../providers/gemini.js";
import { GROQ_DEFAULT_MODEL } from "../providers/groq.js";
import type { ChatRequest, ChatResponse, Provider, ProviderLocation } from "../types.js";
import { USD_PER_EUR, type PriceTable } from "./prices.js";
import { Router, RouterError, type ChatOptions, type CloudSlot, type RouterAlert, type RouterOptions } from "./router.js";

const LOCAL_MODEL = "qwen2.5:3b";
const USAGE = { inputTokens: 100, outputTokens: 50, cachedTokens: 0 };

const ask = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  maxTokens: 300,
  messages: [{ role: "user", content }],
  ...extra,
});
const SIMPLE = ask("What does an API gateway do?");
const COMPLEX = ask(EXAMPLE_2);
const LOCKED = ask(EXAMPLE_1);

/** What a fake provider does when called: answer (optionally with overrides) or throw. */
type Outcome = { reply?: Partial<ChatResponse> } | { throws: unknown };

const failWith = (kind: ProviderErrorKind, provider = "x", status?: number): Outcome => ({
  throws: new ProviderError({ kind, provider, status, message: `${provider}: ${kind}` }),
});

/** Every call to any fake, in order: provider names. */
let calls: string[] = [];

type FakeProvider = Provider & { readonly calls: ChatRequest[] };

function fake(name: string, location: ProviderLocation, model: string, outcome: Outcome = {}): FakeProvider {
  const received: ChatRequest[] = [];
  return {
    name,
    model,
    location,
    calls: received,
    async chat(request) {
      received.push(request);
      calls.push(name);
      if ("throws" in outcome) throw outcome.throws;
      return {
        text: `answer from ${name}`,
        stopReason: "end_turn",
        usage: USAGE,
        provider: name,
        model,
        latencyMs: 1,
        ...outcome.reply,
      };
    },
  };
}

/** A clock that moves 10 ms each time it is read. */
function clock(): () => number {
  let t = 0;
  return () => (t += 10);
}

interface Setup {
  ollama?: Outcome;
  groq?: Outcome | "not configured";
  gemini?: Outcome | "not configured";
  options?: Partial<RouterOptions>;
}

/** Ollama (local), then Groq and Gemini (cloud), wired as in production, all fakes. */
function setup(s: Setup = {}) {
  calls = [];
  const ollama = fake("ollama", "local", LOCAL_MODEL, s.ollama);
  const groq = fake("groq", "cloud", GROQ_DEFAULT_MODEL, s.groq === "not configured" ? {} : s.groq);
  const gemini = fake("gemini", "cloud", GEMINI_DEFAULT_MODEL, s.gemini === "not configured" ? {} : s.gemini);
  const alerts: RouterAlert[] = [];
  const cloud: CloudSlot[] = [
    { name: "groq", provider: s.groq === "not configured" ? undefined : groq },
    { name: "gemini", provider: s.gemini === "not configured" ? undefined : gemini },
  ];
  const router = new Router({ local: ollama, cloud, onAlert: (a) => alerts.push(a), now: clock(), ...s.options });
  const cloudCalls = () => groq.calls.length + gemini.calls.length;
  return { router, ollama, groq, gemini, alerts, cloudCalls };
}

/** Runs router.chat and returns the RouterError it threw (fails the test if it answered). */
async function routerError(promise: Promise<unknown>): Promise<RouterError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RouterError);
  return err as RouterError;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the spec's two examples", () => {
  it("example 1: an email and an IBAN lock the request to Ollama", async () => {
    const { router, cloudCalls } = setup();
    const res = await router.chat(LOCKED);

    expect(res.provider).toBe("ollama");
    expect(res.route).toMatchObject({
      privacyLock: true,
      piiTypes: ["email", "iban"],
      reason: "locked (pii: email, iban) -> ollama",
    });
    expect(cloudCalls()).toBe(0); // T2
  });

  it("example 2: complex, Groq rate-limited, Gemini answers", async () => {
    const { router } = setup({ groq: failWith("rate_limited", "groq", 429) });
    const res = await router.chat(COMPLEX);

    expect(res.provider).toBe("gemini");
    expect(res.route.reason).toBe("complex + groq failed (rate_limited) -> gemini");
  });
});

describe("F1: scan, lock, classify, build the candidates, walk", () => {
  it("a simple request without PII is answered by the first candidate, local", async () => {
    const { router } = setup();
    const res = await router.chat(SIMPLE);

    expect(res.text).toBe("answer from ollama");
    expect(res.route).toMatchObject({ privacyLock: false, piiTypes: [], difficulty: { level: "simple" } });
    expect(calls).toEqual(["ollama"]);
  });

  it("passes the request to the provider unchanged", async () => {
    const { router, groq } = setup();
    const request = ask(EXAMPLE_2, { system: "Be concise." });
    await router.chat(request);
    expect(groq.calls).toEqual([request]);
  });
});

describe("F2: candidate order", () => {
  it("simple: local, then Groq, then Gemini", async () => {
    const { router } = setup({ ollama: failWith("unreachable"), groq: failWith("server"), gemini: failWith("timeout") });
    await routerError(router.chat(SIMPLE));
    expect(calls).toEqual(["ollama", "groq", "gemini"]);
  });

  it("complex: Groq, then Gemini, then local", async () => {
    const { router } = setup({ ollama: failWith("unreachable"), groq: failWith("server"), gemini: failWith("timeout") });
    await routerError(router.chat(COMPLEX));
    expect(calls).toEqual(["groq", "gemini", "ollama"]);
  });

  it("complex: local answers as the last resort, and the reason says so (decision 1)", async () => {
    const { router } = setup({ groq: failWith("server"), gemini: failWith("timeout") });
    const res = await router.chat(COMPLEX);

    expect(res.provider).toBe("ollama");
    expect(res.route.reason).toBe("complex + groq failed (server) + gemini failed (timeout) -> ollama (last resort)");
  });

  it("simple: Groq answers when local is down", async () => {
    const { router } = setup({ ollama: failWith("unreachable") });
    const res = await router.chat(SIMPLE);
    expect(res.route.reason).toBe("simple + ollama failed (unreachable) -> groq");
  });

  it("locked: local only", async () => {
    const { router } = setup();
    await router.chat(LOCKED);
    expect(calls).toEqual(["ollama"]);
  });

  describe("C3: a provider that is not configured is left out and named in the route", () => {
    it("Gemini not configured: complex goes Groq, then local", async () => {
      const { router, gemini } = setup({ gemini: "not configured", groq: failWith("rate_limited") });
      const res = await router.chat(COMPLEX);

      expect(calls).toEqual(["groq", "ollama"]);
      expect(gemini.calls).toHaveLength(0);
      expect(res.route.notConfigured).toEqual(["gemini"]);
      expect(res.route.reason).toBe("complex + groq failed (rate_limited) -> ollama (last resort); not configured: gemini");
    });

    it("no cloud key at all: everything goes local, which is not an error", async () => {
      const { router } = setup({ groq: "not configured", gemini: "not configured" });
      const res = await router.chat(COMPLEX);

      expect(calls).toEqual(["ollama"]);
      expect(res.route.notConfigured).toEqual(["groq", "gemini"]);
      expect(res.route.reason).toBe("complex -> ollama (last resort); not configured: groq, gemini");
    });

    it("the reason line leaves it out when the request is locked (the cloud was never a candidate)", async () => {
      const { router } = setup({ gemini: "not configured" });
      const res = await router.chat(LOCKED);
      expect(res.route.notConfigured).toEqual(["gemini"]);
      expect(res.route.reason).toBe("locked (pii: email, iban) -> ollama");
    });
  });
});

describe("L1: a request with PII only goes to local providers (T2: zero cloud calls)", () => {
  it.each<[string, ChatRequest]>([
    ["email + IBAN in the message (example 1)", LOCKED],
    ["PII in the system prompt (P2)", ask(EXAMPLE_2, { system: "Escalate to ops@acme.fr" })],
    [
      "PII in an earlier message (P2)",
      {
        maxTokens: 100,
        messages: [
          { role: "user", content: "My card is 4111 1111 1111 1111." },
          { role: "assistant", content: "Noted." },
          { role: "user", content: "Compare Redis and Memcached, with pros and cons." },
        ],
      },
    ],
    ["a phone number", ask("Call me on +33 6 12 34 56 78 about the outage")],
  ])("%s", async (_label, request) => {
    const { router, cloudCalls } = setup();
    const res = await router.chat(request);

    expect(res.route.privacyLock).toBe(true);
    expect(res.provider).toBe("ollama");
    expect(cloudCalls()).toBe(0);
  });

  it("an internal term from config locks the request (P10)", async () => {
    const { router, cloudCalls } = setup({ options: { internalTerms: ["Project Falcon"] } });
    const res = await router.chat(ask("Compare designs for project falcon, step by step"));

    expect(res.route).toMatchObject({ privacyLock: true, piiTypes: ["internal_term"] });
    expect(cloudCalls()).toBe(0);
  });

  it("difficulty cannot unlock it: complex on every rule, still local", async () => {
    const { router, cloudCalls } = setup();
    const request = ask(`${EXAMPLE_1} Why? Compare, step by step:\n\`\`\`\nlog\n\`\`\`\n${"x".repeat(2_000)}`, {
      maxTokens: 4_000,
    });
    const res = await router.chat(request);

    expect(res.route.difficulty.level).toBe("complex");
    expect(res.route.difficulty.reasons).toHaveLength(4);
    expect(res.route.privacyLock).toBe(true);
    expect(calls).toEqual(["ollama"]);
    expect(cloudCalls()).toBe(0);
  });

  it("caller options cannot unlock it: forceLocal false, or an unknown forceCloud", async () => {
    const { router, cloudCalls } = setup();
    await router.chat(LOCKED, { forceLocal: false });
    await router.chat(LOCKED, { forceCloud: true } as ChatOptions);
    expect(calls).toEqual(["ollama", "ollama"]);
    expect(cloudCalls()).toBe(0);
  });

  it("cost cannot unlock it: a free local model and pricey cloud prices change nothing", async () => {
    const prices: PriceTable = {
      groq: { [GROQ_DEFAULT_MODEL]: { inputUsdPerMTok: 0, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 0, freeTier: true } },
    };
    const { router, cloudCalls } = setup({ options: { prices } });
    await router.chat(LOCKED);
    expect(cloudCalls()).toBe(0);
  });
});

describe("L2: locked and the local provider fails -> privacy_lock, never the cloud (T2)", () => {
  it.each<ProviderErrorKind>(["unreachable", "timeout", "rate_limited", "server", "auth", "bad_request", "unknown"])(
    "local fails with %s",
    async (kind) => {
      const { router, cloudCalls } = setup({ ollama: failWith(kind, "ollama") });
      const err = await routerError(router.chat(LOCKED));

      expect(err.kind).toBe("privacy_lock");
      expect(err.cause).toBeInstanceOf(ProviderError);
      expect(err.cause.kind).toBe(kind);
      expect(err.route.attempts.map((a) => [a.provider, a.outcome])).toEqual([["ollama", kind]]);
      expect(err.route.reason).toBe(`locked (pii: email, iban) + ollama failed (${kind}): locked, never sent to the cloud`);
      expect(calls).toEqual(["ollama"]);
      expect(cloudCalls()).toBe(0);
    },
  );

  it("local throws something that is not a ProviderError: still privacy_lock, still no cloud", async () => {
    const { router, cloudCalls } = setup({ ollama: { throws: new TypeError("boom") } });
    const err = await routerError(router.chat(LOCKED));

    expect(err.kind).toBe("privacy_lock");
    expect(err.cause).toMatchObject({ name: "ProviderError", kind: "unknown", provider: "ollama" });
    expect(cloudCalls()).toBe(0);
  });
});

describe("L3: forceLocal locks a request without PII", () => {
  it("goes local only, and the route says why", async () => {
    const { router, cloudCalls } = setup();
    const res = await router.chat(COMPLEX, { forceLocal: true });

    expect(res.provider).toBe("ollama");
    expect(res.route).toMatchObject({ privacyLock: true, piiTypes: [], reason: "locked (forceLocal) -> ollama" });
    expect(cloudCalls()).toBe(0);
  });

  it("local down: privacy_lock, zero cloud calls", async () => {
    const { router, cloudCalls } = setup({ ollama: failWith("unreachable", "ollama") });
    const err = await routerError(router.chat(SIMPLE, { forceLocal: true }));

    expect(err.kind).toBe("privacy_lock");
    expect(err.route.reason).toBe("locked (forceLocal) + ollama failed (unreachable): locked, never sent to the cloud");
    expect(cloudCalls()).toBe(0);
  });
});

describe("L4 at the router: the local slot must be local", () => {
  it("refuses a local provider whose location is cloud", () => {
    expect(() => new Router({ local: fake("groq", "cloud", GROQ_DEFAULT_MODEL) })).toThrow(/not "local"/);
  });

  it("refuses a provider in a cloud slot whose location is local", () => {
    const local = fake("ollama", "local", LOCAL_MODEL);
    const other = fake("lmstudio", "local", "m");
    expect(() => new Router({ local, cloud: [{ name: "lmstudio", provider: other }] })).toThrow(/not "cloud"/);
  });
});

describe("F3: one call per candidate; retryable moves on, non-retryable stops", () => {
  it.each<ProviderErrorKind>(["timeout", "unreachable", "rate_limited", "server"])(
    "retryable %s: the next candidate is tried",
    async (kind) => {
      const { router, groq, gemini } = setup({ groq: failWith(kind, "groq") });
      const res = await router.chat(COMPLEX);

      expect(res.provider).toBe("gemini");
      expect(groq.calls).toHaveLength(1);
      expect(gemini.calls).toHaveLength(1);
    },
  );

  it.each<ProviderErrorKind>(["bad_request", "unknown", "auth"])(
    "non-retryable %s: RouterError stopped, with that error as cause, nothing else called",
    async (kind) => {
      const thrown = failWith(kind, "groq");
      const { router, gemini, ollama } = setup({ groq: thrown });
      const err = await routerError(router.chat(COMPLEX));

      expect(err.kind).toBe("stopped");
      expect(err.cause).toBe((thrown as { throws: unknown }).throws);
      expect(err.route.reason).toBe(`complex + groq failed (${kind}): stopped, not retryable`);
      expect(gemini.calls).toHaveLength(0);
      expect(ollama.calls).toHaveLength(0);
    },
  );

  it("a provider that throws a non-ProviderError is an unknown failure: stopped", async () => {
    const { router, gemini } = setup({ groq: { throws: new Error("SDK bug") } });
    const err = await routerError(router.chat(COMPLEX));

    expect(err.kind).toBe("stopped");
    expect(err.cause).toMatchObject({ name: "ProviderError", kind: "unknown", provider: "groq" });
    expect(gemini.calls).toHaveLength(0);
  });

  describe("an auth error is also an alert", () => {
    it("calls onAlert once, with the provider, model and status", async () => {
      const { router, alerts } = setup({ groq: failWith("auth", "groq", 401) });
      const err = await routerError(router.chat(COMPLEX));

      expect(alerts).toEqual([
        { kind: "auth", provider: "groq", model: GROQ_DEFAULT_MODEL, status: 401, error: err.cause },
      ]);
    });

    it("no alert for the other kinds", async () => {
      const { router, alerts } = setup({ groq: failWith("rate_limited"), gemini: failWith("bad_request", "gemini", 400) });
      await routerError(router.chat(COMPLEX));
      expect(alerts).toEqual([]);
    });

    it("by default, writes one console.warn line naming the provider", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      calls = [];
      const router = new Router({
        local: fake("ollama", "local", LOCAL_MODEL),
        cloud: [{ name: "groq", provider: fake("groq", "cloud", GROQ_DEFAULT_MODEL, failWith("auth", "groq", 401)) }],
      });
      await routerError(router.chat(COMPLEX));

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/ALERT groq .*auth, HTTP 401/);
    });

    it("decision 9: Gemini's HTTP 400 for a wrong key raises the alert too (real adapter, fake SDK client)", async () => {
      const key = "AIza_test_not_a_real_key_0123456789";
      const body = JSON.stringify({
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
        },
      });
      const client: GeminiModelsClient = {
        models: {
          generateContent: async () => {
            throw new ApiError({ message: body, status: 400 });
          },
        },
      };
      const alerts: RouterAlert[] = [];
      const router = new Router({
        local: fake("ollama", "local", LOCAL_MODEL),
        cloud: [
          { name: "groq", provider: fake("groq", "cloud", GROQ_DEFAULT_MODEL, failWith("rate_limited", "groq", 429)) },
          { name: "gemini", provider: new GeminiProvider({ apiKey: key, client }) },
        ],
        onAlert: (a) => alerts.push(a),
      });
      const err = await routerError(router.chat(COMPLEX));

      expect(err.kind).toBe("stopped");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: "auth", provider: "gemini", status: 400 });
      expect(JSON.stringify(err.route)).not.toContain(key);
    });
  });
});

describe("F4: every candidate failed with a retryable error -> exhausted", () => {
  it("lists every attempt and every error, in order", async () => {
    const { router } = setup({
      groq: failWith("rate_limited", "groq"),
      gemini: failWith("server", "gemini"),
      ollama: failWith("unreachable", "ollama"),
    });
    const err = await routerError(router.chat(COMPLEX));

    expect(err.kind).toBe("exhausted");
    expect(err.errors.map((e) => [e.provider, e.kind])).toEqual([
      ["groq", "rate_limited"],
      ["gemini", "server"],
      ["ollama", "unreachable"],
    ]);
    expect(err.cause).toBe(err.errors[2]);
    expect(err.route.attempts.map((a) => [a.provider, a.outcome])).toEqual([
      ["groq", "rate_limited"],
      ["gemini", "server"],
      ["ollama", "unreachable"],
    ]);
    expect(err.route.reason).toBe(
      "complex + groq failed (rate_limited) + gemini failed (server) + ollama failed (unreachable): every candidate failed",
    );
  });
});

describe("F5: never sleeps, never calls the same provider twice", () => {
  it("walks the whole list without any timer", async () => {
    vi.useFakeTimers(); // a setTimeout in the walk would never fire, and the test would hang
    const { router } = setup({ groq: failWith("rate_limited"), gemini: failWith("server") });
    const res = await router.chat(COMPLEX);

    expect(res.provider).toBe("ollama");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("each provider is called once even when every one fails", async () => {
    const { router, ollama, groq, gemini } = setup({
      ollama: failWith("timeout"),
      groq: failWith("timeout"),
      gemini: failWith("timeout"),
    });
    await routerError(router.chat(SIMPLE));
    expect([ollama.calls.length, groq.calls.length, gemini.calls.length]).toEqual([1, 1, 1]);
  });

  it.each<[string, () => Router]>([
    [
      "the local provider again in a cloud slot",
      () => new Router({ local: fake("ollama", "local", "m"), cloud: [{ name: "ollama", provider: undefined }] }),
    ],
    [
      "two cloud slots with the same name",
      () =>
        new Router({
          local: fake("ollama", "local", "m"),
          cloud: [
            { name: "groq", provider: fake("groq", "cloud", "a") },
            { name: "groq", provider: fake("groq", "cloud", "b") },
          ],
        }),
    ],
  ])("refuses %s", (_label, build) => {
    expect(build).toThrow(/listed twice/);
  });

  it("refuses a slot whose name is not its provider's", () => {
    const local = fake("ollama", "local", "m");
    expect(() => new Router({ local, cloud: [{ name: "groq", provider: fake("gemini", "cloud", "g") }] })).toThrow(
      /slot "groq" holds the provider "gemini"/,
    );
  });
});

describe("R1: the response carries the route record", () => {
  it("every field, for example 2 with Groq rate-limited", async () => {
    const { router } = setup({ groq: failWith("rate_limited", "groq", 429) });
    const res = await router.chat(COMPLEX);

    // The clock moves 10 ms per read: start 10, Groq 20-30, Gemini 40-50, end 60.
    expect(res).toEqual({
      text: "answer from gemini",
      stopReason: "end_turn",
      usage: USAGE,
      provider: "gemini",
      model: GEMINI_DEFAULT_MODEL,
      latencyMs: 1,
      route: {
        privacyLock: false,
        piiTypes: [],
        difficulty: { level: "complex", reasons: ["analysis keyword (compare, pros and cons)"] },
        notConfigured: [],
        attempts: [
          { provider: "groq", model: GROQ_DEFAULT_MODEL, location: "cloud", outcome: "rate_limited", latencyMs: 10, freeTier: true },
          { provider: "gemini", model: GEMINI_DEFAULT_MODEL, location: "cloud", outcome: "ok", latencyMs: 10, freeTier: true },
        ],
        reason: "complex + groq failed (rate_limited) -> gemini",
        // (100 x 0.30 + 50 x 2.50) / 1M USD
        estimatedCostEur: expect.closeTo(0.000155 / USD_PER_EUR, 12),
        totalLatencyMs: 50,
      },
    });
  });

  it("measures latency with the router's clock, failures included", async () => {
    const { router } = setup({ ollama: failWith("unreachable") });
    const res = await router.chat(SIMPLE);
    expect(res.route.attempts.map((a) => a.latencyMs)).toEqual([10, 10]);
  });
});

describe("R2: the route never holds message text or PII", () => {
  const secrets = ["jean", "dupont", "acme", "FR76", "3000 6000", "invoices", "Redis", "Memcached", "falcon", "Escalate"];
  const expectClean = (value: unknown) => {
    const json = JSON.stringify(value).toLowerCase();
    for (const secret of secrets) expect(json).not.toContain(secret.toLowerCase());
  };

  it("on a locked success", async () => {
    const { router } = setup({ options: { internalTerms: ["Project Falcon"] } });
    const res = await router.chat(ask(`${EXAMPLE_1} Project Falcon`, { system: "Escalate to ops@acme.fr" }));
    expect(res.route.piiTypes).toEqual(["email", "iban", "internal_term"]);
    expectClean(res.route);
  });

  it("on a cloud success", async () => {
    const { router } = setup({ groq: failWith("rate_limited") });
    expectClean((await router.chat(COMPLEX)).route);
  });

  it("on a failure: the RouterError's route and message", async () => {
    const { router } = setup({ ollama: failWith("unreachable", "ollama") });
    const err = await routerError(router.chat(LOCKED));
    expectClean(err.route);
    expectClean(err.message);
  });
});

describe("R3: estimated cost on the route", () => {
  it("a local answer costs 0 and is not a free tier", async () => {
    const { router } = setup();
    const res = await router.chat(SIMPLE);
    expect(res.route.estimatedCostEur).toBe(0);
    expect(res.route.attempts[0]?.freeTier).toBe(false);
  });

  it("a cloud answer: paid list price even on a free tier, and freeTier true", async () => {
    const { router } = setup();
    const res = await router.chat(COMPLEX, {});
    // Groq: (100 x 0.33 + 50 x 0.71) / 1M USD
    expect(res.route.estimatedCostEur).toBeCloseTo(0.0000685 / USD_PER_EUR, 12);
    expect(res.route.attempts[0]).toMatchObject({ provider: "groq", freeTier: true });
  });

  it("cached tokens use the cached price", async () => {
    const { router } = setup({ groq: { reply: { usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 1_000_000 } } } });
    const res = await router.chat(COMPLEX);
    expect(res.route.estimatedCostEur).toBeCloseTo(0.17 / USD_PER_EUR, 12);
  });

  it("a cloud model missing from the price table: null, and not a free tier", async () => {
    calls = [];
    const router = new Router({
      local: fake("ollama", "local", LOCAL_MODEL),
      cloud: [{ name: "groq", provider: fake("groq", "cloud", "some-new-model") }],
    });
    const res = await router.chat(COMPLEX);
    expect(res.route.estimatedCostEur).toBeNull();
    expect(res.route.attempts[0]?.freeTier).toBe(false);
  });

  it("takes the price table and rate from the options", async () => {
    const prices: PriceTable = {
      groq: { [GROQ_DEFAULT_MODEL]: { inputUsdPerMTok: 10, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 20, freeTier: false } },
    };
    const { router } = setup({ options: { prices, usdPerEur: 2 } });
    const res = await router.chat(COMPLEX);
    // (100 x 10 + 50 x 20) / 1M = 0.002 USD, at 2 USD per EUR
    expect(res.route.estimatedCostEur).toBeCloseTo(0.001, 12);
    expect(res.route.attempts[0]?.freeTier).toBe(false);
  });

  it("nothing answered: 0", async () => {
    const { router } = setup({ ollama: failWith("unreachable", "ollama") });
    const err = await routerError(router.chat(LOCKED));
    expect(err.route.estimatedCostEur).toBe(0);
  });
});

describe("R4: every RouterError carries the partial route record", () => {
  it.each<[string, Setup, ChatRequest]>([
    ["privacy_lock", { ollama: failWith("unreachable", "ollama") }, LOCKED],
    ["stopped", { groq: failWith("bad_request", "groq") }, COMPLEX],
    ["exhausted", { groq: failWith("server"), gemini: failWith("server"), ollama: failWith("server") }, COMPLEX],
  ])("%s", async (kind, s, request) => {
    const { router } = setup(s);
    const err = await routerError(router.chat(request));

    expect(err.kind).toBe(kind);
    expect(err.name).toBe("RouterError");
    expect(err.message).toContain(err.route.reason);
    expect(err.route).toEqual({
      privacyLock: kind === "privacy_lock",
      piiTypes: kind === "privacy_lock" ? ["email", "iban"] : [],
      difficulty: expect.objectContaining({ level: kind === "privacy_lock" ? "simple" : "complex" }),
      notConfigured: [],
      attempts: expect.arrayContaining([expect.objectContaining({ outcome: expect.not.stringMatching(/^ok$/) })]),
      reason: expect.any(String),
      estimatedCostEur: 0,
      totalLatencyMs: expect.any(Number),
    });
    expect(err.route.attempts).toHaveLength(err.errors.length);
  });
});
