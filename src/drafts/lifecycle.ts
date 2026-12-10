/**
 * Explicit Draft Lifecycle State Machine.
 *
 * Enforces every permitted transition and rejects invalid/unauthorized transitions
 * deterministically. Approved drafts are immutable; revising after approval always
 * creates a brand-new version requiring fresh explicit approval.
 */
import { DraftWorkflowError, type DraftStatus } from './types';

export const ALLOWED_DRAFT_TRANSITIONS: Readonly<Record<DraftStatus, readonly DraftStatus[]>> = {
  generated: ['pending_review', 'rejected', 'expired'],
  pending_review: ['approved', 'rejected', 'revision_requested', 'expired'],
  revision_requested: ['pending_review', 'rejected', 'expired'],
  approved: ['revision_requested', 'superseded'],
  rejected: [],
  superseded: [],
  expired: [],
};

export function canTransitionDraftStatus(from: DraftStatus, to: DraftStatus): boolean {
  return ALLOWED_DRAFT_TRANSITIONS[from].includes(to);
}

export function assertValidDraftTransition(from: DraftStatus, to: DraftStatus, context = ''): void {
  if (!canTransitionDraftStatus(from, to)) {
    const suffix = context ? ` (${context})` : '';
    throw new DraftWorkflowError(
      'INVALID_TRANSITION',
      `Invalid draft lifecycle transition from "${from}" to "${to}"${suffix}.`,
    );
  }
}
