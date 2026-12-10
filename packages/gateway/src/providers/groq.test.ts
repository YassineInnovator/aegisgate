// Unit tests for GroqProvider (C1-C7). A fake client is injected: no network, no key (T1).
import { inspect } from "node:util";
import Groq from "groq-sdk";
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from "groq-sdk/resources/chat/completions";
import { describe, expect, it } from "vitest";
import { ProviderError } from "../errors.js";
import type { ChatRequest, Provider } from "../types.js";
import { GROQ_DEFAULT_MODEL, GroqProvider, groqProviderFromEnv, type GroqChatClient } from "./groq.js";

const MODEL = "openai/gpt-oss-120b";
const FAKE_KEY = "gsk_test_not_a_real_key_0123456789";
const REQUEST: ChatRequest = {
  maxTokens: 300,
  messages: [{ role: "user", content: "Compare Redis and Memcached for our session cache." }],
};

/** A ChatCompletion as the SDK returns it; only the fields the adapter reads matter. */
function completion(overrides: { finish_reason?: unknown; content?: unknown } & Record<string, unknown> = {}) {
  const { finish_reason = "stop", content = "Redis persists; Memcached is simpler.", ...rest } = overrides;
  return {
    id: "chatcmpl_test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [{ index: 0, finish_reason, logprobs: null, message: { role: "assistant", content } }],
    usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
    ...rest,
  } as unknown as ChatCompletion;
}

/** Fake client: records every call, then returns `reply` (default: completion()) or throws `throws`. */
function fakeClient(outcome: { reply?: ChatCompletion; throws?: unknown } = {}) {
  const calls: ChatCompletionCreateParamsNonStreaming[] = [];
  const client: GroqChatClient = {
    chat: {
      completions: {
        async create(params) {
          calls.push(params);
          if ("throws" in outcome) throw outcome.throws;
          return outcome.reply ?? completion();
        },
      },
    },
  };
  return { client, calls };
}

const groq = (client: GroqChatClient, extra: { now?: () => number } = {}) =>
  new GroqProvider({ model: MODEL, client, ...extra });

describe("GroqProvider", () => {
  describe("C1: Provider contract, cloud, no SDK type out", () => {
    it("implements Provider and is cloud", () => {
      const provider: Provider = groq(fakeClient().client);
      expect(provider.name).toBe("groq");
      expect(provider.model).toBe(MODEL);
      expect(provider.location).toBe("cloud");
    });

    it("returns AegisGate's ChatResponse and nothing else", async () => {
      const ticks = [1_000, 1_250];
      const res = await groq(fakeClient().client, { now: () => ticks.shift() ?? Number.NaN }).chat(REQUEST);

      expect(res).toStrictEqual({
        text: "Redis persists; Memcached is simpler.",
        stopReason: "end_turn",
        usage: { inputTokens: 30, outputTokens: 12, cachedTokens: 0 },
        provider: "groq",
        model: MODEL,
        latencyMs: 250,
      });
    });

    it("sends model, max_completion_tokens and messages, and no system when none is given", async () => {
      const { client, calls } = fakeClient();
      await groq(client).chat(REQUEST);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toStrictEqual({
        model: MODEL,
        max_completion_tokens: 300,
        messages: [{ role: "user", content: "Compare Redis and Memcached for our session cache." }],
      });
    });

    it("sends system as the first message, then the conversation in order", async () => {
      const { client, calls } = fakeClient();
      await groq(client).chat({
        maxTokens: 50,
        system: "Be concise.",
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hello." },
          { role: "user", content: "Redis or Memcached?" },
        ],
      });

      expect(calls[0]?.messages).toStrictEqual([
        { role: "system", content: "Be concise." },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello." },
        { role: "user", content: "Redis or Memcached?" },
      ]);
    });

    it("falls back to the configured model when the response has none", async () => {
      const res = await groq(fakeClient({ reply: completion({ model: "" }) }).client).chat(REQUEST);
      expect(res.model).toBe(MODEL);
    });

    it("returns empty text when the model sent no content", async () => {
      const res = await groq(fakeClient({ reply: completion({ content: null }) }).client).chat(REQUEST);
      expect(res.text).toBe("");
    });
  });

  describe("C2: config and keys", () => {
    it("defaults to GROQ_DEFAULT_MODEL", () => {
      expect(new GroqProvider({ client: fakeClient().client }).model).toBe(GROQ_DEFAULT_MODEL);
    });

    it("never exposes the key: not in console.log, not in JSON", () => {
      const provider = new GroqProvider({ apiKey: FAKE_KEY }); // real SDK client, no call made
      expect(inspect(provider, { depth: Infinity, showHidden: true })).not.toContain(FAKE_KEY);
      expect(JSON.stringify(provider)).not.toContain(FAKE_KEY);
    });

    it("masks the key if an SDK error message ever contains it", async () => {
      const thrown = new Groq.APIConnectionError({ message: `connect failed for key ${FAKE_KEY}` });
      const { client } = fakeClient({ throws: thrown });
      const err = await new GroqProvider({ apiKey: FAKE_KEY, client }).chat(REQUEST).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).message).not.toContain(FAKE_KEY);
    });
  });

  describe("C3: a missing key means not configured", () => {
    it.each([
      ["no variable", {}],
      ["empty", { GROQ_API_KEY: "" }],
      ["blank", { GROQ_API_KEY: "   " }],
    ])("%s -> undefined, no error", (_label, env) => {
      expect(groqProviderFromEnv(env)).toBeUndefined();
    });

    it("with a key -> a provider on the default model", () => {
      const provider = groqProviderFromEnv({ GROQ_API_KEY: FAKE_KEY });
      expect(provider).toBeInstanceOf(GroqProvider);
      expect(provider?.model).toBe(GROQ_DEFAULT_MODEL);
    });

    it("GROQ_MODEL overrides the default model", () => {
      expect(groqProviderFromEnv({ GROQ_API_KEY: FAKE_KEY, GROQ_MODEL: "openai/gpt-oss-20b" })?.model).toBe(
        "openai/gpt-oss-20b",
      );
    });

    it("the constructor itself refuses to run without a key or a client", () => {
      expect(() => new GroqProvider({ apiKey: "  " })).toThrow(/groqProviderFromEnv/);
    });
  });

  describe("C5: every failure is a ProviderError, via the shared table", () => {
    const status = (code: number) => Groq.APIError.generate(code, { error: { message: "m" } }, "m", new Headers());

    it.each([
      ["connection timeout", new Groq.APIConnectionTimeoutError(), "timeout", true],
      ["connection error", new Groq.APIConnectionError({ message: "ECONNREFUSED" }), "unreachable", true],
      ["429", status(429), "rate_limited", true],
      ["500", status(500), "server", true],
      ["503", status(503), "server", true],
      ["401", status(401), "auth", false],
      ["403", status(403), "auth", false],
      ["400", status(400), "bad_request", false],
      ["404", status(404), "bad_request", false],
      ["413", status(413), "bad_request", false],
      ["422", status(422), "bad_request", false],
      ["user abort", new Groq.APIUserAbortError(), "unknown", false],
      ["plain Error", new Error("boom"), "unknown", false],
      ["non-Error throw", "boom", "unknown", false],
    ])("%s -> %s (retryable: %s)", async (_label, thrown, kind, retryable) => {
      const { client, calls } = fakeClient({ throws: thrown });
      const err = await groq(client).chat(REQUEST).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind, retryable, provider: "groq" });
      expect((err as ProviderError).cause).toBe(thrown);
      expect(calls).toHaveLength(1); // C4: the adapter itself never retries
    });

    it("keeps the HTTP status", async () => {
      const err = await groq(fakeClient({ throws: status(429) }).client).chat(REQUEST).catch((e: unknown) => e);
      expect((err as ProviderError).status).toBe(429);
    });
  });

  describe("C6: stop reasons", () => {
    it.each([
      ["stop", "end_turn"],
      ["length", "max_tokens"],
      ["tool_calls", "tool_use"],
      ["function_call", "other"],
      [null, "other"],
      ["toString", "other"],
    ])("%s -> %s", async (finishReason, expected) => {
      const { client } = fakeClient({ reply: completion({ finish_reason: finishReason }) });
      expect((await groq(client).chat(REQUEST)).stopReason).toBe(expected);
    });

    it("no choice at all -> other, empty text", async () => {
      const res = await groq(fakeClient({ reply: completion({ choices: [] }) }).client).chat(REQUEST);
      expect(res).toMatchObject({ stopReason: "other", text: "" });
    });
  });

  describe("C7: usage", () => {
    it("inputTokens excludes the cached tokens counted inside prompt_tokens", async () => {
      const reply = completion({
        usage: { prompt_tokens: 1_000, completion_tokens: 80, total_tokens: 1_080, prompt_tokens_details: { cached_tokens: 768 } },
      });
      const res = await groq(fakeClient({ reply }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 232, outputTokens: 80, cachedTokens: 768 });
    });

    it("counts reasoning tokens as output (they are inside completion_tokens)", async () => {
      const reply = completion({
        usage: { prompt_tokens: 20, completion_tokens: 150, total_tokens: 170, completion_tokens_details: { reasoning_tokens: 120 } },
      });
      const res = await groq(fakeClient({ reply }).client).chat(REQUEST);
      expect(res.usage.outputTokens).toBe(150);
    });

    it.each([
      ["prompt_tokens_details absent", { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 }],
      ["prompt_tokens_details null", { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42, prompt_tokens_details: null }],
    ])("0 cached tokens when %s", async (_label, usage) => {
      const res = await groq(fakeClient({ reply: completion({ usage }) }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 30, outputTokens: 12, cachedTokens: 0 });
    });

    it("zeros when the response has no usage", async () => {
      const res = await groq(fakeClient({ reply: completion({ usage: undefined }) }).client).chat(REQUEST);
      expect(res.usage).toStrictEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
    });
  });
});
