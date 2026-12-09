export type Config = {
  provider: "openai-compatible";
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  requestTimeoutMs?: number;
  reasoningEffort?: "low" | "medium" | "high";
};

export type ConfigDefaults = Partial<Config>;

export function createDefaultConfig(overrides: ConfigDefaults = {}): Config {
  return {
    provider: "openai-compatible",
    baseUrl: "http://localhost:8000/v1",
    apiKeyEnv: "PERMABOT_API_KEY",
    model: "your-model-id",
    temperature: 0.2,
    maxTokens: 8192,
    requestTimeoutMs: 120000,
    reasoningEffort: "high",
    ...overrides
  };
}

