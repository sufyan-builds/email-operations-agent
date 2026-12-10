/**
 * Human-friendly product language dictionary for Hazel.
 *
 * Translates internal backend enums, policy verdicts, and audit event types into
 * clear, calm copy for ordinary users while retaining exact technical keys inside
 * expandable Technical Details and Security & Audit drawers.
 */

export const VIEW_META = {
  'my-day': {
    title: 'My Day',
    subtitle: 'Understand what needs your attention and keep important conversations moving.',
  },
  inbox: {
    title: 'Inbox',
    subtitle: 'Read conversations, thread history, and Hazel’s recommendations in one place.',
  },
  drafts: {
    title: 'Drafts & Approvals',
    subtitle: 'Review, refine, and explicitly approve every reply locally before anything is sent.',
  },
  intelligence: {
    title: 'Intelligence',
    subtitle: 'How Hazel categorized your inbox, why it flagged items, and what context is missing.',
  },
  activity: {
    title: 'Activity',
    subtitle: 'Read-only history of your approvals, rejections, and draft revisions.',
  },
  security: {
    title: 'Security & Audit',
    subtitle: 'Transparent safety checks, prompt-injection blocks, and sanitized local audit records.',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Appearance, reviewer identity, and truthful local provider connection status.',
  },
};

const CATEGORY_LABELS = {
  work: 'Work',
  personal: 'Personal',
  finance: 'Finance & Billing',
  sales: 'Sales',
  customer_support: 'Customer Support',
  marketing: 'Marketing',
  notifications: 'Notification',
  other: 'General',
};

const PRIORITY_INFO = {
  critical: { label: 'Urgent', tone: 'danger' },
  high: { label: 'High priority', tone: 'attention' },
  normal: { label: 'Normal', tone: 'neutral' },
  low: { label: 'Low priority', tone: 'neutral' },
};

const INTENT_LABELS = {
  information_request: 'Question / Request',
  meeting_request: 'Scheduling Request',
  complaint: 'Customer Complaint',
  follow_up: 'Follow-up',
  sales_inquiry: 'Sales Inquiry',
  payment_invoice: 'Billing & Invoice',
  general_update: 'General Update',
  other: 'Unclear / General',
};

const ACTION_INFO = {
  reply_needed: { label: 'Reply suggested', tone: 'brand' },
  review_required: { label: 'Needs your review', tone: 'attention' },
  follow_up_later: { label: 'Follow up later', tone: 'info' },
  no_response_required: { label: 'No action needed', tone: 'neutral' },
  escalate_human: { label: 'Requires your attention', tone: 'danger' },
};

const DRAFT_STATUS_INFO = {
  generated: { label: 'Preparing draft', tone: 'neutral' },
  pending_review: { label: 'Awaiting your approval', tone: 'attention' },
  approved: { label: 'Approved locally (not sent)', tone: 'positive' },
  rejected: { label: 'Rejected', tone: 'danger' },
  revision_requested: { label: 'Revision requested', tone: 'info' },
  superseded: { label: 'Replaced by newer version', tone: 'neutral' },
  expired: { label: 'Expired', tone: 'neutral' },
};

const DECISION_INFO = {
  approved: { label: 'Approved locally', verb: 'approved', tone: 'positive' },
  rejected: { label: 'Rejected', verb: 'rejected', tone: 'danger' },
  revision_requested: { label: 'Revision requested', verb: 'requested a revision on', tone: 'info' },
};

const POLICY_VERDICT_INFO = {
  allow: { label: 'Safe to proceed', tone: 'positive' },
  require_approval: { label: 'Your approval required', tone: 'attention' },
  block: { label: 'Blocked for safety', tone: 'danger' },
};

const AUDIT_EVENT_LABELS = {
  processing_started: { title: 'Started checking email', tone: 'neutral' },
  retry_started: { title: 'Retried previous check', tone: 'info' },
  duplicate_detected: { title: 'Skipped duplicate email', tone: 'neutral' },
  gmail_sync_started: { title: 'Started mailbox sync', tone: 'neutral' },
  gmail_page_fetched: { title: 'Loaded inbox page', tone: 'neutral' },
  gmail_message_normalized: { title: 'Normalized inbox message', tone: 'neutral' },
  gmail_message_skipped: { title: 'Skipped duplicate message in sync', tone: 'neutral' },
  gmail_provider_retry: { title: 'Retried temporary mailbox error', tone: 'attention' },
  gmail_provider_error: { title: 'Mailbox provider error', tone: 'danger' },
  gmail_sync_completed: { title: 'Completed mailbox sync', tone: 'positive' },
  ai_analysis_started: { title: 'Started AI analysis', tone: 'neutral' },
  ai_analysis_completed: { title: 'Completed AI analysis', tone: 'positive' },
  ai_analysis_failed: { title: 'AI analysis failed safely', tone: 'danger' },
  ai_analysis_rejected: { title: 'Blocked unsafe or invalid AI output', tone: 'danger' },
  ai_review_required: { title: 'Flagged for human review', tone: 'attention' },
  ai_suggestion_generated: { title: 'Generated reply suggestion', tone: 'brand' },
  draft_generation_started: { title: 'Started drafting reply', tone: 'neutral' },
  draft_generated: { title: 'Created local draft', tone: 'brand' },
  draft_validation_failed: { title: 'Held draft back after safety check', tone: 'attention' },
  draft_generation_failed: { title: 'Draft generation failed safely', tone: 'danger' },
  draft_duplicate_skipped: { title: 'Skipped duplicate draft', tone: 'neutral' },
  draft_pending_review: { title: 'Draft queued for your approval', tone: 'attention' },
  draft_approved: { title: 'Draft approved locally (not sent)', tone: 'positive' },
  draft_rejected: { title: 'Draft rejected by reviewer', tone: 'danger' },
  draft_revision_requested: { title: 'Revision requested by reviewer', tone: 'info' },
  draft_version_created: { title: 'Created revised draft version', tone: 'info' },
  draft_approval_blocked: { title: 'Blocked unsafe draft or approval attempt', tone: 'danger' },
  draft_recovered: { title: 'Recovered incomplete draft on startup', tone: 'attention' },
  draft_external_claim_started: { title: 'Reserved approved draft for sync', tone: 'info' },
  draft_external_claim_blocked: { title: 'Blocked unauthorized external draft sync', tone: 'danger' },
  draft_external_sync_succeeded: { title: 'Created Gmail draft (not sent)', tone: 'positive' },
  draft_external_sync_failed: { title: 'Gmail draft sync failed safely', tone: 'danger' },
  draft_external_sync_uncertain: { title: 'Gmail draft sync status unconfirmed', tone: 'attention' },
  draft_external_claim_recovered: { title: 'Recovered interrupted external draft claim', tone: 'attention' },
  policy_decision_produced: { title: 'Safety policy evaluated', tone: 'neutral' },
  processing_blocked: { title: 'Blocked automated action for safety', tone: 'danger' },
  approval_required: { title: 'Paused for human approval', tone: 'attention' },
  approval_approved: { title: 'Action approved', tone: 'positive' },
  approval_rejected: { title: 'Deferred — no automatic action taken', tone: 'neutral' },
  approval_failed: { title: 'Approval aborted safely', tone: 'danger' },
  execution_attempted: { title: 'Checked simulated execution', tone: 'neutral' },
  execution_completed: { title: 'Recorded simulated outcome', tone: 'positive' },
  execution_failed: { title: 'Execution failed safely', tone: 'danger' },
  recovery_performed: { title: 'Recovered interrupted session', tone: 'attention' },
};

const RESERVED_ACTORS_RE = /^(ai|llm|model|assistant|bot|agent|system|email|auto|automatic|mock|unknown)$/i;

export function formatCategory(cat) {
  return CATEGORY_LABELS[cat] || 'General';
}

export function formatPriority(priority) {
  return PRIORITY_INFO[priority] || { label: 'Normal', tone: 'neutral' };
}

export function formatIntent(intent) {
  return INTENT_LABELS[intent] || 'General';
}

export function formatRecommendedAction(action) {
  return ACTION_INFO[action] || { label: 'Needs your review', tone: 'attention' };
}

const EXTERNAL_SYNC_INFO = {
  local_only: { label: 'Local draft only (not in Gmail)', tone: 'neutral' },
  claiming: { label: 'Syncing draft to Gmail…', tone: 'info' },
  gmail_draft_created: { label: 'Gmail draft created (not sent)', tone: 'positive' },
  sync_failed: { label: 'Gmail draft sync failed', tone: 'danger' },
  sync_uncertain: { label: 'Gmail draft status unconfirmed', tone: 'attention' },
};

export function formatExternalSyncStatus(status) {
  return EXTERNAL_SYNC_INFO[status] || EXTERNAL_SYNC_INFO.local_only;
}

export function formatDraftStatus(status) {
  return DRAFT_STATUS_INFO[status] || { label: String(status || 'Unknown'), tone: 'neutral' };
}

export function formatDecision(decision) {
  return DECISION_INFO[decision] || { label: String(decision || 'Recorded'), verb: 'reviewed', tone: 'neutral' };
}

export function formatPolicyVerdict(verdict) {
  return POLICY_VERDICT_INFO[verdict] || { label: 'Checked by safety policy', tone: 'neutral' };
}

export function formatConfidenceBand(confidence, reviewRequired = false) {
  if (typeof confidence !== 'number' || Number.isNaN(confidence)) {
    return { label: 'Needs review', tone: 'attention', pct: 0 };
  }
  const pct = Math.round(confidence * 100);
  if (reviewRequired || confidence < 0.6) {
    return { label: 'Needs human review', tone: 'attention', pct };
  }
  if (confidence >= 0.8) {
    return { label: 'High confidence', tone: 'positive', pct };
  }
  return { label: 'Moderate confidence', tone: 'info', pct };
}

export function formatAuditEvent(eventType) {
  return AUDIT_EVENT_LABELS[eventType] || { title: String(eventType || 'System event').replace(/_/g, ' '), tone: 'neutral' };
}

export function validateReviewerNameClient(raw) {
  const clean = String(raw || '').trim();
  if (clean.length < 2) {
    return { ok: false, error: 'Enter your name (at least 2 characters) to record your decision.' };
  }
  if (clean.length > 80) {
    return { ok: false, error: 'Reviewer name must be 80 characters or fewer.' };
  }
  if (RESERVED_ACTORS_RE.test(clean)) {
    return { ok: false, error: 'Please use a human reviewer name — automated or system labels are not permitted.' };
  }
  return { ok: true, value: clean };
}
