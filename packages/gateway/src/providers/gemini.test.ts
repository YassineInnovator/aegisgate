// Unit tests for GeminiProvider (C1-C8). A fake client is injected: no network, no key (T1).
import { inspect } from "node:util";
import { ApiError, type GenerateContentParameters, type GenerateContentResponse } from "@google/genai";
import { describe, expect, it } from "vitest";
import { ProviderError } from "../errors.js";
import type { ChatRequest, Provider } from "../types.js";
import { GEMINI_DEFAULT_MODEL, GeminiProvider, geminiProviderFromEnv, type GeminiModelsClient } from "./gemini.js";

const MODEL = "gemini-3.5-flash-lite";
const FAKE_KEY = "AIza_test_not_a_real_key_0123456789";
const REQUEST: ChatRequest = {
  maxTokens: 300,
  messages: [{ role: "user", content: "Compare Redis and Memcached for our session cache." }],
};

/** A GenerateContentResponse as the SDK returns it; only the fields the adapter reads matter. */
function response(overrides: { finishReason?: unknown; parts?: unknown } & Record<string, unknown> = {}) {
  const { finishReason, parts = [{ text: "Redis persists; Memcached is simpler." }], ...rest } = overrides;
  return {
    candidates: [
      { index: 0, content: { role: "model", parts }, finishReason: "finishReason" in overrides ? finishReason : "STOP" },
    ],
    usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
    modelVersion: MODEL,
    ...rest,
  } as unknown as GenerateContentResponse;
}

/** Fake client: records every call, then returns `reply` (default: response()) or throws `throws`. */
function fakeClient(outcome: { reply?: GenerateContentResponse; throws?: unknown } = {}) {
  const calls: GenerateContentParameters[] = [];
  const client: GeminiModelsClient = {
    models: {
      async generateContent(params) {
        calls.push(params);
        if ("throws" in outcome) throw outcome.throws;
        return outcome.reply ?? response();
      },
    },
  };
  return { client, calls };
}

const gemini = (client: GeminiModelsClient, extra: { now?: () => number } = {}) =>
  new GeminiProvider({ model: MODEL, client, ...extra });

describe("GeminiProvider", () => {
  describe("C1: Provider contract, cloud, no SDK type out", () => {
    it("implements Provider and is cloud", () => {
      const provider: Provider = gemini(fakeClient().client);
      expect(provider.name).toBe("gemini");
      expect(provider.model).toBe(MODEL);
      expect(provider.location).toBe("cloud");
    });

    it("returns AegisGate's ChatResponse and nothing else", async () => {
      const ticks = [1_000, 1_400];
      const res = await gemini(fakeClient().client, { now: () => ticks.shift() ?? Number.NaN }).chat(REQUEST);

      expect(res).toStrictEqual({
        text: "Redis persists; Memcached is simpler.",
        stopReason: "end_turn",
        usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 0 },
        provider: "gemini",
        model: MODEL,
        latencyMs: 400,
      });
    });

    it("joins the text parts of the first candidate, thoughts and other parts left out", async () => {
      const reply = response({
        parts: [
          { text: "Let me think about caching...", thought: true },
          { text: "Redis: persistence. " },
          { functionCall: { name: "get_metrics", args: {} } },
          { text: "Memcached: simplicity." },
        ],
      });
      const res = await gemini(fakeClient({ reply }).client).chat(REQUEST);
      expect(res.text).toBe("Redis: persistence. Memcached: simplicity.");
    });

    it("falls back to the configured model when the response has no modelVersion", async () => {
      const res = await gemini(fakeClient({ reply: response({ modelVersion: undefined }) }).client).chat(REQUEST);
      expect(res.model).toBe(MODEL);
    });
  });

  describe("C8: request sent to the SDK", () => {
    it("sends model, contents and maxOutputTokens, and no systemInstruction when none is given", async () => {
      const { client, calls } = fakeClient();
      await gemini(client).chat(REQUEST);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toStrictEqual({
        model: MODEL,
        contents: [{ role: "user", parts: [{ text: "Compare Redis and Memcached for our session cache." }] }],
        config: { maxOutputTokens: 300 },
      });
    });

    it("sends assistant messages as role model, and system as systemInstruction", async () => {
      const { client, calls } = fakeClient();
      await gemini(client).chat({
        maxTokens: 50,
        system: "Be concise.",
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello." },
          { role: "user", content: "Redis or Memcached?" },
        ],
      });

      expect(calls[0]?.contents).toStrictEqual([
        { role: "user", parts: [{ text: "Hi" }] },
        { role: "model", parts: [{ text: "Hello." }] },
        { role: "user", parts: [{ text: "Redis or Memcached?" }] },
      ]);
      expect(calls[0]?.config).toStrictEqual({ maxOutputTokens: 50, systemInstruction: "Be concise." });
    });
  });

  describe("C2: config and keys", () => {
    it("defaults to GEMINI_DEFAULT_MODEL", () => {
      expect(new GeminiProvider({ client: fakeClient().client }).model).toBe(GEMINI_DEFAULT_MODEL);
    });

    it("never exposes the key: not in console.log, not in JSON", () => {
      const provider = new GeminiProvider({ apiKey: FAKE_KEY }); // real SDK client, no call made
      expect(inspect(provider, { depth: Infinity, showHidden: true })).not.toContain(FAKE_KEY);
      expect(JSON.stringify(provider)).not.toContain(FAKE_KEY);
    });

    it("masks the key if an SDK error message ever contains it", async () => {
      const thrown = new ApiError({ message: `key ${FAKE_KEY} rejected`, status: 400 });
      const { client } = fakeClient({ throws: thrown });
      const err = await new GeminiProvider({ apiKey: FAKE_KEY, client }).chat(REQUEST).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).not.toContain(FAKE_KEY);
    });
  });

  describe("C3: a missing key means not configured", () => {
    it.each([
      ["no variable", {}],
      ["empty", { GEMINI_API_KEY: "" }],
      ["blank", { GEMINI_API_KEY: "   " }],
    ])("%s -> undefined, no error", (_label, env) => {
      expect(geminiProviderFromEnv(env)).toBeUndefined();
    });

    it("with a key -> a provider on the default model", () => {
      const provider = geminiProviderFromEnv({ GEMINI_API_KEY: FAKE_KEY });
      expect(provider).toBeInstanceOf(GeminiProvider);
      expect(provider?.model).toBe(GEMINI_DEFAULT_MODEL);
    });

    it("GEMINI_MODEL overrides the default model", () => {
      expect(geminiProviderFromEnv({ GEMINI_API_KEY: FAKE_KEY, GEMINI_MODEL: "gemini-3.6-flash" })?.model).toBe(
        "gemini-3.6-flash",
      );
    });

    it("the constructor itself refuses to run without a key or a client", () => {
      expect(() => new GeminiProvider({})).toThrow(/geminiProviderFromEnv/);
    });
  });

  describe("C5: every failure is a ProviderError, via the shared table", () => {
    const status = (code: number) => new ApiError({ message: `{"error":{"code":${code}}}`, status: code });
    const fetchFailed = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") });

    it.each([
      ["timeout (request aborted)", new DOMException("This operation was aborted", "AbortError"), "timeout", true],
      ["network failure", fetchFailed, "unreachable", true],
      ["429", status(429), "rate_limited", true],
      ["500", status(500), "server", true],
      ["503", status(503), "server", true],
      ["401", status(401), "auth", false],
      ["403", status(403), "auth", false],
      ["400", status(400), "bad_request", false],
      ["404", status(404), "bad_request", false],
      ["other TypeError", new TypeError("x is not a function"), "unknown", false],
      ["plain Error", new Error("exception parsing stream chunk"), "unknown", false],
      ["non-Error throw", "boom", "unknown", false],
    ])("%s -> %s (retryable: %s)", async (_label, thrown, kind, retryable) => {
      const { client, calls } = fakeClient({ throws: thrown });
      const err = await gemini(client).chat(REQUEST).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind, retryable, provider: "gemini" });
      expect((err as ProviderError).cause).toBe(thrown);
      expect(calls).toHaveLength(1); // C4: the adapter itself never retries
    });

    it("keeps the HTTP status", async () => {
      const err = await gemini(fakeClient({ throws: status(429) }).client).chat(REQUEST).catch((e: unknown) => e);
      expect((err as ProviderError).status).toBe(429);
    });
  });

  describe("decision 9: a key Gemini rejects with HTTP 400 is an auth failure", () => {
    // The body Gemini sends for a wrong key; the SDK puts it, JSON-encoded, in ApiError.message.
    const body = (reason: string, message: string) =>
      JSON.stringify({
        error: {
          code: 400,
          message,
          status: "INVALID_ARGUMENT",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com" }],
        },
      });

    it.each([
      ["invalid key", body("API_KEY_INVALID", "API key not valid. Please pass a valid API key.")],
      ["expired key", body("API_KEY_EXPIRED", "API key expired. Please renew the API key.")],
    ])("%s -> auth, not retryable, status 400 kept, key masked", async (_label, message) => {
      const thrown = new ApiError({ message: `${message} ${FAKE_KEY}`, status: 400 });
      const err = await new GeminiProvider({ apiKey: FAKE_KEY, client: fakeClient({ throws: thrown }).client })
        .chat(REQUEST)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind: "auth", retryable: false, status: 400, provider: "gemini" });
      expect((err as ProviderError).cause).toBe(thrown);
      expect((err as ProviderError).message).not.toContain(FAKE_KEY);
    });

    it("any other 400 stays bad_request (decision 5)", async () => {
      const thrown = new ApiError({ message: body("BAD_REQUEST", "The input token count exceeds the limit."), status: 400 });
      const err = await gemini(fakeClient({ throws: thrown }).client).chat(REQUEST).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: "bad_request", status: 400 });
    });
  });

  describe("C6: stop reasons", () => {
    it.each([
      ["STOP", "end_turn"],
      ["MAX_TOKENS", "max_tokens"],
      ["SAFETY", "other"],
      ["RECITATION", "other"],
      ["PROHIBITED_CONTENT", "other"],
      ["SPII", "other"],
      ["BLOCKLIST", "other"],
      ["MALFORMED_FUNCTION_CALL", "other"],
      ["OTHER", "other"],
      ["FINISH_REASON_UNSPECIFIED", "other"],
      [undefined, "other"],
    ])("%s -> %s", async (finishReason, expected) => {
      const { client } = fakeClient({ reply: response({ finishReason }) });
      expect((await gemini(client).chat(REQUEST)).stopReason).toBe(expected);
    });

    it("a blocked prompt (no candidate) -> other, empty text, not an error", async () => {
      const reply = response({ candidates: undefined, promptFeedback: { blockReason: "SAFETY" } });
      const res = await gemini(fakeClient({ reply }).client).chat(REQUEST);
      expect(res).toMatchObject({ stopReason: "other", text: "" });
    });
  });

  describe("C7: usage", () => {
    it("inputTokens excludes the cached tokens counted inside promptTokenCount", async () => {
      const reply = response({
        usageMetadata: { promptTokenCount: 5_000, cachedContentTokenCount: 4_096, candidatesTokenCount: 90, totalTokenCount: 5_090 },
      });
      const res = await gemini(fakeClient({ reply }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 904, outputTokens: 90, cachedTokens: 4_096 });
    });

    it("output = candidates + thoughts", async () => {
      const reply = response({
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 40, thoughtsTokenCount: 110, totalTokenCount: 170 },
      });
      const res = await gemini(fakeClient({ reply }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 20, outputTokens: 150, cachedTokens: 0 });
    });

    it("zeros when the response has no usageMetadata", async () => {
      const res = await gemini(fakeClient({ reply: response({ usageMetadata: undefined }) }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
    });
  });
});
