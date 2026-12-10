/**
 * Centralized AI provider factory and truthful status reporter.
 *
 * Keeps provider selection explicit:
 *  - Default is ALWAYS `mock` (`MockEmailIntelligenceProvider`).
 *  - `gemini` is used ONLY when explicitly selected via `MAILOPS_AI_PROVIDER=gemini`
 *    and requires `GEMINI_API_KEY` in the server-side environment.
 *  - Never exposes raw API keys in status summaries.
 *  - Distinguishes "configured (not tested yet)" from "connected & verified".
 */
import { isGeminiApiKeyConfigured, readGeminiApiKeyFromEnv } from '../config/env-loader';
import {
  RuntimeSafetyGuardError,
  type EnvRecord,
  type RuntimeSafetyConfig,
} from '../config/runtime-config';
import {
  DEFAULT_GEMINI_MODEL,
  GeminiEmailIntelligenceProvider,
  type GeminiUsageSnapshot,
} from './gemini-provider';
import { MockEmailIntelligenceProvider } from './mock-provider';
import type { AiProviderMode, EmailIntelligenceProvider } from './types';

export type AiConnectivityStatus =
  | 'offline_mock'
  | 'configured_untested'
  | 'connected_verified'
  | 'error';

export interface AiProviderStatusSummary {
  readonly selectedProvider: 'mock' | 'gemini' | 'off';
  readonly providerName: string;
  readonly mode: AiProviderMode;
  readonly model: string;
  readonly apiKeyConfigured: boolean;
  readonly connectivityState: AiConnectivityStatus;
  readonly statusLabel: string;
  readonly statusDetail: string;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly usage: {
    readonly totalCalls: number;
    readonly succeededCalls: number;
    readonly failedCalls: number;
    readonly rateLimitedCalls: number;
    readonly promptTokens: number;
    readonly candidatesTokens: number;
    readonly totalTokens: number;
    readonly lastCallAt: string | null;
  };
}

/**
 * Instantiates the configured `EmailIntelligenceProvider`.
 * Defaults to `MockEmailIntelligenceProvider` unless `runtimeConfig.aiProvider === 'gemini'`.
 */
export function createAiProviderFromConfig(
  runtimeConfig: RuntimeSafetyConfig,
  env: EnvRecord = process.env,
): EmailIntelligenceProvider {
  if (runtimeConfig.aiProvider === 'gemini') {
    const apiKey = readGeminiApiKeyFromEnv(env);
    if (!apiKey) {
      throw new RuntimeSafetyGuardError(
        'INVALID_RUNTIME_CONFIG',
        'MAILOPS_AI_PROVIDER=gemini requires GEMINI_API_KEY to be set in your local .env file or server environment.',
      );
    }
    return new GeminiEmailIntelligenceProvider({
      apiKey,
      model: runtimeConfig.geminiModel,
      timeoutMs: runtimeConfig.aiTimeoutMs,
      maxOutputTokens: runtimeConfig.geminiMaxOutputTokens,
      maxRetries: runtimeConfig.geminiMaxRetries,
      maxConcurrentRequests: runtimeConfig.geminiMaxConcurrency,
    });
  }

  return new MockEmailIntelligenceProvider();
}

/**
 * Produces a safe, secret-free status report for the active AI provider.
 * Never claims Gemini is connected merely because `GEMINI_API_KEY` exists in `.env`.
 */
export function describeAiProviderStatus(
  provider: EmailIntelligenceProvider,
  runtimeConfig: RuntimeSafetyConfig,
  env: EnvRecord = process.env,
): AiProviderStatusSummary {
  const apiKeyConfigured = isGeminiApiKeyConfigured(env);

  if (provider instanceof GeminiEmailIntelligenceProvider) {
    const usage: GeminiUsageSnapshot = provider.getUsageSnapshot();
    const connectivityState: AiConnectivityStatus =
      usage.connectivityState === 'verified'
        ? 'connected_verified'
        : usage.connectivityState === 'error'
          ? 'error'
          : 'configured_untested';

    const statusLabel =
      connectivityState === 'connected_verified'
        ? 'Gemini connected (verified)'
        : connectivityState === 'error'
          ? 'Gemini connection error'
          : 'Gemini configured (not tested yet)';

    const statusDetail =
      connectivityState === 'connected_verified'
        ? `Using ${provider.model} for email insights and suggested replies. Every reply still requires your approval.`
        : connectivityState === 'error'
          ? usage.lastErrorMessage || 'The last Gemini request failed safely. Hazel never sends emails automatically.'
          : `Ready to use ${provider.model} when you refresh the inbox or draft a reply. No live request has been made yet.`;

    return {
      selectedProvider: 'gemini',
      providerName: provider.name,
      mode: provider.mode,
      model: provider.model,
      apiKeyConfigured: true,
      connectivityState,
      statusLabel,
      statusDetail,
      lastErrorCode: usage.lastErrorCode,
      lastErrorMessage: usage.lastErrorMessage,
      usage: {
        totalCalls: usage.totalCalls,
        succeededCalls: usage.succeededCalls,
        failedCalls: usage.failedCalls,
        rateLimitedCalls: usage.rateLimitedCalls,
        promptTokens: usage.promptTokens,
        candidatesTokens: usage.candidatesTokens,
        totalTokens: usage.totalTokens,
        lastCallAt: usage.lastCallAt,
      },
    };
  }

  return {
    selectedProvider: runtimeConfig.aiProvider === 'off' ? 'off' : 'mock',
    providerName: provider.name,
    mode: provider.mode,
    model: provider.mode === 'mock' ? 'mock-mailops-v1' : DEFAULT_GEMINI_MODEL,
    apiKeyConfigured,
    connectivityState: 'offline_mock',
    statusLabel: 'Offline practice mode',
    statusDetail: apiKeyConfigured
      ? 'Using the offline practice assistant. A Gemini API key is saved locally, but MAILOPS_AI_PROVIDER is set to mock.'
      : 'Using the offline practice assistant with no external AI service connected.',
    lastErrorCode: null,
    lastErrorMessage: null,
    usage: {
      totalCalls: 0,
      succeededCalls: 0,
      failedCalls: 0,
      rateLimitedCalls: 0,
      promptTokens: 0,
      candidatesTokens: 0,
      totalTokens: 0,
      lastCallAt: null,
    },
  };
}
