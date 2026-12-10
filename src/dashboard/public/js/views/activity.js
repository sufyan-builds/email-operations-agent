/**
 * Activity view — Read-only chronological feed of human approval, rejection,
 * and revision decisions recorded in local SQLite.
 */
import { apiGet } from '../api.js';
import { avatar, badge, disclosure, emptyState } from '../components.js';
import { formatDecision, formatDraftStatus } from '../copy.js';
import { clearNode, el, formatDateTime, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

export async function renderActivity(container, ctx) {
  const data = await apiGet('/api/approvals?limit=200');
  const allItems = data.items || [];
  const items =
    state.activityFilter === 'all'
      ? allItems
      : allItems.filter((item) => item.decision === state.activityFilter);

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Read-only immutability notice
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: 'Immutable local decision history' }),
        el('span', {
          text: 'Every approval, rejection, and revision request is stored permanently in your local SQLite database. Historical decisions cannot be edited or deleted.',
        }),
      ),
    ),
  );

  // Filter bar
  const tabs = [
    { key: 'all', label: `All (${allItems.length})` },
    { key: 'approved', label: `Approved (${allItems.filter((i) => i.decision === 'approved').length})` },
    { key: 'rejected', label: `Rejected (${allItems.filter((i) => i.decision === 'rejected').length})` },
    {
      key: 'revision_requested',
      label: `Revisions (${allItems.filter((i) => i.decision === 'revision_requested').length})`,
    },
  ];

  root.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el(
        'div',
        { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter decision history' } },
        ...tabs.map((t) =>
          el('button', {
            type: 'button',
            className: `seg-btn ${state.activityFilter === t.key ? 'active' : ''}`,
            text: t.label,
            attrs: { 'aria-pressed': state.activityFilter === t.key ? 'true' : 'false' },
            on: {
              click: () => {
                state.activityFilter = t.key;
                renderActivity(container, ctx);
              },
            },
          }),
        ),
      ),
      badge('Read-only history', 'neutral'),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      emptyState({
        title: allItems.length === 0 ? 'No decisions recorded yet' : 'No matching decisions',
        description:
          allItems.length === 0
            ? 'Approve, reject, or request a revision on a draft in Drafts & Approvals to build your local decision trail.'
            : 'Try selecting a different decision filter.',
        actions: [
          allItems.length === 0
            ? el('button', {
                type: 'button',
                className: 'btn btn-primary btn-sm',
                text: 'Go to Drafts & Approvals',
                on: { click: () => navigateTo('drafts') },
              })
            : el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Show all decisions',
                on: {
                  click: () => {
                    state.activityFilter = 'all';
                    renderActivity(container, ctx);
                  },
                },
              }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  const list = el('div', { className: 'feed-list' });
  for (const item of items) {
    const info = formatDecision(item.decision);
    const currentStatus = formatDraftStatus(item.currentDraftStatus);
    const sender = parseSender(item.sourceSenderRedacted);

    list.appendChild(
      el(
        'article',
        { className: 'feed-row' },
        el(
          'div',
          { className: 'feed-row-top' },
          el(
            'div',
            { className: 'row-wrap' },
            avatar(item.actor),
            el(
              'div',
              {},
              el('div', {
                className: 'priority-row-title',
                text: `${item.actor} ${info.verb} Version ${item.versionNumber} for ${sender.name}`,
              }),
              el('div', {
                className: 'priority-row-meta',
                text: `${item.sourceSubjectRedacted} • ${formatDateTime(item.decidedAt)}`,
              }),
            ),
          ),
          el(
            'div',
            { className: 'row-wrap' },
            badge(info.label, info.tone),
            badge(`Current: ${currentStatus.label}`, currentStatus.tone),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-xs',
              text: 'Open Draft',
              on: {
                click: () =>
                  navigateTo('drafts', {
                    draftId: item.draftId,
                    draftStatus: item.currentDraftStatus,
                  }),
              },
            }),
          ),
        ),
        item.reason
          ? el('div', { className: 'prose-box', text: item.reason })
          : null,
        disclosure('Verification details', [
          el(
            'dl',
            { className: 'meta-dl' },
            el('dt', { text: 'Decision ID' }),
            el('dd', { className: 'mono', text: item.decisionId }),
            el('dt', { text: 'Draft ID' }),
            el('dd', { className: 'mono', text: item.draftId }),
            el('dt', { text: 'Source message ID' }),
            el('dd', { className: 'mono', text: item.sourceEmailId }),
            el('dt', { text: 'Approved version hash' }),
            el('dd', { className: 'mono', text: item.versionContentHash }),
          ),
        ]),
      ),
    );
  }

  root.appendChild(list);
  container.appendChild(root);
}
