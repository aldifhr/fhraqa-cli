import type { AICompletionRequest, AIProvider } from "../types.js";
import { parseJsonResponse, postJson, requestSignal } from "./base.js";

export interface GeminiProviderOptions {
  endpoint?: string;
  model?: string;
  apiKey?: string;
}

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
}

/** Google Gemini generateContent adapter; the key is passed as a query parameter. */
export class GeminiProvider implements AIProvider {
  readonly name = "gemini";
  readonly model: string;

  private readonly endpoint: string;
  private readonly apiKey: string;

  constructor(options: GeminiProviderOptions | string = {}, model?: string, apiKey?: string) {
    const opts = typeof options === "string" ? { endpoint: options, model, apiKey } : options;
    this.endpoint = (opts.endpoint ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
    this.model = opts.model ?? "gemini-1.5-flash";
    this.apiKey = opts.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async completeJson<T>(request: AICompletionRequest): Promise<T> {
    const url = `${this.endpoint}/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const payload = await postJson(
      url,
      {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: "user", parts: [{ text: request.prompt }] }],
        generationConfig: {
          temperature: request.temperature ?? 0.2,
          maxOutputTokens: request.maxTokens ?? 1024,
          responseMimeType: "application/json",
        },
      },
      {},
      requestSignal(request),
    );
    const text = (payload as GenerateContentResponse)?.candidates?.[0]?.content?.parts?.[0]?.text;
    return parseJsonResponse<T>(text);
  }
}
