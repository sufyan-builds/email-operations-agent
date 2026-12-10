/** Human-readable rendering of a PipelineReport, durable history, audit events, and local drafts. */
import type {
  DraftBundle,
  DraftDecisionRecord,
  DraftRecord,
  DraftVersionRecord,
} from '../drafts/types';
import type { AuditEvent, ProcessingRecord } from '../persistence/types';
import { PipelineReport } from '../pipeline/pipeline';
import type { Email } from '../types';

/**
 * Strips ANSI 7-bit ESC sequences (CSI, OSC, and 2-byte Fe/Fp/Fs) and 8-bit C1 CSI sequences.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)?|[@-Z\\-_])|\u009B[0-?]*[ -/]*[@-~]/g;

/**
 * Strips Unicode bidirectional control and override characters that could reorder terminal text.
 */
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Replaces line/paragraph breaks and tabs with a single space so untrusted fields cannot forge new terminal lines.
 */
const LINE_BREAK_OR_TAB_RE = /\r\n|[\r\n\t\u0085\u2028\u2029]/g;

/**
 * Strips remaining ASCII C0 control characters, DEL, and Unicode C1 control characters.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F\u0080-\u009F]/g;

/**
 * Sanitizes an untrusted string for single-line terminal display.
 * Handles CR/LF, ASCII control characters, ANSI escape sequences, Unicode C1 controls,
 * Unicode line/paragraph separators, and bidirectional control characters.
 */
export function sanitizeTerminalText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(BIDI_CONTROL_RE, '')
    .replace(LINE_BREAK_OR_TAB_RE, ' ')
    .replace(CONTROL_CHAR_RE, '');
}

/**
 * Sanitizes a multi-line preview string into safe individual terminal lines.
 * Preserves intentional line breaks (`\n` / `\r\n`) while neutralizing bare `\r`,
 * Unicode line/paragraph separators, ANSI escapes, C0/C1 controls, and bidi controls inside each line.
 */
export function sanitizeTerminalMultiline(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((lineText) => sanitizeTerminalText(lineText));
}

const line = (label: string, value: string) => `  ${label.padEnd(16)} ${value}`;

export function formatReport(r: PipelineReport): string {
  const out: string[] = [];
  out.push('='.repeat(72));
  out.push(`EMAIL   ${sanitizeTerminalText(r.email.id)}  |  From: ${sanitizeTerminalText(r.email.from)}`);
  out.push(`SUBJECT ${sanitizeTerminalText(r.email.subject)}`);
  out.push('-'.repeat(72));

  if (r.duplicate?.skipped) {
    out.push('IDEMPOTENCY  (DUPLICATE SKIPPED - no action re-executed)');
    out.push(line('Key:', sanitizeTerminalText(r.idempotencyKey)));
    out.push(line('Existing run:', sanitizeTerminalText(r.duplicate.existingRunId)));
    out.push(line('Status:', `[${r.duplicate.existingStatus.toUpperCase()}]`));
    out.push(line('Retryable:', r.duplicate.retryable ? 'YES (use explicit retry)' : 'NO'));
    out.push(line('Reason:', sanitizeTerminalText(r.duplicate.reason)));
    return out.join('\n');
  }

  if (r.intelligence) {
    const intel = r.intelligence;
    out.push('0. AI INTELLIGENCE  (recommendations only; policy gate remains authoritative)');
    if (intel.status === 'ok' || intel.status === 'needs_review') {
      const { result } = intel;
      out.push(
        line(
          'Provider:',
          `${sanitizeTerminalText(result.metadata.providerName)} [${result.metadata.mode.toUpperCase()}] (${sanitizeTerminalText(result.metadata.model)})`,
        ),
      );
      out.push(line('AI Category:', `${result.category}  |  Intent: ${result.intent}`));
      out.push(line('AI Priority:', `${result.priority.toUpperCase()} — ${sanitizeTerminalText(result.priorityReason)}`));
      out.push(line('AI Summary:', sanitizeTerminalText(result.summary)));
      out.push(line('Next action:', `${result.suggestedNextAction}  (confidence ${result.confidence.toFixed(2)}, tier: ${intel.confidenceTier})`));
      if (intel.reviewRequired) {
        out.push(line('Human review:', `REQUIRED — ${sanitizeTerminalText(intel.reviewReasons.join(' | '))}`));
      }
      if (result.uncertainty.missingContext.length > 0) {
        out.push(line('Missing info:', result.uncertainty.missingContext.map(sanitizeTerminalText).join(' | ')));
      }
      if (result.suggestedResponse) {
        out.push(line('Draft hint:', `Generated (requiresHumanReview=${result.suggestedResponse.requiresHumanReview})`));
      }
    } else if (intel.status === 'rejected_security') {
      out.push(line('Status:', `[REJECTED_SECURITY]  matches=${sanitizeTerminalText(intel.matches.join(', '))}`));
    } else if (intel.status === 'rejected_invalid') {
      out.push(line('Status:', `[REJECTED_INVALID]  ${sanitizeTerminalText(intel.error)}`));
    } else {
      out.push(line('Status:', `[FAILED${intel.timedOut ? '_TIMEOUT' : ''}]  ${sanitizeTerminalText(intel.error)}`));
    }
  }

  out.push('1. CLASSIFICATION');
  if (r.triage) {
    out.push(line('Category:', `${r.triage.category}  (confidence ${r.triage.confidence})`));
    out.push(line('Urgency:', r.triage.urgency.toUpperCase()));
    out.push('2. EXTRACTED INTENT');
    out.push(line('Summary:', sanitizeTerminalText(r.triage.intent.summary)));
    out.push(line('Needs:', sanitizeTerminalText(r.triage.intent.requiredResponse)));
    out.push(line('Key details:', r.triage.keyDetails.map(sanitizeTerminalText).join(' | ')));
    out.push(line('Reasoning:', sanitizeTerminalText(r.triage.reasoning)));
  } else {
    out.push(line('Result:', `INVALID TRIAGE OUTPUT - ${sanitizeTerminalText(r.validationError ?? '')}`));
  }

  out.push('3. PROPOSED ACTION');
  out.push(line('Suggested:', r.proposedAction ?? '(none)'));

  out.push('4. POLICY DECISION');
  out.push(line('Verdict:', `[${r.policy.verdict.toUpperCase()}]`));
  for (const reason of r.policy.reasons) out.push(line('', `- ${sanitizeTerminalText(reason)}`));
  if (r.fallbackPolicy) {
    out.push(line('Fallback:', `${r.fallbackPolicy.action} -> [${r.fallbackPolicy.verdict.toUpperCase()}]`));
  }

  out.push('5. APPROVAL');
  out.push(line('Status:', `[${r.approval.toUpperCase()}]  ${sanitizeTerminalText(r.approvalNote)}`));

  out.push('6. EXECUTION  (SIMULATED - nothing real is sent or modified)');
  out.push(line('Action:', r.finalAction ?? '(none)'));
  out.push(line('Status:', `[${r.execution.status.toUpperCase()}]`));
  out.push(line('Detail:', sanitizeTerminalText(r.execution.detail)));
  return out.join('\n');
}

export function formatProcessingHistory(records: ProcessingRecord[]): string {
  if (records.length === 0) return 'No durable processing records stored yet.';
  const out: string[] = [
    '='.repeat(72),
    `DURABLE PROCESSING HISTORY (${records.length} record${records.length === 1 ? '' : 's'})`,
    '-'.repeat(72),
  ];
  for (const rec of records) {
    out.push(
      `  [${rec.status.toUpperCase().padEnd(11)}] key=${sanitizeTerminalText(rec.idempotencyKey)} | ` +
        `run=${sanitizeTerminalText(rec.currentRunId)} | attempts=${rec.attemptCount} | ` +
        `action=${rec.finalAction ?? '(none)'} | sender=${sanitizeTerminalText(rec.senderRedacted)}`,
    );
    if (rec.errorMessage) {
      out.push(`               error=${sanitizeTerminalText(rec.errorMessage)}`);
    }
  }
  return out.join('\n');
}

export function formatAuditEvents(events: AuditEvent[]): string {
  if (events.length === 0) return 'No audit events recorded yet.';
  const out: string[] = [
    '='.repeat(72),
    `AUDIT TRAIL (${events.length} event${events.length === 1 ? '' : 's'})`,
    '-'.repeat(72),
  ];
  for (const ev of events) {
    const outcome = ev.outcome ? ` (${sanitizeTerminalText(ev.outcome)})` : '';
    out.push(
      `  #${String(ev.id).padEnd(4)} ${ev.timestamp} | ${ev.eventType}${outcome} | ` +
        `key=${sanitizeTerminalText(ev.idempotencyKey ?? '(mailbox)')} | run=${sanitizeTerminalText(ev.runId)}`,
    );
  }
  return out.join('\n');
}

export function formatDraftSummaryList(drafts: DraftRecord[]): string {
  if (drafts.length === 0) return 'No locally persisted drafts found.';
  const out: string[] = [
    '='.repeat(72),
    `LOCAL DRAFTS (${drafts.length} draft${drafts.length === 1 ? '' : 's'} — locally persisted ONLY, never sent)`,
    '-'.repeat(72),
  ];
  for (const d of drafts) {
    const approvedTag = d.approvedVersion ? ` | approved=v${d.approvedVersion}` : '';
    out.push(
      `  [${d.status.toUpperCase().padEnd(18)}] ${sanitizeTerminalText(d.draftId)} | ` +
        `email=${sanitizeTerminalText(d.sourceEmailId)} | v${d.currentVersion}${approvedTag} | ` +
        `from=${sanitizeTerminalText(d.sourceSenderRedacted)}`,
    );
    out.push(`                       subject=${sanitizeTerminalText(d.sourceSubjectRedacted)}`);
  }
  return out.join('\n');
}

export function formatDraftForReview(bundle: DraftBundle, sourceEmail?: Email): string {
  const { draft, currentVersion: v } = bundle;
  const out: string[] = [];
  out.push('='.repeat(72));
  out.push(
    `DRAFT REVIEW  ${sanitizeTerminalText(draft.draftId)}  |  v${v.versionNumber}  |  [${draft.status.toUpperCase()}]`,
  );
  out.push('NOTE: Locally persisted draft ONLY — approving never sends an email.');
  out.push('-'.repeat(72));
  out.push('SOURCE EMAIL');
  out.push(line('Email ID:', sanitizeTerminalText(draft.sourceEmailId)));
  if (draft.sourceThreadId) out.push(line('Thread ID:', sanitizeTerminalText(draft.sourceThreadId)));
  out.push(
    line(
      'From:',
      sanitizeTerminalText(sourceEmail ? sourceEmail.from : draft.sourceSenderRedacted),
    ),
  );
  out.push(
    line(
      'Subject:',
      sanitizeTerminalText(sourceEmail ? sourceEmail.subject : draft.sourceSubjectRedacted),
    ),
  );
  if (sourceEmail) {
    out.push(line('Source preview:', sanitizeTerminalText(sourceEmail.body.slice(0, 180))));
  }
  out.push('-'.repeat(72));
  out.push(`PROPOSED RESPONSE (v${v.versionNumber} | provider=${sanitizeTerminalText(v.providerName)} [${v.providerMode.toUpperCase()}])`);
  out.push(line('To:', sanitizeTerminalText(v.recipient)));
  out.push(line('Subject:', sanitizeTerminalText(v.subject)));
  out.push(line('Confidence:', `${v.confidence.toFixed(2)}  |  Validation: ${v.validationPassed ? 'PASSED' : 'FAILED'}`));
  out.push(line('Content hash:', v.contentHash));
  out.push(line('Lock version:', String(draft.lockVersion)));
  out.push(line('Explanation:', sanitizeTerminalText(v.explanation)));
  if (v.revisionInstruction) {
    out.push(line('Revision note:', sanitizeTerminalText(v.revisionInstruction)));
  }
  if (v.missingInformation.length > 0) {
    out.push(line('Missing info:', v.missingInformation.map(sanitizeTerminalText).join(' | ')));
  }
  if (v.securityWarnings.length > 0) {
    out.push(line('Warnings:', v.securityWarnings.map(sanitizeTerminalText).join(' | ')));
  }
  out.push('  Body:');
  for (const bodyLine of sanitizeTerminalMultiline(v.body)) {
    out.push(`    ${bodyLine}`);
  }
  return out.join('\n');
}

export function formatDraftVersionHistory(versions: DraftVersionRecord[]): string {
  if (versions.length === 0) return 'No draft versions found.';
  const out: string[] = [
    '='.repeat(72),
    `DRAFT VERSION HISTORY (${versions.length} version${versions.length === 1 ? '' : 's'})`,
    '-'.repeat(72),
  ];
  for (const v of versions) {
    const rev = v.revisionInstruction ? ` | revision="${sanitizeTerminalText(v.revisionInstruction)}"` : '';
    out.push(
      `  v${v.versionNumber} [${v.status.toUpperCase().padEnd(18)}] hash=${v.contentHash.slice(0, 12)}... | ` +
        `to=${sanitizeTerminalText(v.recipient)} | conf=${v.confidence.toFixed(2)}${rev}`,
    );
    out.push(`     explanation: ${sanitizeTerminalText(v.explanation)}`);
  }
  return out.join('\n');
}

export function formatDraftDecisionHistory(decisions: DraftDecisionRecord[]): string {
  if (decisions.length === 0) return 'No human review decisions recorded yet.';
  const out: string[] = [
    '='.repeat(72),
    `DRAFT APPROVAL / DECISION HISTORY (${decisions.length} decision${decisions.length === 1 ? '' : 's'})`,
    '-'.repeat(72),
  ];
  for (const d of decisions) {
    const reason = d.reason ? ` | note="${sanitizeTerminalText(d.reason)}"` : '';
    out.push(
      `  #${String(d.id).padEnd(3)} ${d.decidedAt} | [${d.decision.toUpperCase().padEnd(18)}] v${d.versionNumber} ` +
        `by=${sanitizeTerminalText(d.actor)} | hash=${d.versionContentHash.slice(0, 12)}...${reason}`,
    );
  }
  return out.join('\n');
}
