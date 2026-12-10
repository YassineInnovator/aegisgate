// Shared body of the cloud smoke scripts (T3): one real chat() against a free tier.
// The API key is read from the root .env by the provider factory and never printed (C2).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ProviderError, type Provider } from "../src/index.js";

/** Loads the root .env into process.env. Variables already set are kept. */
export function loadRootEnv(): void {
  const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
}

export interface CloudSmoke {
  /** "Groq", "Gemini". */
  label: string;
  /** The factory's result: undefined when the key is not set (C3). */
  provider: Provider | undefined;
  keyVar: string;
  modelVar: string;
  /** Where to create a free key. */
  keyUrl: string;
  /** Extra hint printed for a bad_request error. */
  badRequestHint: string;
}

export async function runCloudSmoke(smoke: CloudSmoke): Promise<void> {
  const { label, provider } = smoke;
  if (!provider) {
    // C3: not configured is not an error, so the script exits cleanly (code 0).
    console.log(`${label} is not configured: ${smoke.keyVar} is not set. Nothing to test.`);
    console.log(`Create a free key at ${smoke.keyUrl}, then add ${smoke.keyVar}=... to the root .env.`);
    return;
  }

  console.log(`provider: ${provider.name} (${provider.location}) | model: ${provider.model} (${smoke.modelVar} to change it)`);
  try {
    const res = await provider.chat({
      // Room for the model's reasoning or thinking, which counts as output (C7).
      maxTokens: 600,
      system: "You are a concise engineering assistant. Answer in two sentences.",
      messages: [{ role: "user", content: "Compare Redis and Memcached for a web session cache." }],
    });

    console.log(`text: ${res.text.trim()}`);
    console.log(`stopReason: ${res.stopReason} | usage: ${JSON.stringify(res.usage)} | latency: ${Math.round(res.latencyMs)} ms`);
    console.log(`model (as answered): ${res.model}`);

    const ok = provider.location === "cloud" && res.text.trim().length > 0;
    console.log(ok ? "SMOKE OK" : "SMOKE FAIL: empty text or wrong location");
    if (!ok && res.stopReason === "max_tokens") {
      console.log("The model spent its whole budget before answering (reasoning or thinking counts as output).");
    }
    if (!ok) process.exitCode = 1;
  } catch (err) {
    if (err instanceof ProviderError) {
      // The message is masked: it never contains the key.
      console.error(`SMOKE FAIL [${err.kind}, retryable: ${err.retryable}] ${err.message}`);
      if (err.kind === "auth") console.error(`Check ${smoke.keyVar} in the root .env.`);
      if (err.kind === "rate_limited") console.error("Free tier limit reached: wait a minute (or until tomorrow for a daily limit).");
      if (err.kind === "bad_request") console.error(smoke.badRequestHint);
    } else {
      console.error("SMOKE FAIL", err);
    }
    process.exitCode = 1;
  }
}
