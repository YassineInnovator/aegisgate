// Manual smoke test (T3): one real chat() against Groq's free plan.
// Run from the repo root: npm run smoke:groq -w @aegisgate/gateway
// Reads GROQ_API_KEY and GROQ_MODEL (optional) from the root .env. Without a key, says so and exits 0.
import { groqProviderFromEnv } from "../src/index.js";
import { loadRootEnv, runCloudSmoke } from "./cloud-smoke.js";

loadRootEnv();
await runCloudSmoke({
  label: "Groq",
  provider: groqProviderFromEnv(),
  keyVar: "GROQ_API_KEY",
  modelVar: "GROQ_MODEL",
  keyUrl: "https://console.groq.com/keys",
  badRequestHint: "Check GROQ_MODEL: the model may have been retired (https://console.groq.com/docs/deprecations).",
});
