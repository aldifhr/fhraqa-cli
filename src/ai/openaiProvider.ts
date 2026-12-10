import { FhraqaError } from "../utils/errors.js";
import type { AICompletionRequest, AIProvider } from "./types.js";

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

/** Minimal OpenAI-compatible chat-completions client. No extra dependencies. */
export class OpenAICompatibleProvider implements AIProvider {
  readonly name = "openai-compatible";
  readonly model: string;

  private readonly endpoint: string;
  private readonly apiKey: string;

  constructor(endpoint: string, model: string, apiKey: string) {
    this.endpoint = endpoint;
    this.model = model;
    this.apiKey = apiKey;
  }

  isConfigured(): boolean {
    return true;
  }

  private async send(body: Record<string, unknown>, url: string, signal?: AbortSignal): Promise<Response> {
    try {
      return await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new FhraqaError(`Could not reach AI endpoint ${url}: ${message}`, {
        code: "AI_ENDPOINT_UNREACHABLE",
        hint: "Check ai.endpoint and network connectivity, or unset the API key to use the offline provider.",
      });
    }
  }

  async completeJson<T>(request: AICompletionRequest): Promise<T> {
    const url = `${this.endpoint.replace(/\/$/, "")}/chat/completions`;
    const messages = [
      { role: "system", content: request.system },
      { role: "user", content: request.prompt },
    ];
    const signal = (request as AICompletionRequest & { signal?: AbortSignal }).signal;

    let response = await this.send(
      {
        model: this.model,
        temperature: request.temperature ?? 0.2,
        response_format: { type: "json_object" },
        messages,
      },
      url,
      signal,
    );

    // Some OpenAI-compatible servers reject response_format (400/404/422) or
    // gate it behind a different quota (429). Retry once without it: the
    // system prompt still demands JSON and the parser below enforces it.
    if (!response.ok && [400, 404, 422, 429].includes(response.status)) {
      await response.text().catch(() => "");
      response = await this.send(
        { model: this.model, temperature: request.temperature ?? 0.2, messages },
        url,
        signal,
      );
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

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new FhraqaError(`AI endpoint returned invalid JSON: ${message}`, { code: "AI_BAD_RESPONSE" });
    }

    const choices = (payload as ChatCompletionResponse)?.choices;
    const content = choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new FhraqaError("AI endpoint response did not contain a message with JSON content.", {
        code: "AI_BAD_RESPONSE",
      });
    }

    const cleaned = content
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
    try {
      return JSON.parse(cleaned) as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new FhraqaError(`Failed to parse AI JSON response: ${message}. Response was: ${cleaned.slice(0, 300)}`, {
        code: "AI_BAD_RESPONSE",
      });
    }
  }
}
