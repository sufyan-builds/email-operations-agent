/**
 * Security & Audit view — Understandable safety posture summary plus sanitized,
 * filterable local audit events with expandable technical metadata.
 */
import { apiGet } from '../api.js';
import { badge, disclosure, emptyState } from '../components.js';
import { formatAuditEvent } from '../copy.js';
import { clearNode, el, formatDateTime } from '../dom.js';
import { state } from '../state.js';

const SAFETY_BLOCK_EVENTS = new Set([
  'processing_blocked',
  'ai_analysis_rejected',
  'draft_approval_blocked',
  'gmail_provider_error',
  'ai_analysis_failed',
  'draft_generation_failed',
  'execution_failed',
  'approval_failed',
]);

const HELD_FOR_REVIEW_EVENTS = new Set(['draft_validation_failed', 'ai_review_required']);

const HUMAN_DECISION_EVENTS = new Set([
  'draft_approved',
  'draft_rejected',
  'draft_revision_requested',
  'approval_approved',
  'approval_rejected',
]);

const SCOPE_TABS = [
  { key: 'all', label: 'All Events' },
  { key: 'errors', label: 'Errors & Blocks' },
  { key: 'draft', label: 'Drafts' },
  { key: 'approval', label: 'Approvals' },
  { key: 'ai', label: 'AI Analysis' },
  { key: 'mailbox', label: 'Mailbox Sync' },
  { key: 'policy', label: 'Safety Policy' },
];

export async function renderSecurity(container, ctx) {
  const [allData, scopedData] = await Promise.all([
    apiGet('/api/audit-logs?scope=all&limit=500'),
    state.auditScope === 'all'
      ? Promise.resolve(null)
      : apiGet(`/api/audit-logs?scope=${encodeURIComponent(state.auditScope)}&limit=200`),
  ]);

  const allEvents = allData.items || [];
  const visibleEvents = scopedData ? scopedData.items || [] : allEvents.slice(0, 200);

  const blockCount = allEvents.filter((e) => SAFETY_BLOCK_EVENTS.has(e.eventType)).length;
  const heldCount = allEvents.filter((e) => HELD_FOR_REVIEW_EVENTS.has(e.eventType)).length;
  const decisionCount = allEvents.filter((e) => HUMAN_DECISION_EVENTS.has(e.eventType)).length;

  clearNode(container);
  const root = el('div', { className: 'stack' });

  // Privacy / redaction guarantee banner
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: 'Sanitized local audit trail' }),
        el('span', {
          text: 'Hazel records operational decisions and safety blocks in local SQLite. API keys, OAuth tokens, passwords, raw email bodies, and draft reply text are never stored here.',
        }),
      ),
    ),
  );

  // Live security posture strip (actual local counts only)
  root.appendChild(
    el(
      'section',
      { className: 'summary-strip', attrs: { 'aria-label': 'Security summary' } },
      el(
        'button',
        {
          type: 'button',
          className: `summary-tile ${blockCount > 0 ? 'summary-tile-danger' : 'summary-tile-positive'}`,
          on: {
            click: () => {
              state.auditScope = 'errors';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Safety Blocks & Errors' }),
        el('span', { className: 'summary-tile-value', text: String(blockCount) }),
        el('span', { className: 'summary-tile-note', text: 'Blocked injections, policy stops, errors' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: `summary-tile ${heldCount > 0 ? 'summary-tile-attention' : 'summary-tile-positive'}`,
          on: {
            click: () => {
              state.auditScope = 'ai';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Flagged for Review' }),
        el('span', { className: 'summary-tile-value', text: String(heldCount) }),
        el('span', { className: 'summary-tile-note', text: 'Low-confidence or held drafts' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'summary-tile summary-tile-positive',
          on: {
            click: () => {
              state.auditScope = 'approval';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Human Decisions Logged' }),
        el('span', { className: 'summary-tile-value', text: String(decisionCount) }),
        el('span', { className: 'summary-tile-note', text: 'Explicit approvals, rejections, revisions' }),
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'summary-tile summary-tile-brand',
          on: {
            click: () => {
              state.auditScope = 'all';
              renderSecurity(container, ctx);
            },
          },
        },
        el('span', { className: 'summary-tile-label', text: 'Total Audit Events' }),
        el('span', { className: 'summary-tile-value', text: String(allEvents.length) }),
        el('span', { className: 'summary-tile-note', text: 'Append-only local SQLite log' }),
      ),
    ),
  );

  // Scope filter tabs
  root.appendChild(
    el(
      'div',
      { className: 'row-between' },
      el(
        'div',
        { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Filter audit log scope' } },
        ...SCOPE_TABS.map((t) =>
          el('button', {
            type: 'button',
            className: `seg-btn ${state.auditScope === t.key ? 'active' : ''}`,
            text: t.label,
            attrs: { 'aria-pressed': state.auditScope === t.key ? 'true' : 'false' },
            on: {
              click: () => {
                state.auditScope = t.key;
                renderSecurity(container, ctx);
              },
            },
          }),
        ),
      ),
      badge(`Showing ${visibleEvents.length} ${visibleEvents.length === 1 ? 'event' : 'events'}`, 'neutral'),
    ),
  );

  if (visibleEvents.length === 0) {
    root.appendChild(
      emptyState({
        title: allEvents.length === 0 ? 'No audit events recorded yet' : 'No events in this scope',
        description:
          allEvents.length === 0
            ? 'Sync the sample inbox or generate and review drafts to see safety checks and local audit entries here.'
            : 'Switch back to All Events to view the complete local audit history.',
        actions:
          state.auditScope !== 'all'
            ? [
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary btn-sm',
                  text: 'Show all events',
                  on: {
                    click: () => {
                      state.auditScope = 'all';
                      renderSecurity(container, ctx);
                    },
                  },
                }),
              ]
            : [],
      }),
    );
    container.appendChild(root);
    return;
  }

  const list = el('div', { className: 'feed-list' });
  for (const ev of visibleEvents) {
    const info = formatAuditEvent(ev.eventType);
    const contextBits = [];
    if (ev.emailId) contextBits.push(`Message: ${ev.emailId}`);
    if (ev.details && typeof ev.details.actor === 'string') contextBits.push(`Actor: ${ev.details.actor}`);
    if (ev.details && typeof ev.details.reason === 'string') contextBits.push(ev.details.reason);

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
            badge(info.title, info.tone),
            el('span', { className: 'priority-row-meta mono', text: ev.eventType }),
          ),
          el('span', { className: 'priority-row-meta', text: formatDateTime(ev.timestamp || ev.createdAt) }),
        ),
        contextBits.length > 0
          ? el('div', { className: 'priority-row-meta', text: contextBits.join(' • ') })
          : null,
        disclosure('Technical details (sanitized metadata)', [
          el(
            'dl',
            { className: 'meta-dl' },
            el('dt', { text: 'Event ID' }),
            el('dd', { className: 'mono', text: String(ev.id) }),
            el('dt', { text: 'Run ID' }),
            el('dd', { className: 'mono', text: ev.runId || '—' }),
            el('dt', { text: 'Email ID' }),
            el('dd', { className: 'mono', text: ev.emailId || '—' }),
          ),
          el('pre', { className: 'code-block', text: JSON.stringify(ev.details || {}, null, 2) }),
        ]),
      ),
    );
  }

  root.appendChild(list);
  container.appendChild(root);
}
