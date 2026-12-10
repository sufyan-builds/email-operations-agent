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
                ? 'Mailbox sync failed'
                : `Mailbox sync completed with ${ov.snapshotStatus.failedMessages} partial error(s)`,
          }),
          el('span', {
            text:
              ov.snapshotStatus.lastErrorMessage ||
              'Some messages could not be retrieved or analyzed cleanly. Check Security & Audit for details.',
          }),
        ),
      ),
    );
  }

  // 1. Calm daily greeting hero
  const greetingText = state.reviewerName ? `${getTimeGreeting()}, ${state.reviewerName}` : getTimeGreeting();
  const focusSummary =
    pendingDrafts.length > 0
      ? `${pendingDrafts.length} draft ${pendingDrafts.length === 1 ? 'reply awaits' : 'replies await'} your approval, and ${attentionItems.length} ${attentionItems.length === 1 ? 'conversation needs' : 'conversations need'} your attention.`
      : attentionItems.length > 0
        ? `${attentionItems.length} ${attentionItems.length === 1 ? 'conversation needs' : 'conversations need'} your attention in the sample inbox.`
        : 'You are caught up on your local sample inbox.';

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
      el(
        'div',
        { className: 'row-wrap' },
        badge('Simulated sample inbox • Local only', 'attention'),
        el('button', {
          className: 'btn btn-secondary btn-sm',
          type: 'button',
          text: 'Sync Sample Inbox',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Syncing…';
              try {
                const res = await apiPost('/api/inbox/sync', {});
                const r = res.syncResult;
                showFeedback(
                  'success',
                  `Sample inbox synced: ${r.messagesProcessed} processed, ${r.duplicatesSkipped} already recorded. No emails were sent.`,
                );
                await ctx.refreshCurrentView();
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Sync Sample Inbox';
              }
            },
          },
        }),
        el('button', {
          className: 'btn btn-primary btn-sm',
          type: 'button',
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
                  `Draft queue updated: ${res.created} created, ${res.duplicates} already queued, ${res.reviewRequired} held back for safety review.`,
                );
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
    ),
  );

  // 2. Clickable attention summary strip (real backend counts only)
  const summaryStrip = el(
    'section',
    { className: 'summary-strip', attrs: { 'aria-label': 'Workspace priorities summary' } },
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${ov.counts.pendingDraftReviews > 0 ? 'summary-tile-attention' : 'summary-tile-positive'}`,
        on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Drafts Awaiting Approval' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.pendingDraftReviews) }),
      el('span', {
        className: 'summary-tile-note',
        text: ov.counts.pendingDraftReviews > 0 ? 'Click to review and decide' : 'Nothing waiting right now',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: `summary-tile ${securityCount > 0 ? 'summary-tile-danger' : 'summary-tile-attention'}`,
        on: { click: () => navigateTo('inbox', { inboxQuick: 'attention' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Needs Your Attention' }),
      el('span', { className: 'summary-tile-value', text: String(attentionItems.length) }),
      el('span', {
        className: 'summary-tile-note',
        text: securityCount > 0 ? `${securityCount} flagged for safety review` : 'High-priority & review items',
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'summary-tile summary-tile-brand',
        on: { click: () => navigateTo('inbox', { inboxQuick: 'reply' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Requests & Follow-ups' }),
      el('span', { className: 'summary-tile-value', text: String(followUpItems.length) }),
      el('span', {
        className: 'summary-tile-note',
        text: `${ov.counts.totalMockEmails} simulated messages loaded`,
      }),
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'summary-tile summary-tile-positive',
        on: { click: () => navigateTo('drafts', { draftStatus: 'approved' }) },
      },
      el('span', { className: 'summary-tile-label', text: 'Approved Locally' }),
      el('span', { className: 'summary-tile-value', text: String(ov.counts.approvedDrafts) }),
      el('span', { className: 'summary-tile-note', text: 'Saved locally — never sent' }),
    ),
  );
  root.appendChild(summaryStrip);

  // 3. Two-column briefing layout
  const leftCol = el('div', { className: 'stack' });
  const rightCol = el('div', { className: 'stack' });

  // 3a. Ready for Your Decision (Pending Drafts)
  const pendingCard = el('section', { className: 'card' });
  pendingCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Ready for Your Decision' }),
        el('p', {
          className: 'card-sub',
          text: 'Draft replies generated by Hazel that require your explicit local approval.',
        }),
      ),
      pendingDrafts.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-xs',
            text: 'View all drafts →',
            on: { click: () => navigateTo('drafts', { draftStatus: 'pending_review' }) },
          })
        : null,
    ),
  );

  if (pendingDrafts.length === 0) {
    pendingCard.appendChild(
      emptyState({
        title: 'No drafts waiting for approval',
        description:
          'Generate local draft suggestions from the sample inbox, or open any conversation in Inbox to draft a reply.',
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
                    `Created ${res.created} pending ${res.created === 1 ? 'draft' : 'drafts'} for review (${res.reviewRequired} held back for safety).`,
                  );
                  await ctx.refreshCurrentView();
                } catch (err) {
                  showFeedback('error', err.message);
                }
              },
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Browse Inbox',
            on: { click: () => navigateTo('inbox') },
          }),
        ],
      }),
    );
  } else {
    const list = el('div', { className: 'stack-sm' });
    for (const d of pendingDrafts.slice(0, 5)) {
      const sender = parseSender(d.sourceSenderRedacted);
      list.appendChild(
        el(
          'div',
          { className: 'priority-row priority-row-attention' },
          avatar(sender.name),
          el(
            'div',
            { className: 'priority-row-body' },
            el(
              'div',
              { className: 'row-wrap' },
              el('span', { className: 'priority-row-title', text: d.sourceSubjectRedacted }),
              badge(`v${d.currentVersion}`, 'neutral'),
              badge('Awaiting your approval', 'attention'),
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `Reply to ${sender.name} • Updated ${formatDateTime(d.updatedAt)}`,
            }),
          ),
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: 'Review & Approve →',
            on: { click: () => navigateTo('drafts', { draftId: d.draftId, draftStatus: 'pending_review' }) },
          }),
        ),
      );
    }
    pendingCard.appendChild(list);
  }
  leftCol.appendChild(pendingCard);

  // 3b. Conversations Needing Attention
  const attentionCard = el('section', { className: 'card' });
  attentionCard.appendChild(
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h3', { className: 'card-title', text: 'Conversations Needing Attention' }),
        el('p', {
          className: 'card-sub',
          text: 'Safety warnings, urgent messages, and open requests surfaced from your sample inbox.',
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
        title: 'No urgent conversations right now',
        description: 'All loaded sample messages have been reviewed or require no immediate action.',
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
          text: isSecurity ? 'Inspect Safely' : 'Open',
          on: { click: () => navigateTo('inbox', { messageId: item.id }) },
        }),
      ];

      if (!isSecurity) {
        if (item.draft) {
          actionButtons.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-xs',
              text: item.draft.status === 'pending_review' ? 'Review Draft' : 'View Draft',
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
                  btn.textContent = 'Drafting…';
                  try {
                    const out = await apiPost('/api/drafts/generate', { messageId: item.id });
                    if (out.outcome === 'created' || out.outcome === 'duplicate') {
                      showFeedback(
                        'success',
                        'Draft prepared locally for your review. Approving never sends an email.',
                      );
                      navigateTo('drafts', {
                        draftId: out.bundle.draft.draftId,
                        draftStatus: out.bundle.draft.status,
                      });
                    } else if (out.outcome === 'review_required') {
                      showFeedback('warning', `Held back for manual review: ${(out.reasons || []).join(' ')}`);
                      navigateTo('inbox', { messageId: item.id });
                    } else {
                      showFeedback('error', out.error || 'Could not generate draft.');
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
              isSecurity ? badge('Security warning', 'danger', 'shield') : null,
              item.ai.priority === 'critical' || item.ai.priority === 'high'
                ? badge(prio.label, prio.tone)
                : null,
              badge(formatCategory(item.ai.category), 'neutral'),
              badge(actionInfo.label, actionInfo.tone),
            ),
            el('div', {
              className: 'priority-row-meta',
              text: `${sender.name} • ${formatShortDate(item.receivedAt)}`,
            }),
            el('div', { className: 'priority-row-excerpt', text: item.ai.summary || item.preview }),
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
        el('p', { className: 'card-sub', text: 'Latest human decisions and safety events recorded locally.' }),
      ),
    ),
  );

  const feed = el('div', { className: 'stack-sm' });
  if (recentDecisions.length > 0) {
    for (const dec of recentDecisions.slice(0, 4)) {
      const info = formatDecision(dec.decision);
      const sender = parseSender(dec.sourceSenderRedacted);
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
              text: `${dec.actor} ${info.verb} v${dec.versionNumber} for ${sender.name}`,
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
        text: 'No decisions or sync activity recorded yet. Sync the sample inbox or review a draft to populate local history.',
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
        text: 'View Activity →',
        on: { click: () => navigateTo('activity') },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Security & Audit →',
        on: { click: () => navigateTo('security') },
      }),
    ),
  );
  rightCol.appendChild(activityCard);

  // 3d. Right rail: Local Mode & Sync Snapshot
  const isMock = ov.mode?.gmailMode === 'mock' && ov.mode?.aiMode === 'mock';
  const statusCard = el(
    'section',
    { className: 'card card-compact stack-sm' },
    el('h3', { className: 'card-title', text: 'Local Safety Status' }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Mailbox source' }),
      el('dd', { text: `${isMock ? 'Simulated' : 'Connected'} (${ov.counts.totalMockEmails} cached messages)` }),
      el('dt', { text: 'Synced records' }),
      el('dd', { text: `${ov.counts.emailsProcessed} saved in SQLite` }),
      el('dt', { text: 'Safety barrier' }),
      el('dd', {}, badge(ov.mode?.dryRun ? 'DRY_RUN active' : 'Live guard checked', ov.mode?.dryRun ? 'positive' : 'attention')),
      el('dt', { text: 'Email sending' }),
      el('dd', {}, badge('Disabled (local only)', 'positive')),
      el('dt', { text: 'Live integrations' }),
      el('dd', { text: ov.mode?.realIntegrationsConnected ? 'Connected' : 'Not connected' }),
    ),
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      text: 'Inspect Connection & Theme Settings',
      on: { click: () => navigateTo('settings') },
    }),
  );
  rightCol.appendChild(statusCard);

  root.appendChild(el('div', { className: 'myday-grid' }, leftCol, rightCol));
  container.appendChild(root);
}
