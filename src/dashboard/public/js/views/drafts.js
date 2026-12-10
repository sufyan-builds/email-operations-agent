/**
 * Drafts & Approvals view — Centerpiece editorial review workspace.
 *
 * Preserves every Phase 5 & Phase 6 safety invariant:
 *  - Explicit human reviewer name validation (client + authoritative server check)
 *  - Mandatory Approval Confirmation Modal binding exact versionNumber + SHA-256 contentHash + lockVersion
 *  - Immutable approved versions (revisions always create a new unapproved version)
 *  - Local-only drafting (never sends emails or modifies Gmail)
 */
import { apiGet, apiPost } from '../api.js';
import {
  avatar,
  badge,
  closeApprovalModal,
  disclosure,
  emptyState,
  openApprovalModal,
  showFeedback,
  skeletonPane,
} from '../components.js';
import {
  formatConfidenceBand,
  formatDecision,
  formatDraftStatus,
  formatExternalSyncStatus,
  validateReviewerNameClient,
} from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, parseSender } from '../dom.js';
import { buildHash, navigateTo, saveReviewerName, state } from '../state.js';

const QUICK_REFINEMENTS = [
  'Make it shorter and more direct.',
  'Use a more formal and polished tone.',
  'Ask for two preferred meeting times.',
  'Make the tone warmer and more empathetic.',
];

let draftsCtx = null;
let draftsSplitEl = null;
let draftsQueueEl = null;
let draftsDetailEl = null;
let draftDetailSeq = 0;

function updateSelectedDraftHighlight(draftId) {
  if (!draftsQueueEl) return;
  for (const btn of draftsQueueEl.querySelectorAll('.queue-item')) {
    const isSel = btn.dataset.draftId === draftId;
    btn.classList.toggle('selected', isSel);
    if (isSel) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  }
}

export function isDraftsMounted() {
  return Boolean(draftsSplitEl && draftsDetailEl && document.body.contains(draftsSplitEl));
}

export async function selectDraftInPlace(draftId) {
  if (!isDraftsMounted()) return false;
  state.selectedDraftId = draftId;
  updateSelectedDraftHighlight(draftId);

  if (draftId) {
    draftsSplitEl.classList.toggle('mobile-detail-open', state.mobileDetailOpen);
    await loadDraftReviewStudio(draftId, draftsDetailEl);
  } else {
    draftsSplitEl.classList.remove('mobile-detail-open');
    clearNode(draftsDetailEl);
    draftsDetailEl.appendChild(
      emptyState({
        title: 'Select a draft to review',
        description: 'Open any draft from the queue to inspect the original email, proposed reply, and approval controls.',
      }),
    );
  }
  return true;
}

async function loadDraftReviewStudio(draftId, detailPane) {
  const reqId = ++draftDetailSeq;
  clearNode(detailPane);
  detailPane.appendChild(skeletonPane());

  let data;
  try {
    data = await apiGet(`/api/drafts/${encodeURIComponent(draftId)}`);
  } catch (err) {
    if (reqId !== draftDetailSeq) return;
    clearNode(detailPane);
    detailPane.appendChild(
      emptyState({
        title: 'Draft could not be loaded',
        description: err.message,
      }),
    );
    return;
  }

  if (reqId !== draftDetailSeq) return;
  clearNode(detailPane);

  const bundle = data.bundle;
  const draft = bundle.draft;
  const ver = bundle.currentVersion;
  const statusInfo = formatDraftStatus(draft.status);
  const extSync = data.externalSync || { status: 'local_only' };
  const extSyncInfo = formatExternalSyncStatus(extSync.status);
  const confBand = formatConfidenceBand(ver.confidence, false);
  const sourceSender = parseSender(data.sourceEmail?.from || draft.sourceSenderRedacted);

  const studio = el('article', { className: 'card stack' });

  // Mobile Back button
  studio.appendChild(
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs mobile-back-btn',
      text: '← Back to Draft Queue',
      on: {
        click: () => {
          state.mobileDetailOpen = false;
          if (draftsSplitEl) draftsSplitEl.classList.remove('mobile-detail-open');
        },
      },
    }),
  );

  // Studio Header
  studio.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        { className: 'stack-sm' },
        el('h3', { className: 'card-title', text: ver.subject }),
        el(
          'div',
          { className: 'row-wrap' },
          badge(statusInfo.label, statusInfo.tone),
          badge(`Version ${ver.versionNumber} of ${bundle.versions.length}`, 'neutral'),
          badge(extSyncInfo.label, extSyncInfo.tone),
          badge('Never Sent Automatically', 'info'),
          ver.validationPassed
            ? badge('Safety checks passed', 'positive', 'check')
            : badge('Validation warnings', 'danger', 'alert'),
          badge(confBand.label, confBand.tone),
        ),
      ),
      data.sourceEmail
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'View in Inbox →',
            on: { click: () => navigateTo('inbox', { messageId: data.sourceEmail.id }) },
          })
        : null,
    ),
  );

  // Side-by-side comparison: Original Email vs Proposed Reply
  const originalPanel = el('section', { className: 'card card-compact stack-sm' });
  originalPanel.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      avatar(sourceSender.name),
      el(
        'div',
        {},
        el('div', { className: 'priority-row-title', text: 'Original email' }),
        el('div', {
          className: 'priority-row-meta',
          text: `${sourceSender.name}${sourceSender.email && sourceSender.email !== sourceSender.name ? ` <${sourceSender.email}>` : ''}`,
        }),
      ),
    ),
  );

  if (data.sourceEmail) {
    originalPanel.appendChild(
      el('div', {
        className: 'priority-row-meta',
        text: `Subject: ${data.sourceEmail.subject} • ${formatDateTime(data.sourceEmail.receivedAt)}`,
      }),
    );
    originalPanel.appendChild(el('div', { className: 'prose-box', text: data.sourceEmail.body }));
  } else {
    originalPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-warning' },
        el('div', {
          className: 'alert-content',
          text:
            data.sourceEmailWarning ||
            `Source email "${draft.sourceSubjectRedacted}" was not found in the local mailbox snapshot.`,
        }),
      ),
    );
  }

  if (data.threadContextWarning) {
    originalPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-warning' },
        el('div', { className: 'alert-content', text: data.threadContextWarning }),
      ),
    );
  }

  if ((data.threadContext || []).length > 0) {
    const priorNodes = data.threadContext.map((tm) => {
      const tmSender = parseSender(tm.from);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el('strong', { text: tmSender.name }),
          el('span', { className: 'priority-row-meta', text: formatDateTime(tm.receivedAt) }),
        ),
        el('div', { className: 'prose-box', text: tm.body }),
      );
    });
    originalPanel.appendChild(
      disclosure(`Prior messages in thread (${data.threadContext.length})`, priorNodes, false),
    );
  }

  const replyPanel = el('section', { className: 'card card-compact stack-sm' });
  replyPanel.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el('strong', { text: `Proposed reply (Version ${ver.versionNumber})` }),
      el('span', { className: 'priority-row-meta', text: formatDateTime(ver.createdAt) }),
    ),
  );
  replyPanel.appendChild(
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'To' }),
      el('dd', { text: ver.recipient }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: ver.subject }),
    ),
  );
  replyPanel.appendChild(el('div', { className: 'prose-box-reply', text: ver.body }));

  if (ver.explanation) {
    replyPanel.appendChild(
      el('div', { className: 'priority-row-meta', text: `Why Hazel suggested this: ${ver.explanation}` }),
    );
  }

  if (ver.revisionInstruction) {
    replyPanel.appendChild(
      el('div', {
        className: 'alert alert-info',
        text: `Revised per your instruction: “${ver.revisionInstruction}”`,
      }),
    );
  }

  if ((ver.missingInformation || []).length > 0) {
    const ul = el('ul', {});
    for (const item of ver.missingInformation) ul.appendChild(el('li', { text: item }));
    replyPanel.appendChild(
      el('div', { className: 'checklist-callout' }, el('strong', { text: 'Check before approving' }), ul),
    );
  }

  if ((ver.securityWarnings || []).length > 0 || (ver.validationErrors || []).length > 0) {
    const issues = [...(ver.securityWarnings || []), ...(ver.validationErrors || [])];
    const ul = el('ul', {});
    for (const issue of issues) ul.appendChild(el('li', { text: issue }));
    replyPanel.appendChild(
      el(
        'div',
        { className: 'alert alert-error', attrs: { role: 'alert' } },
        el('div', { className: 'alert-content' }, el('strong', { text: 'Safety or validation issue' }), ul),
      ),
    );
  }

  studio.appendChild(el('div', { className: 'review-compare' }, originalPanel, replyPanel));

  // Decision Bar (Reviewer Identity + Explicit Actions + Inline Drawers)
  const decisionBar = el('section', { className: 'decision-bar', attrs: { 'aria-label': 'Human review actions' } });

  const inlineErr = el('div', { className: 'alert alert-error hidden', attrs: { role: 'alert' } });
  const setInlineError = (msg) => {
    if (!msg) {
      inlineErr.classList.add('hidden');
      inlineErr.textContent = '';
    } else {
      inlineErr.classList.remove('hidden');
      inlineErr.textContent = msg;
    }
  };

  // Reviewer identity widget
  const reviewerStrip = el('div', { className: 'reviewer-strip' });
  let editingReviewer = !state.reviewerName;
  let reviewerInputEl = null;

  const renderReviewerStrip = () => {
    clearNode(reviewerStrip);
    if (!editingReviewer && state.reviewerName) {
      reviewerInputEl = null;
      reviewerStrip.appendChild(
        el(
          'div',
          { className: 'row-wrap' },
          el('span', { className: 'priority-row-meta', text: 'Reviewing as' }),
          el('strong', { text: state.reviewerName }),
        ),
      );
      reviewerStrip.appendChild(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-xs',
          text: 'Change name',
          on: {
            click: () => {
              editingReviewer = true;
              renderReviewerStrip();
              reviewerInputEl?.focus();
            },
          },
        }),
      );
    } else {
      reviewerInputEl = el('input', {
        id: 'draft-reviewer-input',
        type: 'text',
        className: 'input',
        placeholder: 'Your name (e.g. Sufyan)',
        value: state.reviewerName,
        attrs: { 'aria-label': 'Human reviewer name' },
      });
      const saveBtn = el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: 'Save',
        on: {
          click: () => {
            const v = validateReviewerNameClient(reviewerInputEl.value);
            if (!v.ok) {
              setInlineError(v.error);
              return;
            }
            setInlineError('');
            saveReviewerName(v.value);
            editingReviewer = false;
            renderReviewerStrip();
          },
        },
      });
      reviewerStrip.appendChild(
        el(
          'div',
          { className: 'row-wrap' },
          el('label', { attrs: { for: 'draft-reviewer-input' }, text: 'Reviewing as:' }),
          reviewerInputEl,
          saveBtn,
        ),
      );
      reviewerStrip.appendChild(
        el('span', { className: 'priority-row-meta', text: 'Human name required for audit trail' }),
      );
    }
  };

  const resolveValidatedActor = () => {
    const raw = reviewerInputEl ? reviewerInputEl.value : state.reviewerName;
    const v = validateReviewerNameClient(raw);
    if (!v.ok) {
      setInlineError(v.error);
      if (!reviewerInputEl) {
        editingReviewer = true;
        renderReviewerStrip();
      }
      reviewerInputEl?.focus();
      return null;
    }
    setInlineError('');
    if (v.value !== state.reviewerName) {
      saveReviewerName(v.value);
      editingReviewer = false;
      renderReviewerStrip();
    }
    return v.value;
  };

  const canAct =
    draft.status === 'pending_review' ||
    draft.status === 'approved' ||
    draft.status === 'revision_requested';

  if (canAct) {
    renderReviewerStrip();
    decisionBar.appendChild(reviewerStrip);
  }
  decisionBar.appendChild(inlineErr);

  // Revision inline drawer (shared by pending_review and approved-revise)
  const revisionDrawer = el('div', { className: 'inline-drawer hidden' });
  const revTextarea = el('textarea', {
    id: 'revision-instructions-input',
    className: 'textarea',
    placeholder: 'Tell Hazel how to adjust this reply (e.g. shorter, warmer, ask for two preferred times)…',
    attrs: { 'aria-label': 'Revision instructions' },
  });

  const chipsRow = el(
    'div',
    { className: 'row-wrap' },
    ...QUICK_REFINEMENTS.map((promptText) =>
      el('button', {
        type: 'button',
        className: 'chip',
        text: promptText,
        on: {
          click: () => {
            revTextarea.value = revTextarea.value.trim()
              ? `${revTextarea.value.trim()} ${promptText}`
              : promptText;
            revTextarea.focus();
          },
        },
      }),
    ),
  );

  revisionDrawer.appendChild(el('strong', { text: 'Request a revised version' }));
  revisionDrawer.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Previous versions are preserved intact. The revised draft returns to pending review and still requires explicit approval.',
    }),
  );
  revisionDrawer.appendChild(chipsRow);
  revisionDrawer.appendChild(revTextarea);
  revisionDrawer.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: `Generate Revised Version (v${draft.currentVersion + 1})`,
        on: {
          click: async (e) => {
            const actor = resolveValidatedActor();
            if (!actor) return;
            const instructions = revTextarea.value.trim();
            if (instructions.length < 3) {
              setInlineError('Please enter brief revision instructions (at least 3 characters).');
              revTextarea.focus();
              return;
            }
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Generating revision…';
            try {
              const res = await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/revise`, {
                versionNumber: ver.versionNumber,
                expectedLockVersion: draft.lockVersion,
                actor,
                instructions,
                generateNow: true,
              });
              const nextVer = res.generated?.bundle?.draft?.currentVersion;
              showFeedback(
                'success',
                nextVer
                  ? `Created Version ${nextVer} based on your instructions. Version ${ver.versionNumber} remains preserved in history.`
                  : 'Revision request recorded.',
              );
              state.draftStatusFilter = 'pending_review';
              state.selectedDraftId = draft.draftId;
              window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
              if (draftsCtx) await draftsCtx.refreshCurrentView();
            } catch (err) {
              setInlineError(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = `Generate Revised Version (v${draft.currentVersion + 1})`;
            }
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Cancel',
        on: { click: () => revisionDrawer.classList.add('hidden') },
      }),
    ),
  );

  // Reject inline drawer
  const rejectDrawer = el('div', { className: 'inline-drawer hidden' });
  const rejectTextarea = el('textarea', {
    id: 'reject-reason-input',
    className: 'textarea',
    placeholder: 'Optional reason for rejecting this draft (recorded in local Activity history)…',
    attrs: { 'aria-label': 'Rejection reason (optional)' },
  });
  rejectDrawer.appendChild(el('strong', { text: 'Reject this draft' }));
  rejectDrawer.appendChild(rejectTextarea);
  rejectDrawer.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-danger-outline btn-sm',
        text: 'Confirm Rejection',
        on: {
          click: async (e) => {
            const actor = resolveValidatedActor();
            if (!actor) return;
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Rejecting…';
            try {
              const reason = rejectTextarea.value.trim();
              await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/reject`, {
                versionNumber: ver.versionNumber,
                expectedLockVersion: draft.lockVersion,
                actor,
                ...(reason ? { reason } : {}),
              });
              showFeedback('warning', `Rejected Version ${ver.versionNumber}. Recorded permanently in Activity.`);
              state.draftStatusFilter = 'rejected';
              state.selectedDraftId = draft.draftId;
              window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
              if (draftsCtx) await draftsCtx.refreshCurrentView();
            } catch (err) {
              setInlineError(err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Confirm Rejection';
            }
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Cancel',
        on: { click: () => rejectDrawer.classList.add('hidden') },
      }),
    ),
  );

  // Status-specific decision controls
  if (draft.status === 'pending_review') {
    const blocked = draft.hasBlockingWarning || !ver.validationPassed;
    const approveBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      disabled: blocked,
      text: `Approve Reply (v${ver.versionNumber})`,
      on: {
        click: () => {
          const actor = resolveValidatedActor();
          if (!actor) return;
          openApprovalModal({
            draft,
            version: ver,
            actor,
            onConfirm: async () => {
              try {
                await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/approve`, {
                  versionNumber: ver.versionNumber,
                  expectedContentHash: ver.contentHash,
                  expectedLockVersion: draft.lockVersion,
                  actor,
                  confirmedExactVersion: true,
                });
                closeApprovalModal();
                showFeedback(
                  'success',
                  `Approved Version ${ver.versionNumber} locally as ${actor}. Saved to local history — no email was sent.`,
                );
                state.draftStatusFilter = 'approved';
                state.selectedDraftId = draft.draftId;
                window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
                if (draftsCtx) await draftsCtx.refreshCurrentView();
              } catch (err) {
                closeApprovalModal();
                if (err.status === 409) {
                  const reloadBtn = el('button', {
                    type: 'button',
                    className: 'btn btn-secondary btn-xs',
                    text: 'Reload Latest Version',
                    on: { click: () => loadDraftReviewStudio(draft.draftId, detailPane) },
                  });
                  showFeedback(
                    'warning',
                    'This draft changed before your approval was saved. Reload and review the latest version before approving.',
                    reloadBtn,
                  );
                } else {
                  setInlineError(err.message);
                }
              }
            },
          });
        },
      },
    });

    const reviseToggle = el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      text: 'Request Revision',
      on: {
        click: () => {
          rejectDrawer.classList.add('hidden');
          revisionDrawer.classList.toggle('hidden');
          if (!revisionDrawer.classList.contains('hidden')) revTextarea.focus();
        },
      },
    });

    const rejectToggle = el('button', {
      type: 'button',
      className: 'btn btn-danger-outline',
      text: 'Reject',
      on: {
        click: () => {
          revisionDrawer.classList.add('hidden');
          rejectDrawer.classList.toggle('hidden');
          if (!rejectDrawer.classList.contains('hidden')) rejectTextarea.focus();
        },
      },
    });

    decisionBar.appendChild(el('div', { className: 'row-wrap' }, approveBtn, reviseToggle, rejectToggle));
    decisionBar.appendChild(revisionDrawer);
    decisionBar.appendChild(rejectDrawer);
  } else if (draft.status === 'approved') {
    const syncAlertClass =
      extSync.status === 'sync_failed'
        ? 'alert alert-error'
        : extSync.status === 'sync_uncertain'
          ? 'alert alert-warning'
          : 'alert alert-success';
    const syncHeading =
      extSync.status === 'gmail_draft_created'
        ? `Version ${draft.approvedVersion} approved — Gmail draft created (not sent)`
        : extSync.status === 'sync_failed'
          ? `Version ${draft.approvedVersion} approved locally — Gmail draft sync failed`
          : extSync.status === 'sync_uncertain'
            ? `Version ${draft.approvedVersion} approved locally — Gmail draft sync unconfirmed`
            : `Version ${draft.approvedVersion} approved locally (not in Gmail, not sent)`;
    const syncDetail =
      extSync.status === 'gmail_draft_created'
        ? `External Gmail draft ID: ${extSync.externalDraftId}. Emails are never sent automatically.`
        : extSync.status === 'sync_failed' || extSync.status === 'sync_uncertain'
          ? extSync.lastErrorMessage || 'Reconcile or retry synchronization when a live Gmail connection is active.'
          : 'Approved locally in SQLite only — this is NOT a Gmail draft yet and will never be sent automatically. Creating a revision produces a new unapproved version.';
    decisionBar.appendChild(
      el(
        'div',
        { className: syncAlertClass },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: syncHeading }),
          el('span', { text: syncDetail }),
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: `Create Revised Version (v${draft.currentVersion + 1})`,
          on: {
            click: () => {
              revisionDrawer.classList.toggle('hidden');
              if (!revisionDrawer.classList.contains('hidden')) revTextarea.focus();
            },
          },
        }),
      ),
    );
    decisionBar.appendChild(revisionDrawer);
  } else if (draft.status === 'revision_requested') {
    decisionBar.appendChild(
      el(
        'div',
        { className: 'alert alert-info' },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', { text: 'Revision requested — ready to generate next version' }),
          el('span', { text: 'Generate the next draft version using your recorded revision instructions.' }),
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          text: `Generate Version ${draft.currentVersion + 1}`,
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Generating…';
              try {
                await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/generate-revision`, {});
                showFeedback('success', `Generated Version ${draft.currentVersion + 1} for your review.`);
                state.draftStatusFilter = 'pending_review';
                state.selectedDraftId = draft.draftId;
                window.history.replaceState(null, '', buildHash('drafts', draft.draftId));
                if (draftsCtx) await draftsCtx.refreshCurrentView();
              } catch (err) {
                setInlineError(err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = `Generate Version ${draft.currentVersion + 1}`;
              }
            },
          },
        }),
      ),
    );
  } else {
    decisionBar.appendChild(
      el(
        'div',
        { className: 'alert alert-info' },
        el('div', {
          className: 'alert-content',
          text: `This draft is ${statusInfo.label.toLowerCase()} and preserved in read-only local history.`,
        }),
      ),
    );
  }

  studio.appendChild(decisionBar);

  // Version history disclosure
  const versionCards = [...bundle.versions]
    .sort((a, b) => b.versionNumber - a.versionNumber)
    .map((v) => {
      const vs = formatDraftStatus(v.status);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el(
            'div',
            { className: 'row-wrap' },
            el('strong', { text: `Version ${v.versionNumber}` }),
            badge(vs.label, vs.tone),
            v.versionNumber === draft.approvedVersion ? badge('Immutable approved snapshot', 'positive') : null,
          ),
          el('span', { className: 'priority-row-meta', text: formatDateTime(v.createdAt) }),
        ),
        v.revisionInstruction
          ? el('div', { className: 'priority-row-meta', text: `Instruction: “${v.revisionInstruction}”` })
          : null,
        el('div', { className: 'prose-box', text: v.body }),
      );
    });
  studio.appendChild(
    disclosure(
      `Version history (${bundle.versions.length} ${bundle.versions.length === 1 ? 'version' : 'versions'} preserved)`,
      versionCards,
    ),
  );

  // Decision history disclosure
  if ((bundle.decisions || []).length > 0) {
    const decisionRows = bundle.decisions.map((dec) => {
      const di = formatDecision(dec.decision);
      return el(
        'div',
        { className: 'thread-card' },
        el(
          'div',
          { className: 'row-between' },
          el('div', { className: 'row-wrap' }, badge(di.label, di.tone), el('strong', { text: dec.actor }), el('span', { className: 'priority-row-meta', text: `Version ${dec.versionNumber}` })),
          el('span', { className: 'priority-row-meta', text: formatDateTime(dec.decidedAt) }),
        ),
        dec.reason ? el('div', { className: 'priority-row-meta', text: `Note: ${dec.reason}` }) : null,
      );
    });
    studio.appendChild(disclosure(`Decision history (${bundle.decisions.length})`, decisionRows));
  }

  // Collapsed Technical & Verification Details
  studio.appendChild(
    disclosure('Technical & verification details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Draft ID' }),
        el('dd', { className: 'mono', text: draft.draftId }),
        el('dt', { text: 'Source email ID' }),
        el('dd', { className: 'mono', text: draft.sourceEmailId }),
        el('dt', { text: 'Optimistic lock version' }),
        el('dd', { className: 'mono', text: String(draft.lockVersion) }),
        el('dt', { text: 'Exact SHA-256 hash' }),
        el('dd', { className: 'mono', text: ver.contentHash }),
        el('dt', { text: 'Draft provider' }),
        el('dd', { text: `${ver.providerName} (${ver.providerMode} mode)` }),
        el('dt', { text: 'Local boundary' }),
        el('dd', { text: data.localOnlyNotice }),
      ),
    ]),
  );

  detailPane.appendChild(studio);
}

export async function renderDrafts(container, ctx, targetDraftId = null) {
  draftsCtx = ctx;
  if (targetDraftId) {
    state.selectedDraftId = targetDraftId;
  }

  const query =
    state.draftStatusFilter && state.draftStatusFilter !== 'all'
      ? `?status=${encodeURIComponent(state.draftStatusFilter)}`
      : '';
  let data = await apiGet(`/api/drafts${query}`);
  let items = data.items || [];

  // If a specific draftId was requested via deep link or hash, make sure we find it even if in another status tab
  if (targetDraftId && !items.some((d) => d.draftId === targetDraftId) && state.draftStatusFilter !== 'all') {
    const allData = await apiGet('/api/drafts');
    const match = (allData.items || []).find((d) => d.draftId === targetDraftId);
    if (match) {
      state.draftStatusFilter = match.status;
      data = await apiGet(`/api/drafts?status=${encodeURIComponent(match.status)}`);
      items = data.items || [];
    }
  }

  clearNode(container);
  const root = el('div', { className: 'stack' });

  const statusTabs = [
    { key: 'pending_review', label: 'Awaiting Approval' },
    { key: 'approved', label: 'Approved' },
    { key: 'revision_requested', label: 'Needs Revision' },
    { key: 'rejected', label: 'Rejected' },
    { key: 'all', label: 'All' },
  ];

  const segmented = el(
    'div',
    { className: 'segmented', attrs: { role: 'tablist', 'aria-label': 'Filter drafts by status' } },
    ...statusTabs.map((tab) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.draftStatusFilter === tab.key ? 'active' : ''}`,
        text: tab.label,
        attrs: {
          role: 'tab',
          'aria-selected': state.draftStatusFilter === tab.key ? 'true' : 'false',
        },
        on: {
          click: () => {
            state.draftStatusFilter = tab.key;
            state.selectedDraftId = null;
            state.mobileDetailOpen = false;
            window.history.replaceState(null, '', buildHash('drafts'));
            renderDrafts(container, ctx, null);
          },
        },
      }),
    ),
  );

  const toolbar = el(
    'div',
    { className: 'row-between' },
    segmented,
    el(
      'div',
      { className: 'row-wrap' },
      badge(`${items.length} ${items.length === 1 ? 'draft' : 'drafts'}`, 'neutral'),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: 'Generate Pending Drafts',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Generating…';
            try {
              const res = await apiPost('/api/drafts/generate-inbox', {});
              showFeedback(
                'success',
                `Draft queue updated: ${res.created} created, ${res.duplicates} already queued, ${res.reviewRequired} held back for safety.`,
              );
              state.draftStatusFilter = 'pending_review';
              await ctx.refreshCurrentView();
            } catch (err) {
              showFeedback('error', err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Generate Pending Drafts';
            }
          },
        },
      }),
    ),
  );
  root.appendChild(toolbar);

  if (items.length === 0) {
    draftsSplitEl = null;
    draftsQueueEl = null;
    draftsDetailEl = null;
    root.appendChild(
      emptyState({
        title:
          state.draftStatusFilter === 'pending_review'
            ? 'No drafts waiting for approval'
            : 'No drafts in this category',
        description:
          state.draftStatusFilter === 'pending_review'
            ? 'You are all caught up. Generate drafts from the sample inbox or pick a message in Inbox to create one.'
            : 'Switch tabs to view other draft states or generate pending drafts from the sample inbox.',
        actions: [
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Generate Sample Drafts',
            on: {
              click: async () => {
                try {
                  const res = await apiPost('/api/drafts/generate-inbox', {});
                  showFeedback(
                    'success',
                    `Created ${res.created} draft ${res.created === 1 ? 'reply' : 'replies'} for your review.`,
                  );
                  state.draftStatusFilter = 'pending_review';
                  await ctx.refreshCurrentView();
                } catch (err) {
                  showFeedback('error', err.message);
                }
              },
            },
          }),
          state.draftStatusFilter !== 'all'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Show all drafts',
                on: {
                  click: () => {
                    state.draftStatusFilter = 'all';
                    renderDrafts(container, ctx, null);
                  },
                },
              })
            : null,
        ].filter(Boolean),
      }),
    );
    container.appendChild(root);
    return;
  }

  if (!state.selectedDraftId || !items.some((d) => d.draftId === state.selectedDraftId)) {
    state.selectedDraftId = items[0].draftId;
  }

  const queuePanel = el('div', { className: 'queue-panel', attrs: { role: 'listbox', 'aria-label': 'Draft queue' } });
  const detailPane = el('div', { className: 'detail-pane' });
  const split = el(
    'div',
    { className: `split-workspace ${state.mobileDetailOpen ? 'mobile-detail-open' : ''}` },
    queuePanel,
    detailPane,
  );

  draftsSplitEl = split;
  draftsQueueEl = queuePanel;
  draftsDetailEl = detailPane;

  for (const d of items) {
    const sender = parseSender(d.sourceSenderRedacted);
    const st = formatDraftStatus(d.status);
    const isSel = d.draftId === state.selectedDraftId;

    queuePanel.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: `queue-item ${isSel ? 'selected' : ''}`,
          attrs: {
            'data-draft-id': d.draftId,
            'aria-current': isSel ? 'true' : null,
          },
          on: {
            click: () => {
              state.mobileDetailOpen = true;
              const targetHash = buildHash('drafts', d.draftId);
              if (window.location.hash !== targetHash) {
                window.location.hash = targetHash;
              } else {
                selectDraftInPlace(d.draftId);
              }
            },
          },
        },
        el(
          'div',
          { className: 'queue-item-top' },
          el('span', { className: 'queue-item-sender', text: sender.name }),
          el('span', { text: formatShortDate(d.updatedAt) }),
        ),
        el('div', { className: 'queue-item-subject', text: d.sourceSubjectRedacted }),
        el(
          'div',
          { className: 'row-wrap' },
          badge(st.label, st.tone),
          badge(`v${d.currentVersion}`, 'neutral'),
        ),
      ),
    );
  }

  root.appendChild(split);
  container.appendChild(root);

  await loadDraftReviewStudio(state.selectedDraftId, detailPane);
}

export function stepDraftSelection(delta) {
  if (!isDraftsMounted() || !draftsQueueEl) return false;
  const items = Array.from(draftsQueueEl.querySelectorAll('.queue-item'));
  if (items.length === 0) return false;
  const idx = items.findIndex((b) => b.dataset.draftId === state.selectedDraftId);
  const nextIdx = Math.min(Math.max((idx === -1 ? 0 : idx) + delta, 0), items.length - 1);
  const nextId = items[nextIdx]?.dataset.draftId;
  if (nextId && nextId !== state.selectedDraftId) {
    items[nextIdx].scrollIntoView({ block: 'nearest' });
    window.location.hash = buildHash('drafts', nextId);
    return true;
  }
  return false;
}
