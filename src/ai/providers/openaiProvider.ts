import type { AICompletionRequest, AIProvider } from "../types.js";
import { parseJsonResponse, postJson, requestSignal } from "./base.js";

export interface OpenAIProviderOptions {
  endpoint?: string;
  model?: string;
  apiKey?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

/** OpenAI Chat Completions adapter. Keys are only read from the environment. */
export class OpenAIProvider implements AIProvider {
  readonly name = "openai";
  readonly model: string;

  private readonly endpoint: string;
  private readonly apiKey: string;

  constructor(options: OpenAIProviderOptions | string = {}, model?: string, apiKey?: string) {
    const opts = typeof options === "string" ? { endpoint: options, model, apiKey } : options;
    this.endpoint = (opts.endpoint ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.model = opts.model ?? "gpt-4o-mini";
    this.apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY ?? "";
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async completeJson<T>(request: AICompletionRequest): Promise<T> {
    const payload = await postJson(
      `${this.endpoint}/chat/completions`,
      {
        model: this.model,
        temperature: request.temperature ?? 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.prompt },
        ],
      },
      { authorization: `Bearer ${this.apiKey}` },
      requestSignal(request),
    );
    const content = (payload as ChatCompletionResponse)?.choices?.[0]?.message?.content;
    return parseJsonResponse<T>(content);
  }
}
