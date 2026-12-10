// Manual smoke test (T3): one real chat() against the Gemini API free tier.
// Run from the repo root: npm run smoke:gemini -w @aegisgate/gateway
// Reads GEMINI_API_KEY and GEMINI_MODEL (optional) from the root .env. Without a key, says so and exits 0.
import { geminiProviderFromEnv } from "../src/index.js";
import { loadRootEnv, runCloudSmoke } from "./cloud-smoke.js";

loadRootEnv();
await runCloudSmoke({
  label: "Gemini",
  provider: geminiProviderFromEnv(),
  keyVar: "GEMINI_API_KEY",
  modelVar: "GEMINI_MODEL",
  keyUrl: "https://aistudio.google.com/apikey",
  badRequestHint:
    "Check GEMINI_MODEL (the model may be retired or not free) and GEMINI_API_KEY: Gemini answers an invalid key with HTTP 400, not 401.",
});
