/**
 * My Day view — Calm prioritized daily briefing derived strictly from local backend data.
 * Never fabricates commitments, deadlines, or live mailbox status.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, emptyState, showFeedback } from '../components.js';
import {
  formatAuditEvent,
  formatCategory,
  formatDecision,
  formatEmailSummaryForUser,
  formatPriority,
  formatRecommendedAction,
} from '../copy.js';
import { clearNode, el, formatDateTime, formatShortDate, getTimeGreeting, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

const REQUEST_INTENTS = new Set([
  'meeting_request',
  'sales_inquiry',
  'information_request',
  'payment_invoice',
  'follow_up',
]);

function needsAttention(item) {
  return (
    item.securityWarnings.length > 0 ||
    item.ai.priority === 'critical' ||
    item.ai.priority === 'high' ||
    item.ai.reviewRequired ||
    item.ai.suggestedNextAction === 'escalate_human'
  );
}

function attentionRank(item) {
  if (item.securityWarnings.length > 0) return 0;
  if (item.ai.priority === 'critical') return 1;
  if (item.ai.priority === 'high') return 2;
  if (item.ai.reviewRequired) return 3;
  if (item.ai.suggestedNextAction === 'reply_needed') return 4;
  return 5;
}

export async function renderMyDay(container, ctx) {
  const [ov, inboxData, pendingDraftsData, approvalsData] = await Promise.all([
    apiGet('/api/overview'),
    apiGet('/api/inbox'),
    apiGet('/api/drafts?status=pending_review'),
    apiGet('/api/approvals?limit=8'),
  ]);

  ctx.updateShellMeta(ov);

  const inboxItems = inboxData.items || [];
  const pendingDrafts = pendingDraftsData.items || [];
  const recentDecisions = approvalsData.items || [];

  const senderByMessageId = new Map();
  for (const item of inboxItems) {
    senderByMessageId.set(item.id, parseSender(item.from).name);
  }
  const resolveSenderName = (messageId, redactedFallback) =>
    senderByMessageId.get(messageId) || parseSender(redactedFallback).name;

  const attentionItems = inboxItems.filter(needsAttention).sort((a, b) => attentionRank(a) - attentionRank(b));
  const followUpItems = inboxItems.filter(
    (item) => item.securityWarnings.length === 0 && REQUEST_INTENTS.has(item.ai.intent),
  );
  const securityCount = inboxItems.filter((i) => i.securityWarnings.length > 0).length;

  clearNode(container);

  const root = el('div', { className: 'stack' });

  // Surface partial or failed mailbox snapshot sync errors honestly
  if (ov.snapshotStatus && (ov.snapshotStatus.state === 'partial_error' || ov.snapshotStatus.state === 'failed')) {
    root.appendChild(
      el(
        'div',
        { className: ov.snapshotStatus.state === 'failed' ? 'alert alert-error' : 'alert alert-warning', attrs: { role: 'alert' } },
        el(
          'div',
          { className: 'alert-content' },
          el('strong', {
            text:
              ov.snapshotStatus.state === 'failed'
                ? 'Could not load sample emails'
                : `Some sample emails had a problem loading (${ov.snapshotStatus.failedMessages} skipped)`,
          }),
          el('span', {
            text:
              ov.snapshotStatus.lastErrorMessage ||
              'Open Security to see what went wrong, or try refreshing the sample inbox.',
          }),
        ),
      ),
    );
  }

  // 1. Calm daily greeting hero with a single obvious primary next action
  const greetingText = state.reviewerName ? `${getTimeGreeting()}, ${state.reviewerName}` : getTimeGreeting();
  const focusSummary =
    pendingDrafts.length > 0
      ? `You have ${pendingDrafts.length} suggested ${pendingDrafts.length === 1 ? 'reply' : 'replies'} waiting for your review, plus ${attentionItems.length} ${attentionItems.length === 1 ? 'email' : 'emails'} needing attention.`
      : attentionItems.length > 0
        ? `${attentionItems.length} sample ${attentionItems.length === 1 ? 'email needs' : 'emails need'} your attention. Read them below or let Hazel prepare suggested replies.`
        : 'You are all caught up on your sample emails.';

  const heroPrimaryBtn =
    pendingDrafts.length > 0
      ? el('button', {
          className: 'btn btn-primary btn-sm',
          type: 'button',
          text: `Review Replies (${pendingDrafts.length}) →`,
          on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
        })
      : null;

  root.appendChild(
    el(
      'section',
      { className: 'briefing-hero' },
      el(
        'div',
        {},
        el('h2', { className: 'briefing-greeting', text: greetingText }),
        el('p', { className: 'briefing-sub', text: focusSummary }),
      ),
      heroPrimaryBtn ? el('div', { className: 'row-wrap' }, heroPrimaryBtn) : null,
    ),
  );

  // 2. Clickable attention summary strip (real local counts only)
  const summaryStrip = el(
    'section',
    { className: 'summary-strip', attrs: { 'aria-label': 'Today priorities summary' } },
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${ov.counts.pendingDraftReviews > 0 ? 'summary-tile-attention' : 'summary-tile-positive'}`,
        on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Replies to Review' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.pendingDraftReviews) }),
      el('span', {
        className: 'summary-tile-note',
        text: ov.counts.pendingDraftReviews > 0 ? 'Waiting for your approval' : 'None waiting right now',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${securityCount > 0 ? 'summary-tile-danger' : 'summary-tile-attention'}`,
        on: { click: () => navigateTo('inbox', { inboxQuick: 'attention' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Needs Attention' }),
      el('span', { className: 'summary-tile-value', text: String(attentionItems.length) }),
      el('span', {
        className: 'summary-tile-note',
        text: securityCount > 0 ? `${securityCount} blocked for safety` : 'Urgent or flagged emails',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'summary-tile summary-tile-brand',
        on: { click: () => navigateTo('inbox', { inboxQuick: 'reply' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Open Requests' }),
      el('span', { className: 'summary-tile-value', text: String(followUpItems.length) }),
      el('span', {
        className: 'summary-tile-note',
        text: `From ${ov.counts.totalMockEmails} sample emails`,
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'summary-tile summary-tile-positive',
        on: { click: () => navigateTo('drafts', { draftStatus: 'approved' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Approved & Saved' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.approvedDrafts) }),
      el('span', { className: 'summary-tile-note', text: 'Saved here — not sent' }),
    ),
  );
  root.appendChild(summaryStrip);

  // 3. Two-column briefing layout
  const leftCol = el('div', { className: 'stack' });
  const rightCol = el('div', { className: 'stack' });

  // 3a. Replies Waiting for Your Review
  const pendingCard = el('section', { className: 'card' });
  pendingCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Replies Waiting for Your Review' }),
        el('p', {
          className: 'card-sub',
          text: 'Hazel prepared these suggested replies. Read each one before approving — nothing is ever sent automatically.',
        }),
      ),
      pendingDrafts.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'See all replies →',
            on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
          })
        : null,
    ),
  );

  if (pendingDrafts.length === 0) {
    pendingCard.appendChild(
      emptyState({
        title: 'No replies waiting for your review',
        description:
          'Ask Hazel to prepare suggested replies from your sample inbox, or open any email in Inbox to draft one yourself.',
        actions: [
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Prepare Suggested Replies',
            on: {
              click: async (e) => {
                const btn = e.currentTarget;
                btn.disabled = true;
                btn.textContent = 'Preparing replies…';
                try {
                  const res = await apiPost('/api/drafts/generate-inbox', {});
                  const heldNote =
                    res.reviewRequired > 0 ? ` (${res.reviewRequired} held back for safety)` : '';
                  showFeedback(
                    'success',
                    `Prepared ${res.created} suggested ${res.created === 1 ? 'reply' : 'replies'} for your review${heldNote}. Nothing was sent.`,
                  );
                  await ctx.refreshCurrentView();
                } catch (err) {
                  showFeedback('error', err.message);
                } finally {
                  btn.disabled = false;
                  btn.textContent = 'Prepare Suggested Replies';
                }
              },
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Open Inbox',
            on: { click: () => navigateTo('inbox') },
          }),
        ],
      }),
    );
  } else {
    const list = el('div', { className: 'stack-sm' });
    for (const d of pendingDrafts.slice(0, 5)) {
      const senderName = resolveSenderName(d.sourceEmailId, d.sourceSenderRedacted);
      list.appendChild(
        el(
          'div',
          { className: 'priority-row priority-row-attention' },
          avatar(senderName),
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', { className: 'priority-row-title', text: d.sourceSubjectRedacted }),
              d.currentVersion > 1 ? badge(`Version ${d.currentVersion}`, 'neutral') : null,
              badge('Needs your review', 'attention'),
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `Reply to ${senderName} • Updated ${formatDateTime(d.updatedAt)}`,
            }),
          ),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Review Reply →',
            on: { click: () => navigateTo('drafts', { draftId: d.draftId, draftStatus: 'pending_review' }) },
          }),
        ),
      );
    }
    pendingCard.appendChild(list);
  }
  leftCol.appendChild(pendingCard);

  // 3b. Emails Needing Your Attention
  const attentionCard = el('section', { className: 'card' });
  attentionCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Emails Needing Your Attention' }),
        el('p', {
          className: 'card-sub',
          text: 'Safety warnings, urgent emails, and open questions.',
        }),
      ),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Open Inbox →',
        on: { click: () => navigateTo('inbox') },
      }),
    ),
  );

  const highlightPool = attentionItems.length > 0 ? attentionItems : followUpItems;
  if (highlightPool.length === 0) {
    attentionCard.appendChild(
      emptyState({
        title: 'No urgent emails right now',
        description: 'None of your sample emails need urgent attention at the moment.',
      }),
    );
  } else {
    const list = el('div', { className: 'stack-sm' });
    for (const item of highlightPool.slice(0, 6)) {
      const sender = parseSender(item.from);
      const isSecurity = item.securityWarnings.length > 0;
      const prio = formatPriority(item.ai.priority);
      const actionInfo = formatRecommendedAction(item.ai.suggestedNextAction);

      const actionButtons = [
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: isSecurity ? 'Inspect Warning' : 'Read',
          on: { click: () => navigateTo('inbox', { messageId: item.id }) },
        }),
      ];

      if (!isSecurity) {
        if (item.draft) {
          actionButtons.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              text: item.draft.status === 'pending_review' ? 'Review Reply' : 'View Reply',
              on: {
                click: () =>
                  navigateTo('drafts', { draftId: item.draft.draftId, draftStatus: item.draft.status }),
              },
            }),
          );
        } else if (item.ai.suggestedNextAction === 'reply_needed' || item.ai.suggestedNextAction === 'follow_up_later') {
          actionButtons.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              text: 'Draft Reply',
              on: {
                click: async (e) => {
                  const btn = e.currentTarget;
                  btn.disabled = true;
                  btn.textContent = 'Writing reply…';
                  try {
                    const out = await apiPost('/api/drafts/generate', { messageId: item.id });
                    if (out.outcome === 'created' || out.outcome === 'duplicate') {
                      showFeedback(
                        'success',
                        'Suggested reply is ready for your review. Approving saves it locally and never sends an email.',
                      );
                      navigateTo('drafts', {
                        draftId: out.bundle.draft.draftId,
                        draftStatus: out.bundle.draft.status,
                      });
                    } else if (out.outcome === 'review_required') {
                      showFeedback('warning', `Held back for your review: ${(out.reasons || []).join(' ')}`);
                      navigateTo('inbox', { messageId: item.id });
                    } else {
                      showFeedback('error', out.error || 'Could not write a suggested reply.');
                    }
                  } catch (err) {
                    showFeedback('error', err.message);
                  } finally {
                    btn.disabled = false;
                    btn.textContent = 'Draft Reply';
                  }
                },
              },
            }),
          );
        }
      }

      list.appendChild(
        el(
          'div',
          {
            className: isSecurity
              ? 'priority-row priority-row-danger'
              : item.ai.priority === 'critical' || item.ai.priority === 'high'
                ? 'priority-row priority-row-attention'
                : 'priority-row',
          },
          avatar(sender.name, isSecurity),
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', { className: 'priority-row-title', text: item.subject }),
              isSecurity ? badge('Safety warning', 'danger', 'shield') : null,
              !isSecurity && (item.ai.priority === 'critical' || item.ai.priority === 'high')
                ? badge(prio.label, prio.tone)
                : null,
              !isSecurity ? badge(formatCategory(item.ai.category), 'neutral') : null,
              badge(actionInfo.label, actionInfo.tone),
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `${sender.name} • ${formatShortDate(item.receivedAt)}`,
            }),
            el('div', {
              className: 'priority-row-excerpt',
              text: formatEmailSummaryForUser(item.ai.summary || item.preview, isSecurity),
            }),
          ),
          el('div', { className: 'row-wrap' }, ...actionButtons),
        ),
      );
    }
    attentionCard.appendChild(list);
  }
  leftCol.appendChild(attentionCard);

  // 3c. Right rail: Recent Activity
  const activityCard = el('section', { className: 'card stack-sm' });
  activityCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Recent Activity' }),
        el('p', { className: 'card-sub', text: 'Your latest decisions and safety checks.' }),
      ),
    ),
  );

  const feed = el('div', { className: 'stack-sm' });
  if (recentDecisions.length > 0) {
    for (const dec of recentDecisions.slice(0, 4)) {
      const info = formatDecision(dec.decision);
      const senderName = resolveSenderName(dec.sourceEmailId, dec.sourceSenderRedacted);
      feed.appendChild(
        el(
          'div',
          { className: 'priority-row' },
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              badge(info.label, info.tone),
              el('span', { className: 'priority-row-meta', text: formatDateTime(dec.decidedAt) }),
            ),
            el('div', {
              className: 'priority-row-title',
              text: `${dec.actor} ${info.verb} a reply to ${senderName}`,
            }),
            el('div', { className: 'priority-row-meta', text: dec.sourceSubjectRedacted }),
          ),
        ),
      );
    }
  } else if ((ov.recentActivity || []).length > 0) {
    for (const ev of ov.recentActivity.slice(0, 5)) {
      const info = formatAuditEvent(ev.eventType);
      feed.appendChild(
        el(
          'div',
          { className: 'priority-row' },
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              badge(info.title, info.tone),
              el('span', { className: 'priority-row-meta', text: formatDateTime(ev.timestamp || ev.createdAt) }),
            ),
          ),
        ),
      );
    }
  } else {
    feed.appendChild(
      el('p', {
        className: 'card-sub',
        text: 'No decisions yet. Prepare suggested replies or open an email in Inbox to get started.',
      }),
    );
  }

  activityCard.appendChild(feed);
  activityCard.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'See Full History →',
        on: { click: () => navigateTo('activity') },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Security Log →',
        on: { click: () => navigateTo('security') },
      }),
    ),
  );
  rightCol.appendChild(activityCard);

  // 3d. Right rail: Practice Mode & Safety Status (plain language)
  const isMockInbox = ov.mode?.gmailMode !== 'live';
  const aiStatus = ov.aiStatus;
  const aiTone =
    aiStatus?.connectivityState === 'connected_verified'
      ? 'positive'
      : aiStatus?.connectivityState === 'error'
        ? 'danger'
        : 'attention';
  const statusCard = el(
    'section',
    { className: 'card card-compact stack-sm' },
    el('h3', { className: 'card-title', text: isMockInbox ? 'Practice Mode Status' : 'Connection & Safety' }),
    el('p', {
      className: 'card-sub',
      text: isMockInbox
        ? 'You are working with offline sample emails. Your real inbox is untouched.'
        : 'Connected with strict safety checks enabled.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Inbox source' }),
      el('dd', { text: `${isMockInbox ? 'Sample emails' : 'Connected Gmail'} (${ov.counts.totalMockEmails})` }),
      el('dt', { text: 'Reply assistant' }),
      el('dd', {}, badge(aiStatus?.statusLabel || 'Offline practice mode', aiTone)),
      el('dt', { text: 'Real Gmail' }),
      el('dd', { text: isMockInbox ? 'Not connected' : 'Connected' }),
      el('dt', { text: 'Email sending' }),
      el('dd', {}, badge('Off — never sends', 'positive')),
    ),
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: 'Connection & Settings',
        on: { click: () => navigateTo('settings') },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Refresh Sample Inbox',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Refreshing…';
            try {
              const res = await apiPost('/api/inbox/sync', {});
              const r = res.syncResult;
              showFeedback(
                'success',
                `Sample inbox checked: ${r.messagesProcessed} newly processed, ${r.duplicatesSkipped} already up to date. Nothing was sent.`,
              );
              await ctx.refreshCurrentView();
            } catch (err) {
              showFeedback('error', err.message);
            } finally {
              btn.disabled = false;
              btn.textContent = 'Refresh Sample Inbox';
            }
          },
        },
      }),
    ),
  );
  rightCol.appendChild(statusCard);

  root.appendChild(el('div', { className: 'myday-grid' }, leftCol, rightCol));
  container.appendChild(root);
}
