export type AIMessage = {
  role: string;
  content: string;
};

export type AIProviderConfig = {
  apiKey: string;
  model: string;
  systemPrompt: string;
  temperature?: number;
  frequencyPenalty?: number; // Такрорларни камайтириш (0..2)
  presencePenalty?: number; // Янги мавзуларни рағбатлантириш (0..2)
  maxTokens?: number;
  imageBase64?: string; // Vision үчін - Base64 расм
  imageMimeType?: string; // MIME типи (image/jpeg, image/png, и т.д.)
};

export type AIProviderResponse = {
  content: string;
  tokensUsed?: number;
};

export interface AIProvider {
  ask(
    message: string,
    history: AIMessage[],
    config: AIProviderConfig
  ): Promise<AIProviderResponse>;
}
