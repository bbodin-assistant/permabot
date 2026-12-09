export type Config = {
  provider: "openai-compatible";
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  contextWindow?: "max" | number;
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
    contextWindow: "max",
    requestTimeoutMs: 120000,
    reasoningEffort: "high",
    ...overrides
  };
}

export function resolveContextWindow(configured: "max" | number | undefined, modelMaximum: number | undefined): number {
  if (!Number.isSafeInteger(modelMaximum) || (modelMaximum ?? 0) < 1) throw new Error("The model server did not report a usable maximum context window; set a model/server that exposes its context limit.");
  if (configured === undefined || configured === "max") return modelMaximum!;
  if (!Number.isSafeInteger(configured) || configured < 1) throw new Error("Context window must be set to max or a positive whole number of tokens.");
  if (configured > modelMaximum!) throw new Error("Configured context window (" + configured.toLocaleString() + " tokens) exceeds this model maximum (" + modelMaximum!.toLocaleString() + " tokens).");
  return configured;
}
