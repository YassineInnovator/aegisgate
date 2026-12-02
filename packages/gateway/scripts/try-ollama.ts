// Manual tests: real calls to your local Ollama, to SEE what OllamaProvider returns.
// Each scenario shows one rule of SPEC.md, says what to look for, then checks it.
//
// Start Ollama first (`ollama serve` or the desktop app), then from the repo root:
//   npm run try -w @aegisgate/gateway                         list the scenarios
//   npm run try -w @aegisgate/gateway -- truncate             run one scenario
//   npm run try -w @aegisgate/gateway -- all                  run them all
//   npm run try -w @aegisgate/gateway -- "Your own question"  ask anything
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  OLLAMA_DEFAULT_BASE_URL,
  OllamaProvider,
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type OllamaProviderOptions,
} from "../src/index.js";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const BASE_URL = process.env.OLLAMA_BASE_URL || OLLAMA_DEFAULT_BASE_URL;
const MODEL = process.env.MODEL_NAME ?? "qwen2.5:3b";

function ollama(overrides: Partial<OllamaProviderOptions> = {}): OllamaProvider {
  return new OllamaProvider({ model: MODEL, baseURL: BASE_URL, ...overrides });
}

function ask(content: string, extra: Partial<ChatRequest> = {}): ChatRequest {
  return { maxTokens: 200, messages: [{ role: "user", content }], ...extra };
}

function check(label: string, ok: boolean): void {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) process.exitCode = 1;
}

function printResponse(res: ChatResponse): void {
  console.log(`  text       : ${res.text.trim()}`);
  console.log(`  stopReason : ${res.stopReason}`);
  console.log(`  usage      : input ${res.usage.inputTokens} | output ${res.usage.outputTokens} | cached ${res.usage.cachedTokens}`);
  console.log(`  provider   : ${res.provider} | model: ${res.model} | latency: ${Math.round(res.latencyMs)} ms`);
}

/** Runs chat() and returns the response, or the ProviderError it threw (printed either way). */
async function call(provider: OllamaProvider, request: ChatRequest): Promise<ChatResponse | ProviderError> {
  try {
    const res = await provider.chat(request);
    printResponse(res);
    return res;
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err; // AC7 says this never happens
    const router = err.retryable ? "try the next provider" : err.kind === "auth" ? "stop and alert" : "stop";
    console.log(`  ProviderError: kind=${err.kind} | retryable=${err.retryable} | status=${err.status ?? "-"}`);
    console.log(`  message      : ${err.message.split("\n")[0]}`);
    console.log(`  the router (Phase 2) will: ${router}`);
    return err;
  }
}

interface Scenario {
  what: string;
  lookFor: string;
  run(): Promise<void>;
}

const scenarios: Record<string, Scenario> = {
  basic: {
    what: "A plain question: every field of ChatResponse (AC4).",
    lookFor: "stopReason end_turn, provider ollama, location local, a latency in ms.",
    async run() {
      const provider = ollama();
      const res = await call(provider, ask("In one sentence, what does an API gateway do?"));
      check("location is local (AC2)", provider.location === "local");
      check("got a response, not an error", !(res instanceof ProviderError));
      if (!(res instanceof ProviderError)) check("stopReason is end_turn", res.stopReason === "end_turn");
    },
  },

  system: {
    what: "The same question without, then with, a system prompt (AC3: system is sent only when given).",
    lookFor: "the second answer follows the system prompt: one sentence, in French.",
    async run() {
      const question = "Give me tips to secure a REST API.";
      console.log("  --- without system");
      await call(ollama(), ask(question));
      console.log("  --- with system: 'Answer in exactly one short sentence, in French.'");
      const res = await call(ollama(), ask(question, { system: "Answer in exactly one short sentence, in French." }));
      check("got a response", !(res instanceof ProviderError));
    },
  },

  truncate: {
    what: "maxTokens 15 on a long answer: the model is cut off (AC4, AC5).",
    lookFor: "stopReason max_tokens, output tokens = 15, text cut mid-sentence. Never trust a cut answer.",
    async run() {
      const res = await call(ollama(), ask("Explain in detail how HTTPS works.", { maxTokens: 15 }));
      if (!(res instanceof ProviderError)) {
        check("stopReason is max_tokens", res.stopReason === "max_tokens");
        check("output tokens <= 15", res.usage.outputTokens <= 15);
      }
    },
  },

  cache: {
    what: "The same request twice: Ollama reuses what it already computed for the prompt.",
    lookFor:
      "on call 2, cached > 0 and input almost 0. Latency barely moves: with a short prompt, most of the time is spent writing the answer.",
    async run() {
      const provider = ollama();
      const request = ask("List three uses of a reverse proxy.", { system: "You are a concise ops assistant." });
      console.log("  --- call 1");
      await call(provider, request);
      console.log("  --- call 2 (same request)");
      const second = await call(provider, request);
      if (!(second instanceof ProviderError)) check("call 2 reports cached tokens", second.usage.cachedTokens > 0);
    },
  },

  "bad-model": {
    what: "A model Ollama doesn't have: a 4xx becomes a non-retryable ProviderError (AC7).",
    lookFor: "kind bad_request, retryable false: retrying elsewhere would not fix a wrong request.",
    async run() {
      const res = await call(ollama({ model: "does-not-exist:1b" }), ask("Hello"));
      check("threw a ProviderError", res instanceof ProviderError);
      if (res instanceof ProviderError) check("kind is bad_request, not retryable", res.kind === "bad_request" && !res.retryable);
    },
  },

  timeout: {
    what: "A 50 ms timeout on a long answer: the call is abandoned after ONE attempt (AC6, AC7).",
    lookFor: "kind timeout, retryable true. The SDK did not retry: retries belong to the router.",
    async run() {
      const res = await call(ollama({ timeoutMs: 50 }), ask("Write a 300-word essay on caching.", { maxTokens: 400 }));
      check("threw a ProviderError", res instanceof ProviderError);
      if (res instanceof ProviderError) check("kind is timeout, retryable", res.kind === "timeout" && res.retryable);
    },
  },

  down: {
    what: "Nothing listens on the address (like Ollama being stopped): connection error (AC7).",
    lookFor: "kind unreachable, retryable true. This is the case where the router falls back to another provider.",
    async run() {
      const res = await call(ollama({ baseURL: "http://127.0.0.1:1" }), ask("Hello"));
      check("threw a ProviderError", res instanceof ProviderError);
      if (res instanceof ProviderError) check("kind is unreachable, retryable", res.kind === "unreachable" && res.retryable);
    },
  },
};

async function runScenario(name: string, scenario: Scenario): Promise<void> {
  console.log(`\n=== ${name}: ${scenario.what}`);
  console.log(`  look for: ${scenario.lookFor}`);
  await scenario.run();
}

const arg = process.argv.slice(2).join(" ").trim();
console.log(`endpoint: ${BASE_URL} | model: ${MODEL}`);

if (!arg) {
  console.log("\nScenarios (npm run try -w @aegisgate/gateway -- <name>):");
  for (const [name, s] of Object.entries(scenarios)) console.log(`  ${name.padEnd(10)} ${s.what}`);
  console.log(`  ${"all".padEnd(10)} every scenario above, in order`);
  console.log(`  ${'"..."'.padEnd(10)} any other text is sent as your own question`);
} else if (arg === "all") {
  for (const [name, s] of Object.entries(scenarios)) await runScenario(name, s);
} else if (scenarios[arg]) {
  await runScenario(arg, scenarios[arg]);
} else {
  console.log(`\n=== your question: ${arg}`);
  await call(ollama(), ask(arg, { maxTokens: 400 }));
}
