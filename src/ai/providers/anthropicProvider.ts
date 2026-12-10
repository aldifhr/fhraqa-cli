import type { AICompletionRequest, AIProvider } from "../types.js";
import { parseJsonResponse, postJson, requestSignal } from "./base.js";

export interface AnthropicProviderOptions {
  endpoint?: string;
  model?: string;
  apiKey?: string;
}

interface MessagesResponse {
  content?: Array<{ type?: string; text?: unknown }>;
}

/** Anthropic Messages adapter with the required version header. */
export class AnthropicProvider implements AIProvider {
  readonly name = "anthropic";
  readonly model: string;

  private readonly endpoint: string;
  private readonly apiKey: string;

  constructor(options: AnthropicProviderOptions | string = {}, model?: string, apiKey?: string) {
    const opts = typeof options === "string" ? { endpoint: options, model, apiKey } : options;
    this.endpoint = (opts.endpoint ?? "https://api.anthropic.com/v1").replace(/\/$/, "");
    this.model = opts.model ?? "claude-3-5-haiku-latest";
    this.apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async completeJson<T>(request: AICompletionRequest): Promise<T> {
    const payload = await postJson(
      `${this.endpoint}/messages`,
      {
        model: this.model,
        max_tokens: request.maxTokens ?? 1024,
        temperature: request.temperature ?? 0.2,
        system: request.system,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: request.prompt }],
          },
        ],
      },
      {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      requestSignal(request),
    );
    const blocks = (payload as MessagesResponse)?.content ?? [];
    const text = blocks.find((block) => block.type === "text")?.text;
    return parseJsonResponse<T>(text);
  }
}
