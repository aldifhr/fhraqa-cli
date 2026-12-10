import type { FhraqaConfig } from "@fhraqa/config";
import { LocalAIProvider } from "../localProvider.js";
import { OpenAICompatibleProvider } from "../openaiProvider.js";
import type { AIProvider } from "../types.js";
import {
  PROVIDER_CAPABILITIES,
  type ProviderCapabilities,
  type ProviderKind,
} from "./base.js";
import { AnthropicProvider } from "./anthropicProvider.js";
import { GeminiProvider } from "./geminiProvider.js";
import { OpenAIProvider } from "./openaiProvider.js";

function configuredKey(config: FhraqaConfig, apiKey?: string): string | undefined {
  const fromArgument = typeof apiKey === "string" && apiKey.length > 0 ? apiKey : undefined;
  const fromEnvironment = process.env[config.ai.apiKeyEnv];
  return fromArgument ?? (fromEnvironment && fromEnvironment.length > 0 ? fromEnvironment : undefined);
}

/**
 * Select a provider solely from explicit configuration. API keys are read from
 * the caller or the configured environment variable and are never persisted.
 */
export function createConfiguredProvider(config: FhraqaConfig, apiKey?: string): AIProvider {
  const { provider, model, endpoint } = config.ai;
  const key = configuredKey(config, apiKey);

  switch (provider) {
    case "openai":
      return new OpenAIProvider({ model, apiKey: key });
    case "anthropic":
      return new AnthropicProvider({ model, apiKey: key });
    case "gemini":
      return new GeminiProvider({ model, apiKey: key });
    case "openai-compatible":
      return key && endpoint
        ? new OpenAICompatibleProvider(endpoint, model, key)
        : new LocalAIProvider(model);
    case "custom":
    case "local":
    default:
      return new LocalAIProvider(model);
  }
}

/** Capabilities are descriptive metadata; they never influence agent routing. */
export function providerCapabilities(provider: AIProvider): ProviderCapabilities {
  return PROVIDER_CAPABILITIES[provider.name as ProviderKind] ?? PROVIDER_CAPABILITIES.custom;
}

export { PROVIDER_CAPABILITIES } from "./base.js";
export type { ProviderCapabilities, ProviderKind } from "./base.js";
export { OpenAIProvider } from "./openaiProvider.js";
export { AnthropicProvider } from "./anthropicProvider.js";
export { GeminiProvider } from "./geminiProvider.js";
