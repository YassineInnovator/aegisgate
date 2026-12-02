// OllamaProvider with the REAL SDK client, against a stub HTTP server on 127.0.0.1.
// Proves AC6 (the SDK makes exactly one attempt) and the wiring to /v1/messages,
// without Ollama (AC8).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OllamaProvider, createOllamaClient } from "./ollama.js";

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

let server: Server | undefined;

/** Starts a stub server; returns its base URL and the requests it received. */
async function stub(handler: Handler) {
  const requests: { method?: string; url?: string; body: string }[] = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseURL: `http://127.0.0.1:${port}`, requests };
}

function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

const REQUEST = { maxTokens: 50, messages: [{ role: "user" as const, content: "ping" }] };

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("OllamaProvider with the real SDK client", () => {
  it("AC6: the default client is built with maxRetries 0", () => {
    expect(createOllamaClient().maxRetries).toBe(0);
  });

  it("POSTs to /v1/messages and parses the reply", async () => {
    const { baseURL, requests } = await stub((_req, _body, res) =>
      json(res, 200, {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "qwen2.5:3b",
        content: [{ type: "text", text: "pong" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
    );
    const res = await new OllamaProvider({ model: "qwen2.5:3b", baseURL }).chat(REQUEST);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", url: "/v1/messages" });
    expect(JSON.parse(requests[0]!.body)).toEqual({
      model: "qwen2.5:3b",
      max_tokens: 50,
      messages: [{ role: "user", content: "ping" }],
    });
    expect(res).toMatchObject({ text: "pong", stopReason: "end_turn", provider: "ollama" });
    expect(res.usage).toEqual({ inputTokens: 3, outputTokens: 1, cachedTokens: 0 });
  });

  it.each([
    [503, "server"],
    [429, "rate_limited"],
  ])("AC6: a retryable %i is tried once, not retried", async (status, kind) => {
    const { baseURL, requests } = await stub((_req, _body, res) =>
      json(res, status, { type: "error", error: { type: "overloaded_error", message: "busy" } }),
    );
    const err = await new OllamaProvider({ model: "m", baseURL }).chat(REQUEST).catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind, retryable: true, status });
    expect(requests).toHaveLength(1);
  });

  it("AC6: a hung model times out after one attempt", async () => {
    const { baseURL, requests } = await stub(() => {
      /* never answers */
    });
    const err = await new OllamaProvider({ model: "m", baseURL, timeoutMs: 200 })
      .chat(REQUEST)
      .catch((e: unknown) => e);

    expect(err).toMatchObject({ name: "ProviderError", kind: "timeout", retryable: true });
    expect(requests).toHaveLength(1);
  });
});
