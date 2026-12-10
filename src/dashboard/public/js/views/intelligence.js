/**
 * Intelligence view — Plain-language analysis cards showing how Hazel categorized
 * messages, confidence bands, missing context, and explicit advisory-only boundaries.
 */
import { apiGet, apiPost } from '../api.js';
import { avatar, badge, disclosure, emptyState, showFeedback } from '../components.js';
import {
  formatCategory,
  formatConfidenceBand,
  formatDraftStatus,
  formatIntent,
  formatPriority,
  formatRecommendedAction,
} from '../copy.js';
import { clearNode, el, formatShortDate, parseSender } from '../dom.js';
import { navigateTo, state } from '../state.js';

function matchesAiQuick(item, quick) {
  const res = item.outcome.status === 'ok' || item.outcome.status === 'needs_review' ? item.outcome.result : null;
  if (quick === 'review') return item.outcome.reviewRequired || item.securityWarnings.length > 0;
  if (quick === 'high') return res ? res.priority === 'critical' || res.priority === 'high' : item.securityWarnings.length > 0;
  if (quick === 'security') return item.securityWarnings.length > 0;
  return true;
}

export async function renderIntelligence(container, ctx) {
  const params = new URLSearchParams();
  if (state.aiFilter.category !== 'all') params.set('category', state.aiFilter.category);
  const data = await apiGet(`/api/ai-analyses?${params.toString()}`);
  const items = (data.items || []).filter((item) => matchesAiQuick(item, state.aiFilter.quick));

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Explicit advisory-only callout
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: 'Advisory only — Hazel never takes action on its own' }),
        el('span', {
          text: 'These categories, priorities, and draft ideas come from the local simulated AI provider to help you triage faster. Every reply requires your explicit approval.',
        }),
      ),
    ),
  );

  // Toolbar
  const quickTabs = [
    { key: 'all', label: 'All Analyzed' },
    { key: 'review', label: 'Needs Your Review' },
    { key: 'high', label: 'High Priority' },
    { key: 'security', label: 'Security Flagged' },
  ];

  const segmented = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter intelligence results' } },
    ...quickTabs.map((t) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.aiFilter.quick === t.key ? 'active' : ''}`,
        text: t.label,
        attrs: { 'aria-pressed': state.aiFilter.quick === t.key ? 'true' : 'false' },
        on: {
          click: () => {
            state.aiFilter.quick = t.key;
            renderIntelligence(container, ctx);
          },
        },
      }),
    ),
  );

  const catSelect = el(
    'select',
    {
      className: 'select',
      attrs: { 'aria-label': 'Filter intelligence by category' },
      on: {
        change: (e) => {
          state.aiFilter.category = e.target.value;
          renderIntelligence(container, ctx);
        },
      },
    },
    ...[
      ['all', 'All categories'],
      ['work', 'Work'],
      ['customer_support', 'Customer Support'],
      ['sales', 'Sales'],
      ['finance', 'Finance & Billing'],
      ['personal', 'Personal'],
      ['marketing', 'Marketing'],
      ['notifications', 'Notifications'],
      ['other', 'General'],
    ].map(([val, label]) => {
      const o = el('option', { value: val, text: label });
      if (state.aiFilter.category === val) o.selected = true;
      return o;
    }),
  );

  root.appendChild(
    el(
      'div',
      { className: 'toolbar' },
      segmented,
      catSelect,
      badge(`${items.length} ${items.length === 1 ? 'message' : 'messages'}`, 'neutral'),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      emptyState({
        title: 'No analyses match this filter',
        description: 'Reset your filters to view all analyzed sample messages.',
        actions: [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Show all',
            on: {
              click: () => {
                state.aiFilter = { quick: 'all', category: 'all' };
                renderIntelligence(container, ctx);
              },
            },
          }),
        ],
      }),
    );
    container.appendChild(root);
    return;
  }

  const grid = el('div', { className: 'intel-grid' });

  for (const item of items) {
    const sender = parseSender(item.from);
    const hasResult = item.outcome.status === 'ok' || item.outcome.status === 'needs_review';
    const res = hasResult ? item.outcome.result : null;
    const isSecurity = item.securityWarnings.length > 0 || item.outcome.status === 'rejected_security';

    const card = el('article', { className: 'card card-compact stack-sm' });

    card.appendChild(
      el(
        'div',
        { className: 'row-between' },
        el(
          'div',
          { className: 'row-wrap' },
          avatar(sender.name, isSecurity),
          el(
            'div',
            {},
            el('div', { className: 'priority-row-title', text: sender.name }),
            el('div', { className: 'priority-row-meta', text: formatShortDate(item.receivedAt) }),
          ),
        ),
        isSecurity ? badge('Security flagged', 'danger', 'shield') : null,
      ),
    );

    card.appendChild(el('h3', { className: 'card-title', text: item.subject }));

    const pills = el('div', { className: 'row-wrap' });
    if (res) {
      const prio = formatPriority(res.priority);
      const act = formatRecommendedAction(res.suggestedNextAction);
      pills.appendChild(badge(formatCategory(res.category), 'brand'));
      pills.appendChild(badge(prio.label, prio.tone));
      pills.appendChild(badge(formatIntent(res.intent), 'neutral'));
      pills.appendChild(badge(act.label, act.tone));
    } else {
      pills.appendChild(badge('Needs human review', 'attention'));
    }
    card.appendChild(pills);

    card.appendChild(
      el('div', {
        text: res ? res.summary : (item.outcome.reviewReasons || []).join(' ') || 'Flagged for human review.',
      }),
    );

    if (res && res.priorityReason) {
      card.appendChild(el('div', { className: 'priority-row-meta', text: `Priority note: ${res.priorityReason}` }));
    }

    // Accessible confidence indicator (zero inline style attributes)
    const confBand = formatConfidenceBand(res ? res.confidence : null, item.outcome.reviewRequired);
    const meter = el('progress', {
      className: 'confidence-meter',
      value: confBand.pct,
      attrs: { max: '100', 'aria-label': `Analysis confidence: ${confBand.label}` },
    });
    card.appendChild(
      el(
        'div',
        { className: 'confidence-row' },
        meter,
        badge(confBand.label, confBand.tone),
        res ? el('span', { className: 'priority-row-meta', text: `(${confBand.pct}%)` }) : null,
      ),
    );

    const missingList = [
      ...(res?.uncertainty?.missingContext || []),
      ...(res?.suggestedResponse?.missingInformation || []),
      ...(item.outcome.reviewRequired ? item.outcome.reviewReasons || [] : []),
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    if (missingList.length > 0 && !isSecurity) {
      const ul = el('ul', {});
      for (const m of missingList) ul.appendChild(el('li', { text: m }));
      card.appendChild(
        el('div', { className: 'checklist-callout' }, el('strong', { text: 'Missing context / review notes' }), ul),
      );
    }

    if (isSecurity) {
      card.appendChild(
        el(
          'div',
          { className: 'alert alert-error' },
          el('div', {
            className: 'alert-content',
            text: `Blocked by prompt-injection scanner (${item.securityWarnings.length} signal${item.securityWarnings.length === 1 ? '' : 's'}). Automated reply suggestions are disabled.`,
          }),
        ),
      );
    }

    // Actions row
    const actions = [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: 'Open in Inbox',
        on: { click: () => navigateTo('inbox', { messageId: item.messageId }) },
      }),
    ];

    if (item.draftId) {
      const ds = formatDraftStatus(item.draftStatus);
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: item.draftStatus === 'pending_review' ? 'Review Draft' : `Draft: ${ds.label}`,
          on: { click: () => navigateTo('drafts', { draftId: item.draftId, draftStatus: item.draftStatus }) },
        }),
      );
    } else if (!isSecurity && res && (res.suggestedNextAction === 'reply_needed' || res.suggestedNextAction === 'follow_up_later')) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: 'Create Draft Reply',
          on: {
            click: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Drafting…';
              try {
                const out = await apiPost('/api/drafts/generate', { messageId: item.messageId });
                if (out.outcome === 'created' || out.outcome === 'duplicate') {
                  showFeedback('success', 'Draft prepared locally for your review.');
                  navigateTo('drafts', { draftId: out.bundle.draft.draftId, draftStatus: out.bundle.draft.status });
                } else {
                  showFeedback('warning', (out.reasons || [out.error]).join(' '));
                }
              } catch (err) {
                showFeedback('error', err.message);
              } finally {
                btn.disabled = false;
                btn.textContent = 'Create Draft Reply';
              }
            },
          },
        }),
      );
    }

    card.appendChild(el('div', { className: 'row-wrap' }, ...actions));

    if (res?.metadata) {
      card.appendChild(
        disclosure('Technical metadata', [
          el(
            'dl',
            { className: 'meta-dl' },
            el('dt', { text: 'Message ID' }),
            el('dd', { className: 'mono', text: item.messageId }),
            el('dt', { text: 'Provider' }),
            el('dd', { text: `${res.metadata.providerName} (${res.metadata.mode} mode)` }),
            el('dt', { text: 'Model' }),
            el('dd', { className: 'mono', text: res.metadata.model }),
            el('dt', { text: 'Raw action key' }),
            el('dd', { className: 'mono', text: res.suggestedNextAction }),
          ),
        ]),
      );
    }

    grid.appendChild(card);
  }

  root.appendChild(grid);
  container.appendChild(root);
}
