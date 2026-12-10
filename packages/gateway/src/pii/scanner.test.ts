// PII scanner tests (SPEC Phase 2, P1-P10). The examples live in corpus.ts.
import { describe, expect, it } from "vitest";
import { EXAMPLE_1, EXAMPLE_2, MUST_FLAG, MUST_NOT_FLAG } from "./corpus.js";
import { parseInternalTerms, scanPii, scanRequest } from "./scanner.js";

describe("corpus: must flag (P3, P4, P5, P7, P9, P10)", () => {
  it.each(MUST_FLAG)("$why", ({ text, internalTerms, expect: expected }) => {
    const actual = scanPii(text, { internalTerms }).map((f) => ({
      type: f.type,
      match: text.slice(f.start, f.end),
      ...(f.type === "iban" && { checksumValid: f.checksumValid }),
    }));
    expect(actual).toEqual(expected);
  });
});

describe("corpus: must not flag (P6)", () => {
  it.each(MUST_NOT_FLAG)("$why", ({ text, internalTerms }) => {
    const findings = scanPii(text, { internalTerms });
    expect(findings.map((f) => `${f.type}: ${text.slice(f.start, f.end)}`)).toEqual([]);
  });
});

describe("P1/P8: shape of a finding", () => {
  it("has a type and positions, never the matched text", () => {
    for (const finding of scanPii(EXAMPLE_1)) {
      expect(Object.keys(finding).sort()).toEqual(
        finding.type === "iban" ? ["checksumValid", "end", "start", "type"] : ["end", "start", "type"],
      );
    }
  });
});

describe("parseInternalTerms (P10 config)", () => {
  it("splits on commas and drops blanks", () => {
    expect(parseInternalTerms(" Project Falcon, acme.internal ,, ")).toEqual(["Project Falcon", "acme.internal"]);
    expect(parseInternalTerms(undefined)).toEqual([]);
  });
});

describe("P2: scanRequest scans everything that would be sent", () => {
  it("finds PII in the system prompt", () => {
    const scan = scanRequest({ maxTokens: 50, system: "Escalate to ops@acme.fr", messages: [{ role: "user", content: "Hi" }] });
    expect(scan.hasPii).toBe(true);
    expect(scan.findings).toEqual([expect.objectContaining({ type: "email", where: "system" })]);
  });

  it("finds PII in an earlier message, not only the last one", () => {
    const scan = scanRequest({
      maxTokens: 50,
      messages: [
        { role: "user", content: "My number is 06 12 34 56 78." },
        { role: "assistant", content: "Noted." },
        { role: "user", content: "What is a reverse proxy?" },
      ],
    });
    expect(scan.findings).toEqual([expect.objectContaining({ type: "phone", where: 0 })]);
  });

  it("passes the internal terms through", () => {
    const scan = scanRequest(
      { maxTokens: 50, messages: [{ role: "user", content: "Any news on Project Falcon?" }] },
      { internalTerms: ["project falcon"] },
    );
    expect(scan.types).toEqual(["internal_term"]);
  });

  it("lists the distinct types, sorted", () => {
    const scan = scanRequest({
      maxTokens: 50,
      messages: [{ role: "user", content: `${EXAMPLE_1} Or call +33 6 12 34 56 78, or a.b@c.fr.` }],
    });
    expect(scan.types).toEqual(["email", "iban", "phone"]);
  });

  it("reports no PII for example 2", () => {
    const scan = scanRequest({ maxTokens: 50, messages: [{ role: "user", content: EXAMPLE_2 }] });
    expect(scan).toEqual({ findings: [], types: [], hasPii: false });
  });
});
