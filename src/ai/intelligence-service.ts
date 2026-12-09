/**
 * AI Email Intelligence service:
 *  - Separates trusted system instructions from untrusted email input.
 *  - Applies pre-AI prompt-injection screening (configurable, on by default).
 *  - Enforces bounded timeouts and safe failure handling on any provider call.
 *  - Strictly validates every provider response via Zod before use.
 *  - Evaluates configurable confidence/uncertainty thresholds for human review.
 *  - Translates validated intelligence into a non-authoritative `TriageResult`
 *    recommendation that STILL passes through the deterministic policy gate.
 */
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';
import { extractKeyDetails } from '../triage/triage';
import type { ActionType, Category, Email, TriageResult, Urgency } from '../types';
import { buildIntelligenceRequest, validateIntelligenceOutput } from './schema';
import type {
  AiEmailCategory,
  AiIntent,
  AiPriority,
  EmailIntelligenceConfig,
  EmailIntelligenceOutcome,
  EmailIntelligenceOutput,
  EmailIntelligenceProvider,
} from './types';

export const DEFAULT_INTELLIGENCE_CONFIG: EmailIntelligenceConfig = {
  timeoutMs: 5_000,
  highConfidenceThreshold: 0.75,
  reviewConfidenceThreshold: 0.6,
  maxBodyChars: 4_000,
  skipOnSuspiciousInjection: true,
};

export function resolveIntelligenceConfig(
  overrides: Partial<EmailIntelligenceConfig> = {},
): EmailIntelligenceConfig {
  const timeoutMs =
    typeof overrides.timeoutMs === 'number' && Number.isFinite(overrides.timeoutMs) && overrides.timeoutMs > 0
      ? Math.min(Math.floor(overrides.timeoutMs), 60_000)
      : DEFAULT_INTELLIGENCE_CONFIG.timeoutMs;

  const reviewConfidenceThreshold =
    typeof overrides.reviewConfidenceThreshold === 'number' &&
    Number.isFinite(overrides.reviewConfidenceThreshold) &&
    overrides.reviewConfidenceThreshold >= 0 &&
    overrides.reviewConfidenceThreshold <= 1
      ? overrides.reviewConfidenceThreshold
      : DEFAULT_INTELLIGENCE_CONFIG.reviewConfidenceThreshold;

  const rawHigh =
    typeof overrides.highConfidenceThreshold === 'number' &&
    Number.isFinite(overrides.highConfidenceThreshold) &&
    overrides.highConfidenceThreshold >= 0 &&
    overrides.highConfidenceThreshold <= 1
      ? overrides.highConfidenceThreshold
      : DEFAULT_INTELLIGENCE_CONFIG.highConfidenceThreshold;
  const highConfidenceThreshold = Math.max(rawHigh, reviewConfidenceThreshold);

  const maxBodyChars =
    typeof overrides.maxBodyChars === 'number' && Number.isFinite(overrides.maxBodyChars) && overrides.maxBodyChars > 0
      ? Math.floor(overrides.maxBodyChars)
      : DEFAULT_INTELLIGENCE_CONFIG.maxBodyChars;

  const skipOnSuspiciousInjection =
    typeof overrides.skipOnSuspiciousInjection === 'boolean'
      ? overrides.skipOnSuspiciousInjection
      : DEFAULT_INTELLIGENCE_CONFIG.skipOnSuspiciousInjection;

  return {
    timeoutMs,
    highConfidenceThreshold,
    reviewConfidenceThreshold,
    maxBodyChars,
    skipOnSuspiciousInjection,
  };
}

export class EmailIntelligenceService {
  readonly provider: EmailIntelligenceProvider;
  readonly config: EmailIntelligenceConfig;

  constructor(provider: EmailIntelligenceProvider, config: Partial<EmailIntelligenceConfig> = {}) {
    this.provider = provider;
    this.config = resolveIntelligenceConfig(config);
  }

  async analyze(email: Email, requestId: string): Promise<EmailIntelligenceOutcome> {
    // 1. Pre-AI prompt-injection defense: never send obviously adversarial emails to an LLM if configured to skip.
    if (this.config.skipOnSuspiciousInjection) {
      const scan = scanForInjection(email.subject, email.body, email.from);
      if (scan.suspicious) {
        return {
          status: 'rejected_security',
          matches: scan.matches,
          reviewRequired: true,
          reviewReasons: [
            `Pre-AI prompt-injection check flagged untrusted instructions (${scan.matches.join(', ')}); skipped AI call and routed to human review.`,
          ],
        };
      }
    }

    // 2. Build bounded request with explicit separation of system instructions and untrusted email content.
    const request = buildIntelligenceRequest(email, requestId, this.config.maxBodyChars);
    const controller = new AbortController();
    const start = Date.now();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    let rawResponse: unknown;
    try {
      rawResponse = await Promise.race([
        this.provider.analyzeEmail(request, { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error(`AI provider timed out after ${this.config.timeoutMs}ms`));
          }, this.config.timeoutMs);
          timer.unref();
        }),
      ]);
    } catch (e) {
      const elapsed = Math.max(0, Date.now() - start);
      const rawMsg = e instanceof Error ? e.message : String(e);
      const safeMsg = redactSensitiveText(rawMsg, 220);
      return {
        status: 'failed',
        error: safeMsg,
        timedOut,
        providerName: this.provider.name,
        processingTimeMs: elapsed,
        reviewRequired: true,
        reviewReasons: [
          timedOut
            ? `AI provider timed out (${this.config.timeoutMs}ms); failing safe to human review.`
            : `AI provider failed (${safeMsg}); failing safe to human review.`,
        ],
      };
    } finally {
      if (timer) clearTimeout(timer);
    }

    const elapsed = Math.max(0, Date.now() - start);

    // 3. Strictly validate untrusted provider output before trusting any field.
    const validation = validateIntelligenceOutput(rawResponse);
    if (!validation.ok) {
      return {
        status: 'rejected_invalid',
        error: redactSensitiveText(validation.error, 240),
        providerName: this.provider.name,
        processingTimeMs: elapsed,
        reviewRequired: true,
        reviewReasons: [
          `AI response failed strict schema validation (${redactSensitiveText(validation.error, 180)}); failing safe to human review.`,
        ],
      };
    }

    const result = validation.data;
    const reviewReasons: string[] = [];

    if (result.confidence < this.config.reviewConfidenceThreshold) {
      reviewReasons.push(
        `AI confidence ${result.confidence.toFixed(2)} is below review threshold ${this.config.reviewConfidenceThreshold.toFixed(2)}.`,
      );
    }
    if (result.uncertainty.isUncertain) {
      reviewReasons.push(
        result.uncertainty.reasons.length > 0
          ? `AI flagged uncertainty: ${result.uncertainty.reasons.join('; ')}`
          : 'AI flagged result as uncertain.',
      );
    }
    if (result.suggestedNextAction === 'review_required' || result.suggestedNextAction === 'escalate_human') {
      reviewReasons.push(`AI recommended "${result.suggestedNextAction}".`);
    }

    if (result.confidence < this.config.reviewConfidenceThreshold || result.uncertainty.isUncertain) {
      return {
        status: 'needs_review',
        result,
        confidenceTier: result.uncertainty.isUncertain ? 'uncertain' : 'low',
        reviewRequired: true,
        reviewReasons,
      };
    }

    const confidenceTier = result.confidence >= this.config.highConfidenceThreshold ? 'high' : 'medium';
    return {
      status: 'ok',
      result,
      confidenceTier,
      reviewRequired: reviewReasons.length > 0,
      reviewReasons,
    };
  }
}

function mapAiToPipelineCategory(category: AiEmailCategory, intent: AiIntent, email: Email): Category {
  if (intent === 'complaint') return 'complaint';
  if (intent === 'meeting_request') return 'meeting_request';
  if (intent === 'sales_inquiry' || intent === 'information_request') return 'customer_inquiry';
  if (category === 'marketing') {
    // Distinguish scam/spam indicators vs general marketing; never mislabel as customer inquiry.
    const combined = `${email.subject}\n${email.body}`;
    if (/\b(you won|lottery|prize|free gift|wire transfer|crypto wallet|bank password)\b/i.test(combined)) {
      return 'spam';
    }
    return 'unknown';
  }
  if (category === 'work' && /\b(job|position|role|recruiter|hiring)\b/i.test(`${email.subject}\n${email.body}`)) {
    return 'job_opportunity';
  }
  if (category === 'customer_support') return 'complaint';
  if (category === 'sales') return 'customer_inquiry';
  if (category === 'other') return 'unknown';
  return 'customer_inquiry';
}

function mapAiToPipelineUrgency(priority: AiPriority): Urgency {
  if (priority === 'critical' || priority === 'high') return 'high';
  if (priority === 'normal') return 'medium';
  return 'low';
}

function mapAiToPipelineAction(result: EmailIntelligenceOutput, reviewRequired: boolean): ActionType {
  if (reviewRequired || result.suggestedNextAction === 'review_required' || result.suggestedNextAction === 'escalate_human') {
    return 'flag_for_review';
  }
  if (result.suggestedNextAction === 'reply_needed' && result.suggestedResponse) {
    return 'draft_reply';
  }
  if (result.suggestedNextAction === 'follow_up_later') {
    return 'categorize';
  }
  if (result.suggestedNextAction === 'no_response_required') {
    return result.category === 'marketing' ? 'flag_for_review' : 'no_action';
  }
  return 'flag_for_review';
}

/**
 * Converts a validated `EmailIntelligenceOutcome` into a non-authoritative
 * `TriageResult` recommendation for the deterministic policy gate.
 *
 * Returns `null` on rejected or failed AI outcomes so the policy gate fails safe
 * to `block` + `flag_for_review`.
 */
export function mapIntelligenceToTriageRecommendation(
  email: Email,
  outcome: EmailIntelligenceOutcome,
): TriageResult | null {
  if (outcome.status === 'rejected_invalid' || outcome.status === 'rejected_security' || outcome.status === 'failed') {
    return null;
  }

  const { result } = outcome;
  const category = outcome.status === 'needs_review' ? 'unknown' : mapAiToPipelineCategory(result.category, result.intent, email);
  const urgency = mapAiToPipelineUrgency(result.priority);
  const suggestedAction: ActionType =
    outcome.status === 'needs_review'
      ? 'flag_for_review'
      : mapAiToPipelineAction(result, outcome.reviewRequired);

  const requiredResponse =
    suggestedAction === 'draft_reply'
      ? 'Human approval required before any reply'
      : suggestedAction === 'flag_for_review'
        ? 'Human review required'
        : suggestedAction === 'categorize'
          ? 'File under category for later follow-up'
          : 'No response needed';

  return {
    category,
    confidence: Number(result.confidence.toFixed(2)),
    intent: {
      summary: result.summary,
      request: email.subject || '(no subject)',
      requiredResponse,
    },
    keyDetails: [
      ...extractKeyDetails(email),
      `AI category: ${result.category}`,
      `AI priority: ${result.priority}`,
      `AI intent: ${result.intent}`,
    ],
    urgency,
    suggestedAction,
    ...(suggestedAction === 'draft_reply' && result.suggestedResponse
      ? { draftResponse: result.suggestedResponse.body }
      : {}),
    reasoning:
      `AI [${result.metadata.providerName}/${result.metadata.mode}] ` +
      `category=${result.category}, priority=${result.priority} (${result.priorityReason}), ` +
      `intent=${result.intent}, confidence=${result.confidence.toFixed(2)}.`,
  };
}
