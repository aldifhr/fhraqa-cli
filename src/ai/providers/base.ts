import { FhraqaError } from "../../utils/errors.js";
import type { AICompletionRequest, AIProvider } from "../types.js";

export type { AIProvider, AICompletionRequest } from "../types.js";

/** Stable capability description for a provider implementation. */
export interface ProviderCapabilities {
  name: string;
  remote: boolean;
  jsonMode: boolean;
  systemPrompt: boolean;
  temperature: boolean;
  tasks: readonly string[];
}

export type ProviderKind =
  | "local"
  | "openai"
  | "anthropic"
  | "gemini"
  | "openai-compatible"
  | "custom";

/** Declarative capabilities; routing never depends on these. */
export const PROVIDER_CAPABILITIES: Record<ProviderKind, ProviderCapabilities> = {
  local: {
    name: "local",
    remote: false,
    jsonMode: false,
    systemPrompt: false,
    temperature: false,
    tasks: ["plan", "resolve", "act", "assert", "investigate", "recover", "explore"],
  },
  openai: {
    name: "openai",
    remote: true,
    jsonMode: true,
    systemPrompt: true,
    temperature: true,
    tasks: ["plan", "resolve", "assert", "explore", "visual", "classify", "bug", "extract"],
  },
  anthropic: {
    name: "anthropic",
    remote: true,
    jsonMode: true,
    systemPrompt: true,
    temperature: true,
    tasks: ["plan", "resolve", "assert", "explore", "visual", "classify", "bug", "extract"],
  },
  gemini: {
    name: "gemini",
    remote: true,
    jsonMode: true,
    systemPrompt: true,
    temperature: true,
    tasks: ["plan", "resolve", "assert", "explore", "visual", "classify", "bug", "extract"],
  },
  "openai-compatible": {
    name: "openai-compatible",
    remote: true,
    jsonMode: true,
    systemPrompt: true,
    temperature: true,
    tasks: ["plan", "resolve", "assert", "explore", "visual", "classify", "bug", "extract"],
  },
  custom: {
    name: "custom",
    remote: false,
    jsonMode: false,
    systemPrompt: false,
    temperature: false,
    tasks: [],
  },
};

/** Remove optional Markdown fences from a model response before JSON parsing. */
export function stripCodeFences(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}

/** Parse a JSON object returned by a provider, with a consistent error. */
export function parseJsonResponse<T>(raw: unknown): T {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new FhraqaError("AI provider response did not contain JSON text.", { code: "AI_BAD_RESPONSE" });
  }
  const cleaned = stripCodeFences(raw);
  try {
    return JSON.parse(cleaned) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new FhraqaError(`Failed to parse AI JSON response: ${message}. Response was: ${cleaned.slice(0, 300)}`, {
      code: "AI_BAD_RESPONSE",
    });
  }
}

/** Minimal shared HTTP helper for JSON POST endpoints. */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new FhraqaError(`Could not reach AI endpoint ${url}: ${message}`, {
      code: "AI_ENDPOINT_UNREACHABLE",
      hint: "Check ai.endpoint and network connectivity, or use the offline provider.",
    });
  }

  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).slice(0, 500);
    } catch {
      detail = "";
    }
    throw new FhraqaError(
      `AI endpoint returned ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
      { code: "AI_ENDPOINT_ERROR" },
    );
  }

  try {
    return await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new FhraqaError(`AI endpoint returned invalid JSON: ${message}`, { code: "AI_BAD_RESPONSE" });
  }
}

/** Read an optional abort signal attached by callers without widening the contract. */
export function requestSignal(request: AICompletionRequest): AbortSignal | undefined {
  return (request as AICompletionRequest & { signal?: AbortSignal }).signal;
}

/** Re-exported for adapter typing convenience. */
export type CompletionRequest = AICompletionRequest;
export type Provider = AIProvider;
