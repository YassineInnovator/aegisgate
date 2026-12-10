// GroqProvider and GeminiProvider with their REAL SDK clients, against a stub HTTP server
// on 127.0.0.1. Proves C4 (the SDK makes exactly one attempt, as in Phase 1 AC6), the
// wiring to each API, and where the key travels (C2). No network, no real key (T1).
import { afterEach, describe, expect, it } from "vitest";
import { deadBaseURL, json, startStub, type Stub } from "../testing/stub-server.js";
import { GeminiProvider } from "./gemini.js";
import { GroqProvider, createGroqClient } from "./groq.js";

const FAKE_KEY = "test_key_not_real_0123456789";
const REQUEST = { maxTokens: 50, system: "Be brief.", messages: [{ role: "user" as const, content: "ping" }] };

let stub: Stub | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

describe("GroqProvider with the real groq-sdk client", () => {
  const groq = (baseURL: string, timeoutMs?: number) =>
    new GroqProvider({ apiKey: FAKE_KEY, model: "openai/gpt-oss-120b", baseURL, timeoutMs });

  it("C4: the default client is built with maxRetries 0", () => {
    expect(createGroqClient({ apiKey: FAKE_KEY }).maxRetries).toBe(0);
  });

  it("POSTs to /openai/v1/chat/completions with the key as a bearer token, and parses the reply", async () => {
    stub = await startStub((_req, res) =>
      json(res, 200, {
        id: "chatcmpl_1",
        object: "chat.completion",
        created: 0,
        model: "openai/gpt-oss-120b",
        choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", content: "pong" } }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } },
      }),
    );
    const res = await groq(stub.baseURL).chat(REQUEST);

    expect(stub.requests).toHaveLength(1);
    const [req] = stub.requests;
    expect(req).toMatchObject({ method: "POST", url: "/openai/v1/chat/completions" });
    expect(req?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(JSON.parse(req!.body)).toEqual({
      model: "openai/gpt-oss-120b",
      max_completion_tokens: 50,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "ping" },
      ],
    });
    expect(res).toMatchObject({ text: "pong", stopReason: "end_turn", provider: "groq" });
    expect(res.usage).toEqual({ inputTokens: 8, outputTokens: 3, cachedTokens: 4 });
  });

  it.each([
    [503, "server"],
    [429, "rate_limited"],
    [500, "server"],
  ])("C4: a retryable %i is tried once, not retried", async (status, kind) => {
    stub = await startStub((_req, res) => json(res, status, { error: { message: "busy", type: "x" } }));
    const err = await groq(stub.baseURL).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind, retryable: true, status, provider: "groq" });
    expect(stub.requests).toHaveLength(1);
  });

  it("C4: a hung server times out after one attempt", async () => {
    stub = await startStub(() => {
      /* never answers */
    });
    const err = await groq(stub.baseURL, 200).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind: "timeout", retryable: true });
    expect(stub.requests).toHaveLength(1);
  });

  it("C5: nothing listening -> unreachable", async () => {
    const err = await groq(await deadBaseURL()).chat(REQUEST).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ProviderError", kind: "unreachable", retryable: true });
  }, 15_000);

  it("C5: 401 -> auth, not retryable", async () => {
    stub = await startStub((_req, res) => json(res, 401, { error: { message: "Invalid API Key", code: "invalid_api_key" } }));
    const err = await groq(stub.baseURL).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ kind: "auth", retryable: false, status: 401 });
    expect((err as Error).message).not.toContain(FAKE_KEY);
  });
});

describe("GeminiProvider with the real @google/genai client", () => {
  const MODEL = "gemini-3.5-flash-lite";
  const gemini = (baseURL: string, timeoutMs?: number) => new GeminiProvider({ apiKey: FAKE_KEY, model: MODEL, baseURL, timeoutMs });

  it("POSTs to models/<model>:generateContent with the key in a header, never in the URL, and parses the reply", async () => {
    stub = await startStub((_req, res) =>
      json(res, 200, {
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: "pong" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 4, candidatesTokenCount: 1, thoughtsTokenCount: 2 },
        modelVersion: MODEL,
      }),
    );
    const res = await gemini(stub.baseURL).chat(REQUEST);

    expect(stub.requests).toHaveLength(1);
    const [req] = stub.requests;
    expect(req?.method).toBe("POST");
    expect(req?.url).toMatch(new RegExp(`/models/${MODEL}:generateContent$`));
    expect(req?.url).not.toContain(FAKE_KEY);
    expect(req?.headers["x-goog-api-key"]).toBe(FAKE_KEY);
    const body = JSON.parse(req!.body);
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "ping" }] }]);
    expect(body.systemInstruction).toMatchObject({ parts: [{ text: "Be brief." }] });
    expect(body.generationConfig).toEqual({ maxOutputTokens: 50 });
    expect(res).toMatchObject({ text: "pong", stopReason: "end_turn", provider: "gemini", model: MODEL });
    expect(res.usage).toEqual({ inputTokens: 8, outputTokens: 3, cachedTokens: 4 });
  });

  it.each([
    [503, "server"],
    [429, "rate_limited"],
    [500, "server"],
  ])("C4: a retryable %i is tried once, not retried", async (status, kind) => {
    stub = await startStub((_req, res) => json(res, status, { error: { code: status, message: "busy", status: "UNAVAILABLE" } }));
    const err = await gemini(stub.baseURL).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind, retryable: true, status, provider: "gemini" });
    expect(stub.requests).toHaveLength(1);
  });

  it("C4: a hung server times out after one attempt", async () => {
    stub = await startStub(() => {
      /* never answers */
    });
    const err = await gemini(stub.baseURL, 200).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind: "timeout", retryable: true });
    expect(stub.requests).toHaveLength(1);
  });

  it("C5: nothing listening -> unreachable", async () => {
    const err = await gemini(await deadBaseURL()).chat(REQUEST).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ProviderError", kind: "unreachable", retryable: true });
  }, 15_000);

  it("decision 9: 400 for an invalid key -> auth, not retryable, status 400 kept, key not in the message", async () => {
    stub = await startStub((_req, res) =>
      json(res, 400, {
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID", domain: "googleapis.com" }],
        },
      }),
    );
    const err = await gemini(stub.baseURL).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ kind: "auth", retryable: false, status: 400 });
    expect((err as Error).message).not.toContain(FAKE_KEY);
    expect(stub.requests).toHaveLength(1);
  });

  it("C5: any other 400 -> bad_request, not retryable", async () => {
    stub = await startStub((_req, res) =>
      json(res, 400, { error: { code: 400, message: "The input token count exceeds the limit.", status: "INVALID_ARGUMENT" } }),
    );
    const err = await gemini(stub.baseURL).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ kind: "bad_request", retryable: false, status: 400 });
  });
});
