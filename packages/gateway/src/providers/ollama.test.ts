// Unit tests for OllamaProvider. A fake client is injected: no Ollama needed (AC8).
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../errors.js";
import type { ChatRequest, Provider } from "../types.js";
import { isLocalHost, parseTrustedHosts } from "./local-host.js";
import { OllamaProvider, type MessagesClient } from "./ollama.js";

const MODEL = "qwen2.5:3b";
const REQUEST: ChatRequest = {
  maxTokens: 200,
  messages: [{ role: "user", content: "Server CPU hit 95% at 03:00. Summarize." }],
};

/** A Message as the SDK returns it; only the fields the adapter reads matter. */
function message(overrides: Record<string, unknown> = {}): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [{ type: "text", text: "CPU spike at 03:00.", citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 21, output_tokens: 7, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    ...overrides,
  } as unknown as Anthropic.Message;
}

/** Fake client: records every call, then returns `reply` (default: message()) or throws `throws`. */
function fakeClient(outcome: { reply?: Anthropic.Message; throws?: unknown } = {}) {
  const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: MessagesClient = {
    messages: {
      async create(params) {
        calls.push(params);
        if ("throws" in outcome) throw outcome.throws;
        return outcome.reply ?? message();
      },
    },
  };
  return { client, calls };
}

describe("OllamaProvider", () => {
  it("AC1/AC2: implements Provider and is local", () => {
    const provider: Provider = new OllamaProvider({ model: MODEL, client: fakeClient().client });
    expect(provider.name).toBe("ollama");
    expect(provider.model).toBe(MODEL);
    expect(provider.location).toBe("local");
  });

  describe("AC3: request sent to the SDK", () => {
    it("sends model, max_tokens and messages, and no system when none is given", async () => {
      const { client, calls } = fakeClient();
      await new OllamaProvider({ model: MODEL, client }).chat(REQUEST);

      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        model: MODEL,
        max_tokens: 200,
        messages: [{ role: "user", content: "Server CPU hit 95% at 03:00. Summarize." }],
      });
      expect(calls[0]).not.toHaveProperty("system");
    });

    it("sends system when it is given", async () => {
      const { client, calls } = fakeClient();
      await new OllamaProvider({ model: MODEL, client }).chat({ ...REQUEST, system: "Be concise." });

      expect(calls[0]?.system).toBe("Be concise.");
    });
  });

  describe("AC4: response", () => {
    it("joins all text blocks and skips the others", async () => {
      const { client } = fakeClient({
        reply: message({
          content: [
            { type: "text", text: "Probably deploy v2.14. ", citations: null },
            { type: "tool_use", id: "tu_1", name: "get_server_metrics", input: {} },
            { type: "text", text: "Roll back.", citations: null },
          ],
        }),
      });
      const res = await new OllamaProvider({ model: MODEL, client }).chat(REQUEST);

      expect(res.text).toBe("Probably deploy v2.14. Roll back.");
    });

    it("returns usage, provider, model and latencyMs", async () => {
      const { client } = fakeClient({
        reply: message({
          usage: { input_tokens: 40, output_tokens: 9, cache_read_input_tokens: 32, cache_creation_input_tokens: 0 },
        }),
      });
      const ticks = [1_000, 1_042];
      const now = () => ticks.shift() ?? Number.NaN;
      const res = await new OllamaProvider({ model: MODEL, client, now }).chat(REQUEST);

      expect(res).toEqual({
        text: "CPU spike at 03:00.",
        stopReason: "end_turn",
        usage: { inputTokens: 40, outputTokens: 9, cachedTokens: 32 },
        provider: "ollama",
        model: MODEL,
        latencyMs: 42,
      });
    });

    it("reports 0 cached tokens when the provider sends none", async () => {
      const res = await new OllamaProvider({ model: MODEL, client: fakeClient().client }).chat(REQUEST);
      expect(res.usage.cachedTokens).toBe(0);
    });
  });

  describe("AC5: stop reasons", () => {
    it.each([
      ["end_turn", "end_turn"],
      ["max_tokens", "max_tokens"],
      ["tool_use", "tool_use"],
      ["stop_sequence", "other"],
      ["pause_turn", "other"],
      ["refusal", "other"],
      ["model_context_window_exceeded", "other"],
      [null, "other"],
    ])("%s -> %s", async (sdkReason, expected) => {
      const { client } = fakeClient({ reply: message({ stop_reason: sdkReason }) });
      const res = await new OllamaProvider({ model: MODEL, client }).chat(REQUEST);
      expect(res.stopReason).toBe(expected);
    });
  });

  describe("L4: the baseURL must be local", () => {
    const build = (baseURL: string, trustedHosts: readonly string[] = []) => () =>
      new OllamaProvider({ model: MODEL, baseURL, trustedHosts, client: fakeClient().client });

    it.each([
      "http://127.0.0.1:11434",
      "http://localhost:11434",
      "https://LOCALHOST",
      "http://[::1]:11434",
    ])("accepts loopback: %s", (baseURL) => {
      expect(build(baseURL)).not.toThrow();
    });

    it("accepts the default baseURL", () => {
      expect(() => new OllamaProvider({ model: MODEL, trustedHosts: [], client: fakeClient().client })).not.toThrow();
    });

    it.each([
      ["a cloud API", "https://api.anthropic.com"],
      ["a LAN host not listed", "http://gpu-box.lan:11434"],
      ["loopback as a subdomain", "http://127.0.0.1.evil.example"],
      ["localhost as a subdomain", "http://localhost.evil.example"],
      ["loopback as user info", "http://127.0.0.1@evil.example"],
      ["another 127.x address", "http://127.0.0.2:11434"],
    ])("refuses %s: %s", (_label, baseURL) => {
      expect(build(baseURL)).toThrow(/not loopback .* LOCAL_TRUSTED_HOSTS/);
    });

    it("checks even when a client is injected", () => {
      expect(build("https://api.groq.com")).toThrow(/OllamaProvider/);
    });

    it("refuses a baseURL that is not a URL, without echoing it", () => {
      expect(build("not a url")).toThrow(/not a valid URL/);
      expect(build("not a url")).not.toThrow(/not a url"/);
    });

    it("accepts a host listed in trustedHosts (case, spaces and IPv6 brackets ignored)", () => {
      expect(build("http://GPU-Box.lan:11434", [" gpu-box.lan "])).not.toThrow();
      expect(build("http://[fd00::1]:11434", ["FD00::1"])).not.toThrow();
      expect(build("http://192.168.1.20:11434", ["gpu-box.lan", "192.168.1.20"])).not.toThrow();
    });

    describe("default: LOCAL_TRUSTED_HOSTS from the environment", () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("trusts the hosts it lists", () => {
        vi.stubEnv("LOCAL_TRUSTED_HOSTS", "gpu-box.lan, 192.168.1.20");
        expect(() => new OllamaProvider({ model: MODEL, baseURL: "http://192.168.1.20:11434" })).not.toThrow();
      });

      it("trusts nothing more when it is empty", () => {
        vi.stubEnv("LOCAL_TRUSTED_HOSTS", "");
        expect(() => new OllamaProvider({ model: MODEL, baseURL: "http://192.168.1.20:11434" })).toThrow(/L4/);
      });
    });
  });

  describe("parseTrustedHosts (LOCAL_TRUSTED_HOSTS config)", () => {
    it("splits on commas, trims, lowercases, drops blanks and IPv6 brackets", () => {
      expect(parseTrustedHosts(" GPU-Box.lan, ,[fd00::1],192.168.1.20 ")).toEqual(["gpu-box.lan", "fd00::1", "192.168.1.20"]);
      expect(parseTrustedHosts(undefined)).toEqual([]);
    });

    it("isLocalHost: loopback always, other hosts only when listed", () => {
      expect(isLocalHost("[::1]")).toBe(true);
      expect(isLocalHost("gpu-box.lan")).toBe(false);
      expect(isLocalHost("gpu-box.lan", ["GPU-BOX.LAN"])).toBe(true);
    });
  });

  describe("AC7: every failure is a ProviderError", () => {
    const status = (code: number) =>
      Anthropic.APIError.generate(code, { type: "error", error: { type: "x", message: "m" } }, "m", new Headers());

    it.each([
      ["connection timeout", new Anthropic.APIConnectionTimeoutError(), "timeout", true],
      ["connection error", new Anthropic.APIConnectionError({ message: "ECONNREFUSED" }), "unreachable", true],
      ["429", status(429), "rate_limited", true],
      ["500", status(500), "server", true],
      ["503", status(503), "server", true],
      ["529", status(529), "server", true],
      ["401", status(401), "auth", false],
      ["403", status(403), "auth", false],
      ["400", status(400), "bad_request", false],
      ["404", status(404), "bad_request", false],
      ["422", status(422), "bad_request", false],
      ["user abort", new Anthropic.APIUserAbortError(), "unknown", false],
      ["plain Error", new Error("boom"), "unknown", false],
      ["non-Error throw", "boom", "unknown", false],
    ])("%s -> %s (retryable: %s)", async (_label, thrown, kind, retryable) => {
      const { client, calls } = fakeClient({ throws: thrown });
      const err = await new OllamaProvider({ model: MODEL, client }).chat(REQUEST).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ProviderError);
      expect(err).toMatchObject({ kind, retryable, provider: "ollama" });
      expect((err as ProviderError).cause).toBe(thrown);
      expect(calls).toHaveLength(1); // AC6: the adapter itself never retries
    });

    it("keeps the HTTP status", async () => {
      const { client } = fakeClient({ throws: status(429) });
      const err = await new OllamaProvider({ model: MODEL, client }).chat(REQUEST).catch((e: unknown) => e);
      expect((err as ProviderError).status).toBe(429);
    });
  });
});
