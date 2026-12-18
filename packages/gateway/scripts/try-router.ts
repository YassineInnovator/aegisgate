// Manual demo of the Phase 2 router (SPEC T3): replays the spec's two examples so you can watch
// the routing, with real calls to your local Ollama and to Groq and Gemini's free tiers.
// Keys come from the root .env and are never printed. Detected PII is never printed either (R2):
// requests, answers and error messages are shown with [EMAIL], [IBAN]... in its place.
//
// From the repo root:
//   npm run try:router -w @aegisgate/gateway                                the tour (3 runs, below)
//   npm run try:router -w @aegisgate/gateway -- "your own text"             route any text, nothing forced
//   npm run try:router -w @aegisgate/gateway -- --groq-down "your text"     ...with Groq forced down
//   npm run try:router -w @aegisgate/gateway -- --force-local "your text"   ...locked without PII (L3)
//   add --json to any of them to also print the raw route record (what the dashboard will store)
//
// The tour:
//   1. Example 1 (an email and an IBAN): locked to Ollama, cost 0, zero cloud calls. With Ollama
//      stopped it ends in RouterError privacy_lock: a locked request never falls back (L2).
//   2. Example 2 (complex, no PII) with Groq forced down: Gemini answers, and the route reads
//      "complex + groq failed (rate_limited) -> gemini".
//   3. Example 2 with nothing forced: Groq answers.
// "Forced down" makes no network call: a stand-in takes Groq's slot and throws the ProviderError a
// rate-limited Groq throws (HTTP 429, rate_limited, retryable). Every provider is wrapped to print
// and count its calls, so you see the walk as it happens and can check that a locked request
// reached the cloud zero times (T2).
import { EXAMPLE_1, EXAMPLE_2 } from "../src/pii/corpus.js";
import {
  GROQ_DEFAULT_MODEL,
  LOCAL_DEFAULT_MODEL,
  OLLAMA_DEFAULT_BASE_URL,
  OllamaProvider,
  ProviderError,
  Router,
  RouterError,
  geminiProviderFromEnv,
  groqProviderFromEnv,
  parseInternalTerms,
  parseTrustedHosts,
  scanPii,
  type ChatOptions,
  type ChatRequest,
  type ChatResponse,
  type PiiFinding,
  type Provider,
  type ProviderLocation,
  type RoutedResponse,
  type RouteRecord,
} from "../src/index.js";
import { loadRootEnv } from "./cloud-smoke.js";

loadRootEnv();
const env = process.env;
const INTERNAL_TERMS = parseInternalTerms(env.PII_INTERNAL_TERMS);
const LOCAL_MODEL = env.MODEL_NAME?.trim() || LOCAL_DEFAULT_MODEL;
const LOCAL_BASE_URL = env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL;

/**
 * Room for Groq's reasoning and Gemini's thinking, which count as output (C7), and under D2's
 * 1,000 so the budget alone never makes a request complex.
 */
const MAX_TOKENS = 800;
const SYSTEM = "You are a concise assistant for a software team. Answer in at most 120 words.";

// --- Printing without leaking (R2)

const LABEL: Record<PiiFinding["type"], string> = {
  email: "[EMAIL]",
  iban: "[IBAN]",
  phone: "[PHONE]",
  card: "[CARD]",
  internal_term: "[INTERNAL]",
};

/** The text with every detected PII value replaced by its label: the demo never prints one. */
function redact(text: string): string {
  let out = "";
  let cursor = 0;
  for (const f of scanPii(text, { internalTerms: INTERNAL_TERMS })) {
    out += text.slice(cursor, f.start) + LABEL[f.type];
    cursor = f.end;
  }
  return out + text.slice(cursor);
}

/** The PII values found in a text: only used to check they appear nowhere in the route record. */
function piiValues(text: string): string[] {
  return scanPii(text, { internalTerms: INTERNAL_TERMS }).map((f) => text.slice(f.start, f.end));
}

const ms = (n: number): string => `${Math.round(n)} ms`;

// --- Providers as the router sees them

/** A provider with the same name, model and location, that prints and counts each call. */
class Watched implements Provider {
  readonly name: string;
  readonly model: string;
  readonly location: ProviderLocation;
  calls = 0;
  readonly #inner: Provider;
  readonly #note: string;

  constructor(inner: Provider, note = "") {
    this.#inner = inner;
    this.#note = note;
    this.name = inner.name;
    this.model = inner.model;
    this.location = inner.location;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls++;
    process.stdout.write(`    -> ${this.name} (${this.location}, ${this.model})${this.#note} ... `);
    try {
      const res = await this.#inner.chat(request);
      console.log(`ok, ${ms(res.latencyMs)}`);
      return res;
    } catch (err) {
      const why = err instanceof ProviderError ? `${err.kind}, ${err.retryable ? "retryable" : "not retryable"}` : "not a ProviderError";
      console.log(`failed (${why})`);
      throw err;
    }
  }
}

/** Groq "forced down": throws what a rate-limited Groq throws (HTTP 429), with no network call. */
class GroqDown implements Provider {
  readonly name = "groq";
  readonly location = "cloud" as const;
  /** The configured Groq model, so the route shows and prices it like the real one. */
  readonly model = env.GROQ_MODEL?.trim() || GROQ_DEFAULT_MODEL;

  async chat(): Promise<ChatResponse> {
    throw new ProviderError({
      kind: "rate_limited",
      provider: "groq",
      status: 429,
      message: "groq: HTTP 429. Forced down by try-router (a stand-in, no network call).",
    });
  }
}

interface Setup {
  router: Router;
  /** Local first, then the configured cloud providers in fallback order. */
  providers: Watched[];
}

/**
 * The gateway's wiring, as routerFromEnv() builds it (decision 13): Ollama local, then Groq and
 * Gemini in that order (decision 4), a cloud provider without its key left out (C3). Built by
 * hand here only to watch every provider and, with groqDown, to put the stand-in in Groq's slot.
 * No call is made here; OllamaProvider throws at once when OLLAMA_BASE_URL is not local (L4).
 */
function buildRouter(groqDown: boolean): Setup {
  const local = new Watched(
    new OllamaProvider({ model: LOCAL_MODEL, baseURL: LOCAL_BASE_URL, trustedHosts: parseTrustedHosts(env.LOCAL_TRUSTED_HOSTS) }),
  );
  const groq = groqDown ? new GroqDown() : groqProviderFromEnv();
  const gemini = geminiProviderFromEnv();
  const cloud = [
    { name: "groq", provider: groq && new Watched(groq, groqDown ? " [forced down]" : "") },
    { name: "gemini", provider: gemini && new Watched(gemini) },
  ];
  const router = new Router({ local, cloud, internalTerms: INTERNAL_TERMS });
  return { router, providers: [local, ...cloud.flatMap((slot) => (slot.provider ? [slot.provider] : []))] };
}

// --- One run: route a text, print the answer and the route, check it against the SPEC

interface Outcome {
  route: RouteRecord;
  answer?: RoutedResponse;
  error?: RouterError;
  /** Calls per provider name, counted by the demo (not part of the route record). */
  calls: Record<string, number>;
}

interface Run {
  title: string;
  text: string;
  groqDown?: boolean;
  options?: ChatOptions;
  /** What the SPEC says should happen: printed before the run. */
  expect?: string;
  /** Checks specific to this run, on top of the ones every run gets. */
  checks?: (outcome: Outcome) => void;
}

const totals = { pass: 0, fail: 0 };

function check(label: string, ok: boolean): void {
  console.log(`    ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (ok) totals.pass++;
  else {
    totals.fail++;
    process.exitCode = 1;
  }
}

function skip(label: string): void {
  console.log(`    SKIP  ${label}`);
}

function printAnswer(res: RoutedResponse): void {
  const { inputTokens, outputTokens, cachedTokens } = res.usage;
  console.log(
    `  answer from ${res.provider} (${res.model}) in ${ms(res.latencyMs)}, stopReason ${res.stopReason}, ` +
      `tokens: ${inputTokens} in, ${outputTokens} out, ${cachedTokens} cached`,
  );
  const text = res.text.trim();
  for (const line of redact(text || "(empty)").split("\n")) console.log(`    | ${line}`);
  if (!text && res.stopReason === "max_tokens") {
    console.log("    (the model spent its whole budget thinking: reasoning counts as output, C7)");
  }
}

function printRouterError(err: RouterError): void {
  console.log(`  no answer: RouterError kind ${err.kind}`);
  for (const e of err.errors) {
    // The message names the provider and the failure; the key is masked in it (C2).
    console.log(`    [${e.kind}, ${e.retryable ? "retryable" : "not retryable"}] ${redact(e.message.split("\n")[0] ?? "")}`);
  }
}

function costLine(route: RouteRecord): string {
  const answered = route.attempts.find((a) => a.outcome === "ok");
  if (!answered) return "0 EUR (nothing answered, nothing priced: R3, decision 11)";
  if (answered.location === "local") return "0 EUR (the local model is free)";
  if (route.estimatedCostEur === null) return "unknown: this cloud model has no line in src/router/prices.ts (decision 11)";
  const perThousand = (route.estimatedCostEur * 1000).toFixed(2);
  const charged = answered.freeTier ? "free tier, so nothing was charged" : "paid tier";
  return `${route.estimatedCostEur.toFixed(6)} EUR at paid list prices (${perThousand} EUR per 1,000 such requests); ${charged}`;
}

function printRoute(route: RouteRecord, providers: Watched[]): void {
  const lock = route.privacyLock
    ? `ON (${route.piiTypes.length > 0 ? `pii: ${route.piiTypes.join(", ")}` : "forceLocal"}): local providers only`
    : "off: no PII found, the cloud is allowed";
  const reasons = route.difficulty.reasons.length > 0 ? `: ${route.difficulty.reasons.join("; ")}` : "";
  console.log("  route record (R1)");
  console.log(`    privacy lock   : ${lock}`);
  console.log(`    difficulty     : ${route.difficulty.level}${reasons}`);
  console.log("    attempts       :");
  route.attempts.forEach((a, i) => {
    const free = a.freeTier ? "  free tier" : "";
    console.log(
      `      ${i + 1}. ${a.provider.padEnd(7)} ${a.model.padEnd(22)} ${a.location.padEnd(6)} ${a.outcome.padEnd(13)} ${ms(a.latencyMs).padStart(8)}${free}`,
    );
  });
  if (route.notConfigured.length > 0) console.log(`    not configured : ${route.notConfigured.join(", ")} (no key, left out: C3)`);
  console.log(`    reason         : ${route.reason}`);
  console.log(`    cost           : ${costLine(route)}`);
  console.log(`    total time     : ${ms(route.totalLatencyMs)}`);
  console.log(`  calls made (counted by the demo): ${providers.map((p) => `${p.name} ${p.calls}`).join(", ")}`);
}

async function route(run: Run, json: boolean): Promise<string> {
  console.log(`\n=== ${run.title}`);
  console.log(`  request : ${redact(run.text)}`);
  if (run.options?.forceLocal) console.log("  options : forceLocal (L3)");
  if (run.expect) console.log(`  expect  : ${run.expect}`);
  console.log("  the router walks its candidates:");

  const { router, providers } = buildRouter(run.groqDown ?? false);
  const request: ChatRequest = { maxTokens: MAX_TOKENS, system: SYSTEM, messages: [{ role: "user", content: run.text }] };
  let outcome: Outcome;
  try {
    const answer = await router.chat(request, run.options);
    outcome = { route: answer.route, answer, calls: {} };
    printAnswer(answer);
  } catch (err) {
    if (!(err instanceof RouterError)) throw err;
    outcome = { route: err.route, error: err, calls: {} };
    printRouterError(err);
  }
  for (const p of providers) outcome.calls[p.name] = p.calls;
  printRoute(outcome.route, providers);
  if (json) console.log(JSON.stringify(outcome.route, null, 2).replace(/^/gm, "    "));

  const cloud = providers.filter((p) => p.location === "cloud");
  const cloudCalls = cloud.reduce((sum, p) => sum + p.calls, 0);
  if (outcome.route.privacyLock) {
    const where = outcome.answer ? "answered on this machine" : "no answer, and nothing was sent to the cloud";
    console.log(`  => locked: ${where} (${cloud.map((p) => `${p.name} ${p.calls} calls`).join(", ") || "no cloud provider configured"}).`);
    if (outcome.error) console.log("     A locked request never falls back to the cloud, even when the local model is down (L2).");
  }
  if (outcome.route.attempts.some((a) => a.location === "local" && a.outcome === "unreachable")) {
    console.log(`  Ollama is not reachable at ${LOCAL_BASE_URL}: start it (\`ollama serve\` or the desktop app) to see ${LOCAL_MODEL} answer.`);
  }

  console.log("  checks");
  // Every run: nothing private in the record (R2), and a locked request stays local (L1, T2).
  // (A text of a few characters, like "ok", could match a rule label by chance: only longer ones count.)
  const recordJson = JSON.stringify(outcome.route);
  const sent = run.text.length >= 20 ? [run.text] : [];
  const leaks = [...sent, ...piiValues(run.text)].filter((value) => recordJson.includes(value));
  check("the route record holds no message text and no detected PII (R2)", leaks.length === 0);
  if (outcome.route.privacyLock) check("locked: the cloud was called 0 times (L1, L2, T2)", cloudCalls === 0);
  check("no provider was called twice (F5)", providers.every((p) => p.calls <= 1));
  run.checks?.(outcome);
  return outcome.route.reason;
}

// --- The tour: the spec's two examples

const groqConfigured = groqProviderFromEnv() !== undefined;
const geminiConfigured = geminiProviderFromEnv() !== undefined;

const TOUR: Run[] = [
  {
    title: "1. Spec example 1: a support ticket with an email and an IBAN",
    text: EXAMPLE_1,
    expect:
      'locked to the local model, cost 0, zero cloud calls: "locked (pii: email, iban) -> ollama". ' +
      "Ollama stopped: RouterError privacy_lock, still zero cloud calls.",
    checks: ({ route, answer, error }) => {
      const sameTypes = route.piiTypes.join(",") === "email,iban";
      check("privacy lock ON, PII types email and iban; 502 and v2.14 are not phones (L1, P6, R1)", route.privacyLock && sameTypes);
      check("only the local provider was a candidate (F2: locked -> [local])", route.attempts.length === 1 && route.attempts[0]?.provider === "ollama");
      check("cost 0 (R3)", route.estimatedCostEur === 0);
      if (answer) check('reason is "locked (pii: email, iban) -> ollama"', route.reason === "locked (pii: email, iban) -> ollama");
      else {
        const kind = route.attempts[0]?.outcome ?? "?";
        const want = `locked (pii: email, iban) + ollama failed (${kind}): locked, never sent to the cloud`;
        check(`RouterError privacy_lock with its route (L2, R4): "${want}"`, error?.kind === "privacy_lock" && route.reason === want);
      }
    },
  },
  {
    title: "2. Spec example 2: complex, no PII, with Groq forced down",
    text: EXAMPLE_2,
    groqDown: true,
    expect: 'Groq fails with rate_limited (retryable), Gemini answers: "complex + groq failed (rate_limited) -> gemini", free tier.',
    checks: ({ route, answer, calls }) => {
      check("not locked, complex (D2: analysis keyword)", !route.privacyLock && route.difficulty.level === "complex");
      check(
        "groq tried first, failed with rate_limited, called once (F2, F3, F5)",
        route.attempts[0]?.provider === "groq" && route.attempts[0].outcome === "rate_limited" && calls.groq === 1,
      );
      if (!geminiConfigured) {
        skip("Gemini is not configured (GEMINI_API_KEY is not set): the SPEC's \"-> gemini\" needs it");
        return;
      }
      check('reason is "complex + groq failed (rate_limited) -> gemini"', route.reason === "complex + groq failed (rate_limited) -> gemini");
      check(
        "gemini answered on its free tier, estimatedCostEur > 0 (R1, R3)",
        answer?.provider === "gemini" && route.attempts[1]?.freeTier === true && (route.estimatedCostEur ?? 0) > 0,
      );
    },
  },
  {
    title: "3. Spec example 2 again, nothing forced",
    text: EXAMPLE_2,
    expect: 'Groq answers first: "complex -> groq", free tier.',
    checks: ({ route, answer }) => {
      if (!groqConfigured) {
        skip("Groq is not configured (GROQ_API_KEY is not set): nothing to show here");
        return;
      }
      const want = `complex -> groq${geminiConfigured ? "" : "; not configured: gemini"}`;
      check(`reason is "${want}"`, route.reason === want);
      check(
        "groq answered on its free tier, estimatedCostEur > 0 (R1, R3)",
        answer?.provider === "groq" && route.attempts[0]?.freeTier === true && (route.estimatedCostEur ?? 0) > 0,
      );
    },
  },
];

function printSetup(): void {
  const { providers } = buildRouter(false); // L4 is checked here, before any call
  const configured = new Map(providers.map((p) => [p.name, p.model]));
  const cloudLine = (name: string, keyVar: string): string =>
    configured.has(name) ? `${configured.get(name)}, configured (key from the root .env, never shown)` : `NOT configured: ${keyVar} is not set in the root .env`;
  console.log("AegisGate router demo (SPEC Phase 2, T3). Real calls; keys and detected PII are never printed.");
  console.log(`  local          : ollama  ${LOCAL_MODEL} at ${LOCAL_BASE_URL}`);
  console.log(`  cloud, in order: groq    ${cloudLine("groq", "GROQ_API_KEY")}`);
  console.log(`                   gemini  ${cloudLine("gemini", "GEMINI_API_KEY")}`);
  console.log(`  internal terms : ${INTERNAL_TERMS.length} from PII_INTERNAL_TERMS (not shown)`);
}

// --- Main

const OPTIONS = ["--groq-down", "--force-local", "--json"];
const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("--"));
const unknown = flags.filter((f) => !OPTIONS.includes(f));
const text = args.filter((a) => !a.startsWith("--")).join(" ").trim();
const groqDown = flags.includes("--groq-down");
const forceLocal = flags.includes("--force-local");
const json = flags.includes("--json");

if (unknown.length > 0) {
  console.error(`Unknown option ${unknown.join(", ")}. Options: ${OPTIONS.join(", ")}, then your text.`);
  process.exitCode = 1;
} else if (!text && (groqDown || forceLocal)) {
  console.error('--groq-down and --force-local apply to your own text: npm run try:router -w @aegisgate/gateway -- --groq-down "your text"');
  process.exitCode = 1;
} else {
  let ready = false;
  try {
    printSetup();
    ready = true;
  } catch (err) {
    // L4: a "local" provider pointed at a remote host would silently break the privacy lock.
    console.error(`Cannot build the router: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
  if (ready && !text) {
    const reasons: string[] = [];
    for (const run of TOUR) reasons.push(await route(run, json));
    console.log("\n=== Summary");
    reasons.forEach((reason, i) => console.log(`  ${i + 1}. ${reason}`));
    console.log(`  checks: ${totals.pass} passed, ${totals.fail} failed`);
    console.log('\nTry your own: npm run try:router -w @aegisgate/gateway -- [--groq-down] [--force-local] [--json] "your text"');
  } else if (ready) {
    const title = `your text${groqDown ? ", with Groq forced down" : ""}`;
    await route({ title, text, groqDown, options: { forceLocal } }, json);
    console.log(`\n  checks: ${totals.pass} passed, ${totals.fail} failed`);
  }
}
