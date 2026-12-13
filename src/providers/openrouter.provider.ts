import fetch from "node-fetch";
import { AIMessage, AIProvider, AIProviderConfig, AIProviderResponse } from "../types";

type OpenRouterResponse = {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
  usage?: {
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
};

const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";

function normalizeHistory(history: AIMessage[]) {
  return history.map((message) => ({
    role: message.role === "assistant" || message.role === "diana" ? "assistant" : "user",
    content: message.content,
  }));
}

function extractContent(data: OpenRouterResponse) {
  const content = data.choices?.[0]?.message?.content;

  if (typeof content === "string" && content.trim().length > 0) {
    return content;
  }

  // Ошибку НЕ возвращаем как сообщение — бросаем, чтобы сработал fallback на другого провайдера
  if (data.error?.message) {
    throw new Error(`OpenRouter: ${data.error.message}`);
  }

  throw new Error("OpenRouter: пустой ответ");
}

export class OpenRouterProvider implements AIProvider {
  async ask(
    message: string,
    history: AIMessage[],
    config: AIProviderConfig
  ): Promise<AIProviderResponse> {
    // Агар расм бўлса, Vision моделни ишлатамиз
    let model = config.model;
    let userMessage: any = message;

    if (config.imageBase64 && config.imageMimeType) {
      // Vision модели (актуальный рабочий slug на OpenRouter)
      model = "google/gemini-2.0-flash-001";

      // Формат OpenAI-совместимый (OpenRouter принимает именно такой)
      userMessage = [
        {
          type: "text",
          text: message,
        },
        {
          type: "image_url",
          image_url: {
            url: `data:${config.imageMimeType};base64,${config.imageBase64}`,
          },
        },
      ];
    }

    const response = await fetch(OPENROUTER_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: model,
        messages: [
          { role: "system", content: config.systemPrompt },
          ...normalizeHistory(history),
          { role: "user", content: userMessage },
        ],
        temperature: config.temperature ?? 0.75,
        frequency_penalty: config.frequencyPenalty ?? 0.15,
        presence_penalty: config.presencePenalty ?? 0,
        max_tokens: config.maxTokens ?? 300, // Audit #3: ограничение стоимости
      }),
    });

    const data = (await response.json()) as OpenRouterResponse;

    if (!response.ok && !data.error?.message) {
      throw new Error(`OpenRouter request failed with status ${response.status}`);
    }

    return {
      content: extractContent(data),
      tokensUsed: Number(data.usage?.total_tokens || 0),
    };
  }
}

export const openRouterProvider = new OpenRouterProvider();
