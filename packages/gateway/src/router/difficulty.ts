// Difficulty classifier (SPEC Phase 2, D1-D3): "simple" or "complex" from rules you can
// explain on the dashboard. Deterministic, no model call. Every threshold and keyword is a
// constant below (D3), to be tuned with evals in Phase 6.
import type { ChatRequest } from "../types.js";

/** D2/D3: the only place the rules' numbers and words live. */
export const DIFFICULTY_RULES = {
  /** Characters of everything sent (system prompt + every message): over this is complex. */
  maxInputChars: 1_500,
  /** `maxTokens` over this is complex: the caller expects a long answer. */
  maxOutputTokens: 1_000,
  /** More messages than this is complex: a long conversation. */
  maxMessages: 6,
  /** A fenced code block (``` or ~~~) in a user message. */
  codeFence: /```|~~~/,
  /**
   * Analysis keywords, English and French, looked for in the user's messages. Matching is
   * whole-word, case- and accent-insensitive, a trailing "s" is allowed ("trade-offs"), and a
   * space or hyphen inside a keyword matches spaces, hyphens or nothing ("step-by-step").
   */
  keywords: [
    // English
    "compare",
    "comparing",
    "comparison",
    "vs",
    "versus",
    "pros and cons",
    "trade-off",
    "design",
    "architecture",
    "analyze",
    "analyse",
    "analysis",
    "step by step",
    "why",
    // French ("architecture", "analyse" and "compare" are listed above)
    "comparer",
    "comparaison",
    "avantages et inconvénients",
    "analyser",
    "concevoir",
    "pourquoi",
  ],
} as const;

export type DifficultyLevel = "simple" | "complex";

export interface Difficulty {
  level: DifficultyLevel;
  /**
   * One entry per rule that fired; empty when simple. Reasons name the rule, the numbers and
   * the keyword from DIFFICULTY_RULES, never the request's own text (R2).
   */
  reasons: string[];
}

/** Lower case, accents dropped: "Inconvénients" -> "inconvenients". */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** One pattern per keyword, built once. */
const KEYWORD_PATTERNS = DIFFICULTY_RULES.keywords.map((keyword) => {
  const body = fold(keyword)
    .split(/[\s-]+/)
    .map(escapeRegExp)
    .join("[\\s-]*");
  return { keyword, pattern: new RegExp(`(?<![\\p{L}\\p{N}_])${body}s?(?![\\p{L}\\p{N}_])`, "u") };
});

const formatCount = (n: number) => n.toLocaleString("en-US");

/** D1/D2: complex when any rule fires, otherwise simple. */
export function classifyDifficulty(request: ChatRequest): Difficulty {
  const rules = DIFFICULTY_RULES;
  const reasons: string[] = [];

  const inputChars = (request.system?.length ?? 0) + request.messages.reduce((sum, m) => sum + m.content.length, 0);
  if (inputChars > rules.maxInputChars) {
    reasons.push(`input over ${formatCount(rules.maxInputChars)} characters (${formatCount(inputChars)})`);
  }

  // Content rules read the user's messages only: a fixed system prompt or the assistant's
  // past answers ("why", code samples) would otherwise make every request complex.
  const userText = request.messages
    .filter((m) => m.role === "user")
    .map((m) => m.content)
    .join("\n");

  if (rules.codeFence.test(userText)) reasons.push("code block");

  const folded = fold(userText);
  const keywords = KEYWORD_PATTERNS.filter(({ pattern }) => pattern.test(folded)).map(({ keyword }) => keyword);
  if (keywords.length > 0) reasons.push(`analysis keyword (${keywords.join(", ")})`);

  if (request.maxTokens > rules.maxOutputTokens) {
    reasons.push(`maxTokens over ${formatCount(rules.maxOutputTokens)} (${formatCount(request.maxTokens)})`);
  }

  if (request.messages.length > rules.maxMessages) {
    reasons.push(`more than ${rules.maxMessages} messages (${request.messages.length})`);
  }

  return { level: reasons.length > 0 ? "complex" : "simple", reasons };
}
