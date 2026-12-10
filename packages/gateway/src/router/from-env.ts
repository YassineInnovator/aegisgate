// Builds the Router from config: Ollama as the local provider, Groq then Gemini as the cloud
// fallback (decision 4), each cloud provider left out when its key is missing (C3).
import { parseInternalTerms } from "../pii/scanner.js";
import { geminiProviderFromEnv, type GeminiEnv } from "../providers/gemini.js";
import { groqProviderFromEnv, type GroqEnv } from "../providers/groq.js";
import { parseTrustedHosts } from "../providers/local-host.js";
import { OLLAMA_DEFAULT_BASE_URL, OllamaProvider } from "../providers/ollama.js";
import { Router, type RouterOptions } from "./router.js";

/** The local model when MODEL_NAME is not set (the same default as the Phase 1 scripts). */
export const LOCAL_DEFAULT_MODEL = "qwen2.5:3b";

/** The config routerFromEnv reads. Only these variables. */
export interface RouterEnv extends GroqEnv, GeminiEnv {
  OLLAMA_BASE_URL?: string | undefined;
  MODEL_NAME?: string | undefined;
  LOCAL_TRUSTED_HOSTS?: string | undefined;
  PII_INTERNAL_TERMS?: string | undefined;
}

/**
 * The gateway's Router from config. No call is made here: a cloud provider without its key
 * is "not configured" (left out, named in the route), and OllamaProvider throws at once when
 * OLLAMA_BASE_URL is not loopback or listed in LOCAL_TRUSTED_HOSTS (L4).
 */
export function routerFromEnv(
  env: RouterEnv = process.env,
  options: Omit<RouterOptions, "local" | "cloud" | "internalTerms"> = {},
): Router {
  return new Router({
    ...options,
    local: new OllamaProvider({
      model: env.MODEL_NAME?.trim() || LOCAL_DEFAULT_MODEL,
      baseURL: env.OLLAMA_BASE_URL?.trim() || OLLAMA_DEFAULT_BASE_URL,
      trustedHosts: parseTrustedHosts(env.LOCAL_TRUSTED_HOSTS),
    }),
    // Decision 4: the cloud order is this one line.
    cloud: [
      { name: "groq", provider: groqProviderFromEnv(env) },
      { name: "gemini", provider: geminiProviderFromEnv(env) },
    ],
    internalTerms: parseInternalTerms(env.PII_INTERNAL_TERMS),
  });
}
