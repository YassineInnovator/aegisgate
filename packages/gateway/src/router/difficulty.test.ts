// Difficulty classifier tests (SPEC Phase 2, D1-D3). Pure functions: no model, no network.
import { describe, expect, it } from "vitest";
import { EXAMPLE_1, EXAMPLE_2 } from "../pii/corpus.js";
import type { ChatMessage, ChatRequest } from "../types.js";
import { DIFFICULTY_RULES, classifyDifficulty } from "./difficulty.js";

const ask = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  maxTokens: 300,
  messages: [{ role: "user", content }],
  ...extra,
});

describe("D3: the spec's examples", () => {
  it("example 2 is complex, from its keywords", () => {
    expect(classifyDifficulty(ask(EXAMPLE_2))).toEqual({
      level: "complex",
      reasons: ["analysis keyword (compare, pros and cons)"],
    });
  });

  it('"What does an API gateway do?" is simple, with no reason', () => {
    expect(classifyDifficulty(ask("What does an API gateway do?"))).toEqual({ level: "simple", reasons: [] });
  });

  it("example 1 (a support ticket) is simple", () => {
    expect(classifyDifficulty(ask(EXAMPLE_1)).level).toBe("simple");
  });
});

describe("D1: shape and determinism", () => {
  it("returns a level and reasons, the same every time", () => {
    const request = ask(EXAMPLE_2);
    const first = classifyDifficulty(request);
    expect(Object.keys(first).sort()).toEqual(["level", "reasons"]);
    expect(classifyDifficulty(request)).toEqual(first);
  });
});

describe("D2: each rule makes a request complex on its own", () => {
  const { maxInputChars, maxOutputTokens, maxMessages } = DIFFICULTY_RULES;

  it(`input over ${maxInputChars} characters, system prompt and every message counted`, () => {
    const exactly = ask("a".repeat(maxInputChars));
    expect(classifyDifficulty(exactly).level).toBe("simple");

    const over = ask("a".repeat(maxInputChars - 9), { system: "b".repeat(10) });
    expect(classifyDifficulty(over)).toEqual({ level: "complex", reasons: ["input over 1,500 characters (1,501)"] });
  });

  it("a fenced code block", () => {
    expect(classifyDifficulty(ask("Fix this:\n```ts\nconst x = 1\n```")).reasons).toEqual(["code block"]);
    expect(classifyDifficulty(ask("Fix this:\n~~~\nx = 1\n~~~")).reasons).toEqual(["code block"]);
  });

  it(`maxTokens over ${maxOutputTokens}`, () => {
    expect(classifyDifficulty(ask("Hello", { maxTokens: maxOutputTokens })).level).toBe("simple");
    expect(classifyDifficulty(ask("Hello", { maxTokens: 2_000 })).reasons).toEqual(["maxTokens over 1,000 (2,000)"]);
  });

  it(`more than ${maxMessages} messages`, () => {
    const turns = (n: number): ChatMessage[] =>
      Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: "ok" }));
    expect(classifyDifficulty({ maxTokens: 50, messages: turns(maxMessages) }).level).toBe("simple");
    expect(classifyDifficulty({ maxTokens: 50, messages: turns(maxMessages + 1) }).reasons).toEqual([
      "more than 6 messages (7)",
    ]);
  });

  it("lists every rule that fired", () => {
    const request = ask(`Why is this slow?\n\`\`\`sql\nSELECT 1\n\`\`\`\n${"x".repeat(1_600)}`, { maxTokens: 4_000 });
    expect(classifyDifficulty(request).reasons).toEqual([
      "input over 1,500 characters (1,638)",
      "code block",
      "analysis keyword (why)",
      "maxTokens over 1,000 (4,000)",
    ]);
  });
});

describe("D2: analysis keywords, English and French", () => {
  it.each([
    ["compare", "Compare Postgres and MySQL."],
    ["vs", "Kafka vs. RabbitMQ for events?"],
    ["versus", "REST versus gRPC"],
    ["pros and cons", "Pros and cons of serverless"],
    ["trade-off", "What are the trade-offs here?"],
    ["trade-off", "Explain the tradeoff."],
    ["design", "Design a rate limiter."],
    ["architecture", "Review our architecture."],
    ["analyze", "Analyze these logs."],
    ["analysis", "Give me an analysis of the outage."],
    ["step by step", "Explain step-by-step how TLS works."],
    ["why", "Why does my pod restart?"],
    ["comparer", "Peux-tu comparer Redis et Memcached ?"],
    ["comparaison", "Fais une comparaison."],
    ["avantages et inconvénients", "Les avantages et inconvénients de Kubernetes"],
    ["avantages et inconvénients", "AVANTAGES ET INCONVENIENTS du cache"],
    ["analyser", "Analyser ces métriques."],
    ["concevoir", "Concevoir une API de paiement."],
    ["pourquoi", "Pourquoi le build échoue ?"],
  ])("%s: %s", (keyword, text) => {
    expect(classifyDifficulty(ask(text))).toEqual({ level: "complex", reasons: [`analysis keyword (${keyword})`] });
  });

  it.each([
    ["inside another word", "The designer uses a whyteboard."],
    ["no keyword at all", "List three HTTP methods."],
    ["French without keyword", "Quelle heure est-il à Paris ?"],
  ])("not complex: %s", (_label, text) => {
    expect(classifyDifficulty(ask(text))).toEqual({ level: "simple", reasons: [] });
  });

  it("reads the user's messages, not the system prompt or the assistant's answers", () => {
    const request: ChatRequest = {
      maxTokens: 100,
      system: "You are a software design assistant. Explain why when useful.",
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Here is why:\n```js\nx()\n```" },
        { role: "user", content: "Thanks!" },
      ],
    };
    expect(classifyDifficulty(request)).toEqual({ level: "simple", reasons: [] });
  });

  it("finds a keyword in an earlier user message", () => {
    const request: ChatRequest = {
      maxTokens: 100,
      messages: [
        { role: "user", content: "Compare Redis and Memcached." },
        { role: "assistant", content: "Sure." },
        { role: "user", content: "Go on." },
      ],
    };
    expect(classifyDifficulty(request).reasons).toEqual(["analysis keyword (compare)"]);
  });
});

describe("D3: rules live as constants in one file", () => {
  it("exposes the thresholds and keywords the spec lists", () => {
    expect(DIFFICULTY_RULES).toMatchObject({ maxInputChars: 1_500, maxOutputTokens: 1_000, maxMessages: 6 });
    expect(DIFFICULTY_RULES.keywords).toEqual(
      expect.arrayContaining([
        "compare",
        "vs",
        "pros and cons",
        "trade-off",
        "design",
        "architecture",
        "analyze",
        "step by step",
        "why",
        "comparer",
        "avantages et inconvénients",
        "analyser",
        "concevoir",
        "pourquoi",
      ]),
    );
  });

  it("reasons quote the rules, never the request (R2)", () => {
    const { reasons } = classifyDifficulty(ask(`Compare Redis and Memcached ${"z".repeat(1_600)}`));
    expect(reasons.join(" ")).not.toMatch(/Redis|Memcached|zzz/);
  });
});
