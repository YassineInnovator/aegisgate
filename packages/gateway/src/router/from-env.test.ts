// routerFromEnv with the REAL OllamaProvider against a stub on 127.0.0.1 (no Ollama), and
// fake keys that are never used: every request here is answered locally (T1).
import { afterEach, describe, expect, it } from "vitest";
import { json, startStub, type Stub } from "../testing/stub-server.js";
import { LOCAL_DEFAULT_MODEL, routerFromEnv } from "./from-env.js";

const FAKE_GROQ_KEY = "gsk_test_not_a_real_key_0123456789";
const FAKE_GEMINI_KEY = "AIza_test_not_a_real_key_0123456789";
const SIMPLE = { maxTokens: 50, messages: [{ role: "user" as const, content: "What does an API gateway do?" }] };

let stub: Stub | undefined;

/** A stub that answers like Ollama's /v1/messages. */
async function ollamaStub(): Promise<Stub> {
  stub = await startStub((_req, res) =>
    json(res, 200, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: LOCAL_DEFAULT_MODEL,
      content: [{ type: "text", text: "It routes requests." }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 4 },
    }),
  );
  return stub;
}

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

describe("routerFromEnv", () => {
  it("C3: no cloud key -> Groq and Gemini not configured, named in the route, no error", async () => {
    const { baseURL, requests } = await ollamaStub();
    const res = await routerFromEnv({ OLLAMA_BASE_URL: baseURL }).chat(SIMPLE);

    expect(res.text).toBe("It routes requests.");
    expect(res.route.notConfigured).toEqual(["groq", "gemini"]);
    expect(res.route.reason).toBe("simple -> ollama; not configured: groq, gemini");
    expect(res.route.attempts).toEqual([expect.objectContaining({ provider: "ollama", model: LOCAL_DEFAULT_MODEL })]);
    expect(requests).toHaveLength(1);
  });

  it("with both keys -> both configured (and not called: local answers a simple request first)", async () => {
    const { baseURL } = await ollamaStub();
    const router = routerFromEnv({ OLLAMA_BASE_URL: baseURL, GROQ_API_KEY: FAKE_GROQ_KEY, GEMINI_API_KEY: FAKE_GEMINI_KEY });
    const res = await router.chat(SIMPLE);

    expect(res.route.notConfigured).toEqual([]);
    expect(res.route.reason).toBe("simple -> ollama");
  });

  it("MODEL_NAME picks the local model", async () => {
    const { baseURL, requests } = await ollamaStub();
    const res = await routerFromEnv({ OLLAMA_BASE_URL: baseURL, MODEL_NAME: "llama3.2:3b" }).chat(SIMPLE);

    expect(res.route.attempts[0]?.model).toBe("llama3.2:3b");
    expect(JSON.parse(requests[0]!.body)).toMatchObject({ model: "llama3.2:3b" });
  });

  it("PII_INTERNAL_TERMS locks a request that names one", async () => {
    const { baseURL } = await ollamaStub();
    const router = routerFromEnv({ OLLAMA_BASE_URL: baseURL, GROQ_API_KEY: FAKE_GROQ_KEY, PII_INTERNAL_TERMS: "Project Falcon, acme.internal" });
    const res = await router.chat({ maxTokens: 50, messages: [{ role: "user", content: "Compare designs for Project Falcon" }] });

    expect(res.route).toMatchObject({ privacyLock: true, piiTypes: ["internal_term"], reason: "locked (pii: internal_term) -> ollama" });
  });

  describe("L4: OLLAMA_BASE_URL must be local", () => {
    it("throws for a remote host", () => {
      expect(() => routerFromEnv({ OLLAMA_BASE_URL: "https://api.anthropic.com" })).toThrow(/LOCAL_TRUSTED_HOSTS/);
    });

    it("accepts a host listed in LOCAL_TRUSTED_HOSTS", () => {
      expect(() =>
        routerFromEnv({ OLLAMA_BASE_URL: "http://gpu-box.lan:11434", LOCAL_TRUSTED_HOSTS: "gpu-box.lan" }),
      ).not.toThrow();
    });

    it("reads LOCAL_TRUSTED_HOSTS from the env it is given, not from process.env", () => {
      process.env.LOCAL_TRUSTED_HOSTS = "gpu-box.lan";
      try {
        expect(() => routerFromEnv({ OLLAMA_BASE_URL: "http://gpu-box.lan:11434" })).toThrow(/L4/);
      } finally {
        delete process.env.LOCAL_TRUSTED_HOSTS;
      }
    });
  });
});
