import type { FhraqaConfig } from "@fhraqa/config";
import type { AIProvider } from "./types.js";
import { createConfiguredProvider } from "./providers/registry.js";

/**
 * Backwards-compatible factory used by existing commands. Provider selection
 * now lives in the provider registry, which supports OpenAI, Anthropic,
 * Gemini, OpenAI-compatible and local/custom backends.
 */
export function createAIProvider(config: FhraqaConfig, apiKey?: string): AIProvider {
  return createConfiguredProvider(config, apiKey);
}

export function describeProvider(provider: AIProvider): string {
  return `${provider.name} (${provider.model})`;
}
