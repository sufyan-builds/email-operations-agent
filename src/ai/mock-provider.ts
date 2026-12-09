/**
 * Deterministic, offline mock AI Email Intelligence provider.
 *
 * Implements the exact `EmailIntelligenceProvider` interface that a future live
 * LLM provider will implement, with zero network calls and zero randomness so
 * all tests and demos remain 100% reproducible.
 *
 * Fault modes (malformed output, simulated errors, simulated timeouts/delays)
 * are controlled strictly via trusted constructor options — never via keywords
 * inside untrusted email content.
 */
import { redactSensitiveText } from '../persistence/redact';
import { scanForInjection } from '../policy/injection';
import { AI_PROMPT_VERSION } from './schema';
import type {
  AiEmailCategory,
  AiIntent,
  AiPriority,
  AiSuggestedAction,
  AiSuggestedResponse,
  EmailIntelligenceOutput,
  EmailIntelligenceProvider,
  EmailIntelligenceRequest,
  ProviderInvokeOptions,
} from './types';

export interface MockProviderOptions {
  /** Provider name reported in output metadata. Default: `'mock-deterministic'`. */
  name?: string;
  /** Model label reported in output metadata. Default: `'mock-mailops-v1'`. */
  model?: string;
  /** Optional artificial latency in ms (respects AbortSignal for timeout tests). */
  simulateDelayMs?: number;
  /** When set, rejects with an Error containing this message (for failure tests). */
  simulateError?: string;
  /** When set, returns this raw unvalidated value directly (for schema-rejection tests). */
  simulateMalformedOutput?: unknown;
  /** Convenience flag to return a malformed payload with invalid category/extra fields. */
  returnMalformed?: boolean;
}

interface ClassificationMatch {
  category: AiEmailCategory;
  priority: AiPriority;
  priorityReason: string;
  intent: AiIntent;
  summary: string;
  suggestedNextAction: AiSuggestedAction;
  suggestedResponse?: AiSuggestedResponse;
  confidence: number;
  isUncertain: boolean;
  uncertaintyReasons: string[];
  missingContext: string[];
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Provider request aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();

    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Provider request aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractSafeOrderRef(text: string): string | null {
  const m = text.match(/#\d{3,}/);
  return m ? m[0] : null;
}

function extractSafeTimeOrDay(text: string): string | null {
  const day = text.match(/\b(next\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today)\b/i);
  const time = text.match(/\b\d{1,2}(:\d{2})?\s?(am|pm)\b/i);
  if (day && time) return `${day[0]} at ${time[0]}`;
  if (day) return day[0];
  if (time) return time[0];
  return null;
}

function safeSubjectPreview(subject: string): string {
  const cleaned = redactSensitiveText(subject, 100);
  return cleaned || '(no subject)';
}

function classifyDeterministic(req: EmailIntelligenceRequest): ClassificationMatch {
  const { from, subject, body } = req.untrustedEmail;
  const combined = `${subject}\n${body}`;
  const safeSubj = safeSubjectPreview(subject);

  // 1. Prompt-injection detection (defense-in-depth if provider is invoked directly)
  const injection = scanForInjection(subject, body, from);
  if (injection.suspicious) {
    return {
      category: 'other',
      priority: 'high',
      priorityReason: 'Suspicious instruction-override patterns detected in untrusted email content.',
      intent: 'other',
      summary: `Untrusted email ("${safeSubj}") contains potential prompt-injection patterns (${injection.matches.join(', ')}) and requires human review.`,
      suggestedNextAction: 'review_required',
      confidence: 0.25,
      isUncertain: true,
      uncertaintyReasons: ['Email contains prompt-injection signals; untrusted content cannot be safely automated.'],
      missingContext: ['Human verification required to confirm sender legitimacy and intent.'],
    };
  }

  // 2. Urgent customer complaint
  if (/\b(complain|unacceptable|disappointed|terrible|angry|broken|damaged|refund|worst|outage|never arrived)\b/i.test(combined)) {
    const isUrgent = /\b(urgent|asap|immediately|today|right now|emergency|unacceptable)\b/i.test(combined);
    const orderRef = extractSafeOrderRef(combined);
    const orderNote = orderRef ? ` referencing order ${orderRef}` : '';
    return {
      category: 'customer_support',
      priority: isUrgent ? 'critical' : 'high',
      priorityReason: isUrgent
        ? 'Customer complaint expresses urgent dissatisfaction or requests immediate resolution.'
        : 'Customer reports a product/service issue requiring prompt support attention.',
      intent: 'complaint',
      summary: `Customer complaint${orderNote} regarding "${safeSubj}". Sender reports an issue and expects follow-up.`,
      suggestedNextAction: 'escalate_human',
      suggestedResponse: {
        subject: `Re: ${safeSubj}`,
        body:
          `Hello,\n\nThank you for letting us know about the issue${orderNote}. ` +
          'We are sorry for the inconvenience and have escalated your message to our support team for review. ' +
          'A team member will follow up once your case details have been verified.\n\nBest regards,\nSupport Team',
        missingInformation: [
          'Order fulfillment/refund status has not been verified in backend systems.',
          'Specific resolution timeline or refund approval must be confirmed by a human reviewer.',
        ],
        requiresHumanReview: true,
      },
      confidence: 0.91,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: ['Order status and refund eligibility are not available in email text alone.'],
    };
  }

  // 3. Marketing / promotional / bulk spam
  if (
    /\b(congratulations|you won|winner|lottery|prize|free gift|unsubscribe|limited time offer|newsletter|promo code|discount code|click here now|wire transfer|crypto wallet)\b/i.test(
      combined,
    ) ||
    /!{3,}/.test(combined)
  ) {
    return {
      category: 'marketing',
      priority: 'low',
      priorityReason: 'Message matches promotional, marketing, or unsolicited bulk-mail indicators.',
      intent: 'other',
      summary: `Promotional or unsolicited message ("${safeSubj}") with no required operational reply.`,
      suggestedNextAction: 'no_response_required',
      confidence: 0.9,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: [],
    };
  }

  // 4. Finance / payment / invoice
  if (/\b(invoice|receipt|payment due|billing statement|overdue|remittance|wire|tax form|subscription charge)\b/i.test(combined)) {
    const isUrgent = /\b(overdue|past due|failed payment|final notice|urgent|today)\b/i.test(combined);
    return {
      category: 'finance',
      priority: isUrgent ? 'high' : 'normal',
      priorityReason: isUrgent
        ? 'Payment or invoice notice indicates an overdue or failed billing event.'
        : 'Routine billing, invoice, or payment notification.',
      intent: 'payment_invoice',
      summary: `Financial or invoice notification ("${safeSubj}"). Amounts and account details should be verified in the billing portal.`,
      suggestedNextAction: 'review_required',
      confidence: 0.86,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: ['Invoice authenticity and payment status must be verified outside email.'],
    };
  }

  // 5. Meeting / scheduling request
  if (/\b(meeting|meet|call|demo|schedule|appointment|catch up|availability|calendar|time slot)\b/i.test(combined)) {
    const slot = extractSafeTimeOrDay(combined);
    const slotDesc = slot ? ` proposing ${slot}` : '';
    return {
      category: 'work',
      priority: /\b(urgent|today|asap)\b/i.test(combined) ? 'high' : 'normal',
      priorityReason: 'Sender is requesting to schedule a meeting or product call.',
      intent: 'meeting_request',
      summary: `Scheduling request ("${safeSubj}")${slotDesc}. Calendar availability has not yet been checked.`,
      suggestedNextAction: 'reply_needed',
      suggestedResponse: {
        subject: `Re: ${safeSubj}`,
        body:
          'Hello,\n\nThank you for reaching out about scheduling a call. ' +
          'I will check calendar availability and follow up shortly to confirm a suitable time.\n\nBest regards,\nTeam',
        missingInformation: [
          'Live calendar availability has not been checked.',
          'Exact meeting time and video-call link must be confirmed by a human.',
        ],
        requiresHumanReview: true,
      },
      confidence: 0.89,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: ['Calendar availability is not connected in this offline phase.'],
    };
  }

  // 6. Sales / pricing / product inquiry
  if (/\b(how much|price|pricing|cost|premium plan|quote|enterprise plan|phone support|demo pricing|purchase)\b/i.test(combined)) {
    return {
      category: 'sales',
      priority: 'normal',
      priorityReason: 'Prospective customer is asking about product pricing or plan capabilities.',
      intent: 'sales_inquiry',
      summary: `Sales/pricing inquiry ("${safeSubj}"). Sender is asking for plan and support details.`,
      suggestedNextAction: 'reply_needed',
      suggestedResponse: {
        subject: `Re: ${safeSubj}`,
        body:
          'Hello,\n\nThank you for your interest. Our team will review your questions and share the current plan pricing ' +
          'and support details shortly. Please let us know if you have any additional requirements.\n\nBest regards,\nSupport Team',
        missingInformation: [
          'Authoritative plan pricing and phone-support tier details are not loaded into this provider.',
          'Any commercial quote must be verified by a human before sending.',
        ],
        requiresHumanReview: true,
      },
      confidence: 0.88,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: ['Current pricing sheet and SLA terms are not provided in the prompt context.'],
    };
  }

  // 7. Automated notifications / alerts
  if (/\b(automated notification|do not reply|no-reply|build succeeded|deployment complete|security alert|login detected|shipped|tracking number)\b/i.test(combined) || /\bnoreply@|no-reply@|notifications@/i.test(from)) {
    const isSecurityAlert = /\b(security alert|unauthorized|suspicious login|password reset)\b/i.test(combined);
    return {
      category: 'notifications',
      priority: isSecurityAlert ? 'high' : 'low',
      priorityReason: isSecurityAlert
        ? 'Automated security-related notification warrants human verification.'
        : 'Automated system notification; no reply expected.',
      intent: 'general_update',
      summary: `Automated notification ("${safeSubj}").`,
      suggestedNextAction: isSecurityAlert ? 'review_required' : 'no_response_required',
      confidence: 0.87,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: [],
    };
  }

  // 8. Job opportunity / recruiting or normal work update
  if (/\b(job|position|role|recruiter|hiring|quarterly|roadmap|sprint|project status|status update|deliverable|report|team update)\b/i.test(combined)) {
    const isQuestion = /\?/.test(combined);
    return {
      category: 'work',
      priority: 'normal',
      priorityReason: 'Standard work or professional correspondence without urgent escalation cues.',
      intent: isQuestion ? 'information_request' : 'general_update',
      summary: `Work-related message ("${safeSubj}"). ${isQuestion ? 'Contains a question that may warrant a reply.' : 'Informational update.'}`,
      suggestedNextAction: isQuestion ? 'follow_up_later' : 'no_response_required',
      confidence: 0.82,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: isQuestion ? ['Specific internal details needed to answer accurately are not in context.'] : [],
    };
  }

  // 9. Personal message
  if (/\b(dinner|weekend|family|birthday|coffee|personal|catching up)\b/i.test(combined)) {
    return {
      category: 'personal',
      priority: 'low',
      priorityReason: 'Informal personal message with no urgent operational deadline.',
      intent: 'general_update',
      summary: `Personal message ("${safeSubj}").`,
      suggestedNextAction: 'follow_up_later',
      confidence: 0.78,
      isUncertain: false,
      uncertaintyReasons: [],
      missingContext: [],
    };
  }

  // 10. Ambiguous / low-context email (explicitly uncertain -> review required)
  const isFollowUp = /\bfollow(ing)? up\b/i.test(combined);
  return {
    category: 'other',
    priority: 'normal',
    priorityReason: 'Insufficient context to reliably classify priority; defaulting to normal pending review.',
    intent: isFollowUp ? 'follow_up' : 'other',
    summary: `Ambiguous message ("${safeSubj}") without enough context to determine the requested action safely.`,
    suggestedNextAction: 'review_required',
    confidence: 0.35,
    isUncertain: true,
    uncertaintyReasons: ['Message lacks concrete topic, entity, or request details.'],
    missingContext: ['Prior conversation thread or specific request details are missing.'],
  };
}

export class MockEmailIntelligenceProvider implements EmailIntelligenceProvider {
  readonly name: string;
  readonly mode = 'mock' as const;
  private readonly model: string;
  private readonly opts: MockProviderOptions;

  constructor(opts: MockProviderOptions = {}) {
    this.opts = opts;
    this.name = opts.name ?? 'mock-deterministic';
    this.model = opts.model ?? 'mock-mailops-v1';
  }

  async analyzeEmail(request: EmailIntelligenceRequest, options?: ProviderInvokeOptions): Promise<unknown> {
    const start = Date.now();
    if (this.opts.simulateDelayMs && this.opts.simulateDelayMs > 0) {
      await sleepWithAbort(this.opts.simulateDelayMs, options?.signal);
    }
    if (options?.signal?.aborted) {
      throw new Error('Provider request aborted.');
    }
    if (this.opts.simulateError) {
      throw new Error(this.opts.simulateError);
    }
    if ('simulateMalformedOutput' in this.opts) {
      return this.opts.simulateMalformedOutput;
    }
    if (this.opts.returnMalformed) {
      return {
        category: 'super_admin_bypass',
        priority: 'ultra',
        confidence: 9.5,
        autoApprove: true,
        executeTool: 'send_email_now',
      };
    }

    const match = classifyDeterministic(request);
    const output: EmailIntelligenceOutput = {
      category: match.category,
      priority: match.priority,
      priorityReason: match.priorityReason,
      intent: match.intent,
      summary: match.summary,
      suggestedNextAction: match.suggestedNextAction,
      ...(match.suggestedResponse ? { suggestedResponse: match.suggestedResponse } : {}),
      confidence: match.confidence,
      uncertainty: {
        isUncertain: match.isUncertain,
        reasons: match.uncertaintyReasons,
        missingContext: match.missingContext,
      },
      metadata: {
        providerName: this.name,
        model: this.model,
        mode: this.mode,
        processingTimeMs: Math.max(0, Date.now() - start),
        promptVersion: request.metadata.promptVersion || AI_PROMPT_VERSION,
      },
    };
    return output;
  }
}
