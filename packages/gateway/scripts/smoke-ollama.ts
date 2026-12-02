// Manual smoke test (AC8): one real chat() against your local Ollama.
// Run from the repo root: npm run smoke -w @aegisgate/gateway
// Reads OLLAMA_BASE_URL (default http://127.0.0.1:11434) and MODEL_NAME from the root .env.
// Deliberately NOT ANTHROPIC_BASE_URL: tools such as Claude Code set it to the cloud API in
// child processes, and .env never overrides a variable that is already set.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OLLAMA_DEFAULT_BASE_URL, OllamaProvider, ProviderError } from "../src/index.js";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const baseURL = process.env.OLLAMA_BASE_URL || OLLAMA_DEFAULT_BASE_URL;
const provider = new OllamaProvider({ model: process.env.MODEL_NAME ?? "qwen2.5:3b", baseURL });
console.log(`endpoint: ${baseURL}`);

try {
  const res = await provider.chat({
    maxTokens: 100,
    system: "You are a concise ops assistant. Answer in one sentence.",
    messages: [{ role: "user", content: "Why should a request containing an IBAN stay on a local model?" }],
  });

  console.log(`provider: ${res.provider} (${provider.location}) | model: ${res.model}`);
  console.log(`text: ${res.text}`);
  console.log(`stopReason: ${res.stopReason} | usage: ${JSON.stringify(res.usage)} | latency: ${Math.round(res.latencyMs)} ms`);

  const ok = provider.location === "local" && res.text.trim().length > 0;
  console.log(ok ? "SMOKE OK" : "SMOKE FAIL: empty text or wrong location");
  if (!ok) process.exitCode = 1;
} catch (err) {
  if (err instanceof ProviderError) {
    console.error(`SMOKE FAIL [${err.kind}, retryable: ${err.retryable}] ${err.message}`);
    if (err.kind === "unreachable") console.error("Is Ollama running? Start it with: ollama serve");
  } else {
    console.error("SMOKE FAIL", err);
  }
  process.exitCode = 1;
}
