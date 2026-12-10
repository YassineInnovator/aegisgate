// C5: the one status-to-kind table every adapter uses, and the shared ProviderError builder.
import { describe, expect, it } from "vitest";
import { ProviderError, providerError, statusToKind, type FailureStatus } from "./errors.js";

describe("statusToKind (C5)", () => {
  it.each<[FailureStatus, string, boolean]>([
    [429, "rate_limited", true],
    [500, "server", true],
    [502, "server", true],
    [503, "server", true],
    [529, "server", true],
    [401, "auth", false],
    [403, "auth", false],
    [400, "bad_request", false],
    [404, "bad_request", false],
    [409, "bad_request", false],
    [422, "bad_request", false],
    ["network", "unreachable", true],
    ["timeout", "timeout", true],
    ["other", "unknown", false],
    [302, "unknown", false],
  ])("%s -> %s (retryable: %s)", (status, kind, retryable) => {
    expect(statusToKind(status)).toBe(kind);
    expect(new ProviderError({ kind: statusToKind(status), provider: "p", message: "m" }).retryable).toBe(retryable);
  });
});

describe("providerError", () => {
  it("keeps the HTTP status, the cause and the provider", () => {
    const cause = new Error("Too Many Requests");
    const err = providerError(cause, "groq", 429);
    expect(err).toMatchObject({ kind: "rate_limited", retryable: true, provider: "groq", status: 429 });
    expect(err.cause).toBe(cause);
    expect(err.message).toBe("groq: HTTP 429. Too Many Requests");
  });

  it.each<[FailureStatus, string]>([
    ["timeout", "gemini: timed out. boom"],
    ["network", "gemini: unreachable. boom"],
    ["other", "gemini: boom"],
  ])("%s: no status, readable message", (status, message) => {
    const err = providerError(new Error("boom"), "gemini", status);
    expect(err.status).toBeUndefined();
    expect(err.message).toBe(message);
  });

  it("C2: masks the API key wherever it appears in the message", () => {
    const err = providerError(new Error("bad key gsk_SECRET123, again gsk_SECRET123"), "groq", 401, "gsk_SECRET123");
    expect(err.message).not.toContain("gsk_SECRET123");
    expect(err.message).toBe("groq: HTTP 401. bad key [redacted], again [redacted]");
  });

  it("returns a ProviderError unchanged", () => {
    const original = new ProviderError({ kind: "auth", provider: "groq", message: "m" });
    expect(providerError(original, "gemini", 500)).toBe(original);
  });
});
