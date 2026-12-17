import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

export type ModelEnv = {
  LLM_PROVIDER?: string;
  LLM_MODEL?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
};

const DEFAULT_MODELS: Record<string, string> = {
  google: "gemini-3.5-flash-lite",
  openai: "gpt-4.1-mini",
  anthropic: "claude-haiku-4-5",
};

/** Returns null when no provider is configured, so the API still runs without credentials. */
export function resolveModel(env: ModelEnv): LanguageModel | null {
  const provider = (env.LLM_PROVIDER ?? "google").toLowerCase();
  const modelId = env.LLM_MODEL || DEFAULT_MODELS[provider];
  if (!modelId) return null;
  if (provider === "google" && env.GOOGLE_GENERATIVE_AI_API_KEY) {
    return createGoogleGenerativeAI({ apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY })(modelId);
  }
  if (provider === "openai" && env.OPENAI_API_KEY) return createOpenAI({ apiKey: env.OPENAI_API_KEY })(modelId);
  if (provider === "anthropic" && env.ANTHROPIC_API_KEY) return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(modelId);
  return null;
}
