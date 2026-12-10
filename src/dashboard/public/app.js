/**
 * Hazel MailOps Local Operations Dashboard client.
 *
 * Security invariant:
 *  - ZERO `innerHTML` usage anywhere: all untrusted email text, draft content,
 *    and audit metadata is inserted exclusively via `textContent` / safe DOM nodes.
 *  - Every state-changing POST includes `X-MailOps-Request: 1` and `application/json`.
 *  - Draft approval requires explicit reviewer name + confirmation modal checkbox
 *    bound to the exact displayed `(versionNumber, contentHash, lockVersion)`.
 */

const VIEW_META = {
  overview: {
    title: 'Overview',
    subtitle: 'Live local counts from SQLite and deterministic mock providers (simulation only).',
  },
  inbox: {
    title: 'Inbox (Read-Only Mock Gmail)',
    subtitle: 'Inspect normalized messages, thread context, AI recommendations, and security flags.',
  },
  ai: {
    title: 'AI Analysis',
    subtitle: 'Structured intelligence results — advisory recommendations only, never action authorization.',
  },
  drafts: {
    title: 'Draft Review',
    subtitle: 'Inspect, explicitly approve, reject, or revise locally persisted drafts (no emails sent).',
  },
  approvals: {
    title: 'Approval History',
    subtitle: 'Immutable audit ledger of recorded human approval, rejection, and revision decisions.',
  },
  audit: {
    title: 'Audit Logs',
    subtitle: 'Chronological sanitized SQLite audit events (never exposes raw bodies or secrets).',
  },
  settings: {
    title: 'Local Settings & Status',
    subtitle: 'Read-only runtime status confirming offline mock mode and localhost-only binding.',
  },
};

const state = {
  view: 'overview',
  selectedMessageId: null,
  selectedDraftId: null,
  inboxFilter: { q: '', category: 'all', priority: 'all' },
  aiFilter: { category: 'all', priority: 'all', reviewOnly: false },
  draftStatusFilter: 'pending_review',
  auditFilter: { scope: 'all', eventType: 'all' },
  reviewerActor: '',
  pendingModalAction: null,
};

// Safe DOM helper (never sets innerHTML)
function el(tag, opts = {}, ...children) {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.id) node.id = opts.id;
  if (opts.type) node.type = opts.type;
  if (opts.value !== undefined) node.value = String(opts.value);
  if (opts.placeholder) node.placeholder = opts.placeholder;
  if (opts.disabled) node.disabled = true;
  if (opts.text !== undefined) node.textContent = String(opts.text);
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  if (opts.on) {
    for (const [ev, fn] of Object.entries(opts.on)) {
      node.addEventListener(ev, fn);
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function formatDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return String(iso);
  }
}

function statusBadge(status) {
  const s = String(status || 'unknown').toLowerCase();
  let cls = 'badge';
  if (s === 'pending_review' || s === 'needs_review' || s === 'high' || s === 'require_approval') {
    cls += ' badge-pending';
  } else if (s === 'approved' || s === 'completed' || s === 'ok' || s === 'low' || s === 'allow') {
    cls += ' badge-approved';
  } else if (
    s === 'rejected' ||
    s === 'blocked' ||
    s === 'block' ||
    s === 'failed' ||
    s === 'critical' ||
    s === 'rejected_security' ||
    s === 'rejected_invalid'
  ) {
    cls += ' badge-rejected';
  } else if (s === 'revision_requested' || s === 'normal' || s === 'processing') {
    cls += ' badge-revision';
  }
  return el('span', { className: cls, text: s.replace(/_/g, ' ') });
}

function showFeedback(type, message, actionBtn) {
  const region = document.getElementById('global-feedback');
  clearNode(region);
  const dismiss = el('button', {
    className: 'btn btn-secondary btn-sm',
    type: 'button',
    text: 'Dismiss',
    on: { click: () => clearNode(region) },
  });
  const right = el('div', { className: 'row-wrap' }, actionBtn || null, dismiss);
  region.appendChild(el('div', { className: `alert alert-${type}` }, el('div', { text: message }), right));
}

function clearFeedback() {
  clearNode(document.getElementById('global-feedback'));
}

async function apiGet(path) {
  const res = await fetch(path, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-MailOps-Request': '1',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.code = data?.error?.code || 'HTTP_ERROR';
    err.status = res.status;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}

async function refreshNavBadges() {
  try {
    const ov = await apiGet('/api/overview');
    const inboxBadge = document.getElementById('nav-badge-inbox');
    const pendingBadge = document.getElementById('nav-badge-pending');
    if (inboxBadge) inboxBadge.textContent = String(ov.counts.totalMockEmails);
    if (pendingBadge) pendingBadge.textContent = String(ov.counts.pendingDraftReviews);
  } catch {
    /* ignore badge errors */
  }
}

function setActiveView(view, opts = {}) {
  state.view = view;
  if (opts.messageId) state.selectedMessageId = opts.messageId;
  if (opts.draftId) state.selectedDraftId = opts.draftId;
  if (opts.draftStatus) state.draftStatusFilter = opts.draftStatus;

  const meta = VIEW_META[view] || VIEW_META.overview;
  document.getElementById('page-title').textContent = meta.title;
  document.getElementById('page-subtitle').textContent = meta.subtitle;

  document.querySelectorAll('.nav-item').forEach((btn) => {
    if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  // Close mobile sidebar after navigating
  const sidebar = document.getElementById('sidebar');
  sidebar.classList.remove('open');
  document.getElementById('mobile-nav-open')?.setAttribute('aria-expanded', 'false');

  void renderCurrentView();
}

/* ============================================================================
 * VIEW 1: OVERVIEW
 * ========================================================================== */
async function renderOverview(container) {
  const data = await apiGet('/api/overview');
  const { counts, mode, mailbox, recentActivity } = data;

  const root = el('div', { className: 'stack' });

  // Mode & quick actions bar
  const syncBtn = el('button', {
    className: 'btn btn-primary',
    type: 'button',
    text: 'Sync & Process Mock Inbox',
    on: {
      click: async () => {
        syncBtn.disabled = true;
        try {
          const { syncResult } = await apiPost('/api/inbox/sync', {});
          showFeedback(
            'success',
            `Synced mock inbox (${syncResult.pagesFetched} page(s)): processed=${syncResult.messagesProcessed}, duplicates skipped=${syncResult.duplicatesSkipped}, failed=${syncResult.messagesFailed}. No replies were auto-approved.`,
          );
          await renderCurrentView();
        } catch (err) {
          showFeedback('error', err.message);
        } finally {
          syncBtn.disabled = false;
        }
      },
    },
  });

  const genDraftsBtn = el('button', {
    className: 'btn btn-secondary',
    type: 'button',
    text: 'Generate Local Drafts for Eligible Emails',
    on: {
      click: async () => {
        genDraftsBtn.disabled = true;
        try {
          const summary = await apiPost('/api/drafts/generate-inbox', {});
          showFeedback(
            'success',
            `Draft generation complete: created=${summary.created}, already drafted=${summary.duplicates}, routed to review/blocked=${summary.reviewRequired}, failed=${summary.failed}.`,
            summary.created > 0
              ? el('button', {
                  className: 'btn btn-primary btn-sm',
                  type: 'button',
                  text: 'Open Draft Review',
                  on: { click: () => setActiveView('drafts', { draftStatus: 'pending_review' }) },
                })
              : null,
          );
          await renderCurrentView();
        } catch (err) {
          showFeedback('error', err.message);
        } finally {
          genDraftsBtn.disabled = false;
        }
      },
    },
  });

  root.appendChild(
    el(
      'div',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          {},
          el('h2', { className: 'card-title', text: 'Local Simulation Runtime' }),
          el('p', {
            className: 'card-sub',
            text: `Mailbox ${mailbox.mailboxLabel} [${mode.gmailMode.toUpperCase()} / READ-ONLY] • AI ${mode.aiProvider} [${mode.aiMode.toUpperCase()}] • Real integrations not connected`,
          }),
        ),
        el('div', { className: 'row-wrap' }, syncBtn, genDraftsBtn),
      ),
      el(
        'div',
        { className: 'row-wrap' },
        el('span', { className: 'badge badge-info', text: 'Gmail: Mock Read-Only' }),
        el('span', { className: 'badge badge-info', text: 'AI: Deterministic Mock' }),
        el('span', { className: 'badge badge-pending', text: 'Simulation Mode: ON' }),
        el('span', { className: 'badge badge-approved', text: 'Email Sending: Disabled' }),
      ),
    ),
  );

  // KPI Cards — 100% real local database counts
  const kpiCard = (label, value, note, extraClass = '') =>
    el(
      'div',
      { className: `kpi-card ${extraClass}`.trim() },
      el('div', { className: 'kpi-label', text: label }),
      el('div', { className: 'kpi-value', text: String(value) }),
      el('div', { className: 'kpi-note', text: note }),
    );

  root.appendChild(
    el(
      'div',
      { className: 'kpi-grid' },
      kpiCard('Total Mock Emails', counts.totalMockEmails, 'Fixtures in read-only mock Gmail'),
      kpiCard('Emails Processed', counts.emailsProcessed, 'Persisted SQLite processing records', 'kpi-indigo'),
      kpiCard('Pending Draft Reviews', counts.pendingDraftReviews, 'Awaiting explicit human decision', 'kpi-amber'),
      kpiCard('Approved Drafts', counts.approvedDrafts, 'Locally approved only (never sent)', 'kpi-emerald'),
      kpiCard('Rejected Drafts', counts.rejectedDrafts, 'Explicitly rejected by reviewer', 'kpi-rose'),
      kpiCard(
        'Failed / Flagged',
        counts.failedOrFlaggedMessages,
        `${counts.securityFlaggedInboxEmails} security-flagged in mock inbox`,
        'kpi-rose',
      ),
    ),
  );

  // Recent activity table from SQLite audit_events
  const activityCard = el(
    'div',
    { className: 'card' },
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h2', { className: 'card-title', text: 'Recent Local Activity' }),
        el('p', {
          className: 'card-sub',
          text: `${counts.totalAuditEvents} total sanitized audit event(s) stored in SQLite.`,
        }),
      ),
      el('button', {
        className: 'btn btn-secondary btn-sm',
        type: 'button',
        text: 'View Full Audit Logs',
        on: { click: () => setActiveView('audit') },
      }),
    ),
  );

  if (recentActivity.length === 0) {
    activityCard.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'No local activity recorded yet' }),
        el('p', {
          text: 'Click "Sync & Process Mock Inbox" or "Generate Local Drafts" above to run the local pipeline and populate SQLite audit records.',
        }),
      ),
    );
  } else {
    const tbody = el('tbody');
    for (const ev of recentActivity) {
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { className: 'mono', text: `#${ev.id}` }),
          el('td', { className: 'mono', text: formatDate(ev.timestamp) }),
          el('td', {}, el('span', { className: 'badge', text: ev.eventType })),
          el('td', {}, statusBadge(ev.outcome || 'recorded')),
          el('td', { className: 'mono', text: ev.emailId }),
        ),
      );
    }
    activityCard.appendChild(
      el(
        'div',
        { className: 'table-wrap' },
        el(
          'table',
          {},
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', { text: 'ID' }),
              el('th', { text: 'Timestamp' }),
              el('th', { text: 'Event Type' }),
              el('th', { text: 'Outcome' }),
              el('th', { text: 'Email / Scope' }),
            ),
          ),
          tbody,
        ),
      ),
    );
  }

  root.appendChild(activityCard);
  clearNode(container);
  container.appendChild(root);
}

/* ============================================================================
 * VIEW 2: INBOX (READ-ONLY MOCK GMAIL)
 * ========================================================================== */
async function renderInbox(container) {
  const params = new URLSearchParams();
  if (state.inboxFilter.q) params.set('q', state.inboxFilter.q);
  if (state.inboxFilter.category !== 'all') params.set('category', state.inboxFilter.category);
  if (state.inboxFilter.priority !== 'all') params.set('priority', state.inboxFilter.priority);

  const { items } = await apiGet(`/api/inbox?${params.toString()}`);

  const root = el('div', { className: 'stack' });

  // Filter toolbar
  const searchInput = el('input', {
    className: 'input',
    type: 'search',
    value: state.inboxFilter.q,
    placeholder: 'Search sender, subject, preview…',
    attrs: { 'aria-label': 'Search inbox messages' },
  });
  const catSelect = el(
    'select',
    { className: 'select', attrs: { 'aria-label': 'Filter by AI category' } },
    ...[
      ['all', 'All Categories'],
      ['work', 'Work'],
      ['sales', 'Sales'],
      ['customer_support', 'Customer Support'],
      ['finance', 'Finance'],
      ['personal', 'Personal'],
      ['marketing', 'Marketing'],
      ['notifications', 'Notifications'],
      ['other', 'Other'],
    ].map(([val, label]) => {
      const opt = el('option', { value: val, text: label });
      if (state.inboxFilter.category === val) opt.selected = true;
      return opt;
    }),
  );
  const prioSelect = el(
    'select',
    { className: 'select', attrs: { 'aria-label': 'Filter by AI priority' } },
    ...[
      ['all', 'All Priorities'],
      ['critical', 'Critical'],
      ['high', 'High'],
      ['normal', 'Normal'],
      ['low', 'Low'],
    ].map(([val, label]) => {
      const opt = el('option', { value: val, text: label });
      if (state.inboxFilter.priority === val) opt.selected = true;
      return opt;
    }),
  );

  const applyFilters = () => {
    state.inboxFilter = {
      q: searchInput.value.trim(),
      category: catSelect.value,
      priority: prioSelect.value,
    };
    void renderCurrentView();
  };

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') applyFilters();
  });
  catSelect.addEventListener('change', applyFilters);
  prioSelect.addEventListener('change', applyFilters);

  root.appendChild(
    el(
      'div',
      { className: 'toolbar' },
      searchInput,
      catSelect,
      prioSelect,
      el('button', { className: 'btn btn-secondary', type: 'button', text: 'Apply', on: { click: applyFilters } }),
      el('span', { className: 'badge', text: `${items.length} message(s) • Read-Only` }),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'No matching inbox messages' }),
        el('p', { text: 'Try clearing the search query or changing the category/priority filters.' }),
        el('button', {
          className: 'btn btn-secondary',
          type: 'button',
          text: 'Reset Filters',
          on: {
            click: () => {
              state.inboxFilter = { q: '', category: 'all', priority: 'all' };
              void renderCurrentView();
            },
          },
        }),
      ),
    );
    clearNode(container);
    container.appendChild(root);
    return;
  }

  if (!state.selectedMessageId || !items.some((m) => m.id === state.selectedMessageId)) {
    state.selectedMessageId = items[0].id;
  }

  const listPanel = el('div', { className: 'list-panel', attrs: { role: 'list' } });
  for (const item of items) {
    const isSelected = item.id === state.selectedMessageId;
    const badges = [
      statusBadge(item.ai.priority),
      el('span', { className: 'badge', text: item.ai.category }),
    ];
    if (item.securityWarnings.length > 0) {
      badges.push(el('span', { className: 'badge badge-rejected', text: 'Security Warning' }));
    }
    if (item.draft) {
      badges.push(statusBadge(item.draft.status));
    }

    listPanel.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: `list-item${isSelected ? ' selected' : ''}`,
          on: {
            click: () => {
              state.selectedMessageId = item.id;
              void renderCurrentView();
            },
          },
        },
        el(
          'div',
          { className: 'list-item-meta' },
          el('span', { text: item.from }),
          el('span', { className: 'mono', text: item.receivedAt ? formatDate(item.receivedAt) : '' }),
        ),
        el('div', { className: 'list-item-subject', text: item.subject }),
        el('div', { className: 'list-item-preview', text: item.preview }),
        el('div', { className: 'row-wrap' }, ...badges),
      ),
    );
  }

  const detailHost = el('div', { className: 'stack' }, el('div', { className: 'loading-card', text: 'Loading message…' }));
  root.appendChild(el('div', { className: 'split-grid' }, listPanel, detailHost));

  clearNode(container);
  container.appendChild(root);

  // Load selected message detail
  const detail = await apiGet(`/api/inbox/${encodeURIComponent(state.selectedMessageId)}`);
  renderInboxDetail(detailHost, detail);
}

function renderInboxDetail(host, detail) {
  const { message, threadMessages, intelligence, advisoryNotice, securityWarnings, policyPreview, draft } = detail;
  const wrap = el('div', { className: 'stack' });

  const actionButtons = [];
  if (draft) {
    actionButtons.push(
      el('button', {
        className: 'btn btn-primary btn-sm',
        type: 'button',
        text: `Inspect Local Draft (${draft.status.replace(/_/g, ' ')})`,
        on: {
          click: () => setActiveView('drafts', { draftId: draft.draftId, draftStatus: 'all' }),
        },
      }),
    );
  } else {
    const genBtn = el('button', {
      className: 'btn btn-primary btn-sm',
      type: 'button',
      text: 'Generate Local Draft',
      on: {
        click: async () => {
          genBtn.disabled = true;
          try {
            const res = await apiPost('/api/drafts/generate', { messageId: message.id });
            if (res.outcome === 'created' || res.outcome === 'duplicate') {
              showFeedback(
                'success',
                res.outcome === 'created'
                  ? `Local draft ${res.bundle.draft.draftId} created (pending human review).`
                  : res.reason,
                el('button', {
                  className: 'btn btn-primary btn-sm',
                  type: 'button',
                  text: 'Review Draft',
                  on: {
                    click: () =>
                      setActiveView('drafts', { draftId: res.bundle.draft.draftId, draftStatus: 'all' }),
                  },
                }),
              );
            } else if (res.outcome === 'review_required') {
              showFeedback('warning', `No draft created (review required): ${(res.reasons || []).join(' ')}`);
            } else {
              showFeedback('error', `Draft generation failed: ${res.error || 'Unknown error'}`);
            }
            await refreshNavBadges();
            await renderCurrentView();
          } catch (err) {
            showFeedback('error', err.message);
          } finally {
            genBtn.disabled = false;
          }
        },
      },
    });
    actionButtons.push(genBtn);
  }

  // Message card
  const msgCard = el(
    'div',
    { className: 'card stack' },
    el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        {},
        el('h2', { className: 'card-title', text: message.subject }),
        el('p', { className: 'card-sub mono', text: `ID: ${message.id} • Thread: ${message.threadId} • Format: ${message.bodyFormat}` }),
      ),
      el('div', { className: 'row-wrap' }, ...actionButtons),
    ),
    securityWarnings.length > 0
      ? el(
          'div',
          { className: 'alert alert-error' },
          el('div', {
            text: `Security Warning — Prompt-injection signals detected (${securityWarnings.join(', ')}). Untrusted email text cannot authorize actions.`,
          }),
        )
      : null,
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'From' }),
      el('dd', { text: message.from }),
      el('dt', { text: 'To' }),
      el('dd', { text: message.to.join(', ') || '—' }),
      el('dt', { text: 'Received' }),
      el('dd', { className: 'mono', text: formatDate(message.receivedAt) }),
      el('dt', { text: 'Labels' }),
      el('dd', {}, el('div', { className: 'row-wrap' }, ...message.labels.map((l) => el('span', { className: 'badge', text: l })))),
      el('dt', { text: 'Attachments' }),
      el('dd', {
        text:
          message.attachments.length === 0
            ? 'None'
            : message.attachments.map((a) => `${a.filename} (${a.mimeType}, ${a.size} B — metadata only)`).join('; '),
      }),
    ),
    el('div', { className: 'body-box', text: message.body || '(empty normalized body)' }),
  );
  wrap.appendChild(msgCard);

  // AI & Policy recommendation panel
  const aiCard = el(
    'div',
    { className: 'card stack' },
    el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title', text: 'AI Recommendation & Deterministic Policy Preview' }),
      statusBadge(policyPreview.verdict),
    ),
    el('div', { className: 'alert alert-info' }, el('div', { text: advisoryNotice })),
  );

  if (intelligence.status === 'ok' || intelligence.status === 'needs_review') {
    const r = intelligence.result;
    aiCard.appendChild(
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Category / Intent' }),
        el('dd', { text: `${r.category} / ${r.intent}` }),
        el('dt', { text: 'Priority' }),
        el('dd', {}, statusBadge(r.priority), ' ', r.priorityReason),
        el('dt', { text: 'Summary' }),
        el('dd', { text: r.summary }),
        el('dt', { text: 'Suggested Action' }),
        el('dd', { text: `${r.suggestedNextAction} (confidence ${(r.confidence * 100).toFixed(0)}%, tier: ${intelligence.confidenceTier})` }),
        el('dt', { text: 'Missing Info' }),
        el('dd', { text: r.uncertainty.missingContext.join(' | ') || 'None noted' }),
        el('dt', { text: 'Policy Verdict' }),
        el('dd', { text: `${policyPreview.verdict.toUpperCase()} — ${policyPreview.reasons.join(' ')}` }),
      ),
    );
  } else {
    aiCard.appendChild(
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'AI Status' }),
        el('dd', {}, statusBadge(intelligence.status)),
        el('dt', { text: 'Review Reasons' }),
        el('dd', { text: intelligence.reviewReasons.join(' ') }),
        el('dt', { text: 'Policy Verdict' }),
        el('dd', { text: `${policyPreview.verdict.toUpperCase()} — ${policyPreview.reasons.join(' ')}` }),
      ),
    );
  }
  wrap.appendChild(aiCard);

  // Thread context (when thread has > 1 message)
  if (threadMessages.length > 1) {
    const threadCard = el(
      'div',
      { className: 'card stack' },
      el('h3', { className: 'card-title', text: `Thread Context (${threadMessages.length} messages in ${message.threadId})` }),
    );
    for (const tm of threadMessages) {
      threadCard.appendChild(
        el(
          'div',
          { className: 'version-card stack' },
          el(
            'div',
            { className: 'row-wrap' },
            el('strong', { text: tm.subject }),
            el('span', { className: 'mono', text: tm.id }),
            tm.id === message.id ? el('span', { className: 'badge badge-info', text: 'Current Message' }) : null,
          ),
          el('div', { className: 'card-sub', text: `From: ${tm.from} • ${formatDate(tm.receivedAt)}` }),
          el('div', { className: 'body-box', text: tm.body }),
        ),
      );
    }
    wrap.appendChild(threadCard);
  }

  clearNode(host);
  host.appendChild(wrap);
}

/* ============================================================================
 * VIEW 3: AI ANALYSIS
 * ========================================================================== */
async function renderAiAnalysis(container) {
  const params = new URLSearchParams();
  if (state.aiFilter.category !== 'all') params.set('category', state.aiFilter.category);
  if (state.aiFilter.priority !== 'all') params.set('priority', state.aiFilter.priority);
  if (state.aiFilter.reviewOnly) params.set('reviewOnly', 'true');

  const { items } = await apiGet(`/api/ai-analyses?${params.toString()}`);

  const root = el('div', { className: 'stack' });
  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el('div', {
        text: 'AI Analysis results are advisory recommendations from the offline mock provider. AI outputs never authorize actions, never bypass deterministic policy checks, and never send emails.',
      }),
    ),
  );

  const catSelect = el(
    'select',
    { className: 'select', attrs: { 'aria-label': 'Filter AI analyses by category' } },
    ...[
      ['all', 'All Categories'],
      ['work', 'Work'],
      ['sales', 'Sales'],
      ['customer_support', 'Customer Support'],
      ['finance', 'Finance'],
      ['personal', 'Personal'],
      ['marketing', 'Marketing'],
      ['notifications', 'Notifications'],
      ['other', 'Other'],
    ].map(([val, label]) => {
      const o = el('option', { value: val, text: label });
      if (state.aiFilter.category === val) o.selected = true;
      return o;
    }),
  );
  const prioSelect = el(
    'select',
    { className: 'select', attrs: { 'aria-label': 'Filter AI analyses by priority' } },
    ...[
      ['all', 'All Priorities'],
      ['critical', 'Critical'],
      ['high', 'High'],
      ['normal', 'Normal'],
      ['low', 'Low'],
    ].map(([val, label]) => {
      const o = el('option', { value: val, text: label });
      if (state.aiFilter.priority === val) o.selected = true;
      return o;
    }),
  );
  const reviewToggle = el('input', { type: 'checkbox' });
  reviewToggle.checked = state.aiFilter.reviewOnly;

  const updateFilter = () => {
    state.aiFilter = {
      category: catSelect.value,
      priority: prioSelect.value,
      reviewOnly: reviewToggle.checked,
    };
    void renderCurrentView();
  };
  catSelect.addEventListener('change', updateFilter);
  prioSelect.addEventListener('change', updateFilter);
  reviewToggle.addEventListener('change', updateFilter);

  root.appendChild(
    el(
      'div',
      { className: 'toolbar' },
      catSelect,
      prioSelect,
      el('label', { className: 'row-wrap' }, reviewToggle, el('span', { text: 'Review-required / warnings only' })),
      el('span', { className: 'badge', text: `${items.length} analyzed message(s)` }),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'No AI analyses match the current filters' }),
        el('p', { text: 'Adjust category, priority, or review-required filters to view results.' }),
      ),
    );
  } else {
    const tbody = el('tbody');
    for (const item of items) {
      const o = item.outcome;
      const hasResult = o.status === 'ok' || o.status === 'needs_review';
      const conf = hasResult ? o.result.confidence : 0;
      const confBar = el(
        'div',
        {},
        el('progress', {
          className: 'confidence-meter',
          attrs: { max: 100, value: Math.round(conf * 100), 'aria-label': `Confidence ${Math.round(conf * 100)} percent` },
        }),
        el('span', { className: 'mono', text: hasResult ? `${Math.round(conf * 100)}%` : 'N/A' }),
      );

      const flags = [];
      if (o.reviewRequired) flags.push(el('span', { className: 'badge badge-pending', text: 'Review Required' }));
      if (item.securityWarnings.length > 0) {
        flags.push(el('span', { className: 'badge badge-rejected', text: `Security: ${item.securityWarnings.join(', ')}` }));
      }
      if (hasResult && o.result.uncertainty.missingContext.length > 0) {
        flags.push(el('div', { className: 'card-sub', text: `Missing: ${o.result.uncertainty.missingContext.join('; ')}` }));
      }

      tbody.appendChild(
        el(
          'tr',
          {},
          el(
            'td',
            {},
            el('div', { text: item.subject }),
            el('div', { className: 'card-sub mono', text: `${item.messageId} • ${item.from}` }),
          ),
          el('td', {}, el('span', { className: 'badge', text: hasResult ? o.result.category : 'other' })),
          el('td', {}, statusBadge(hasResult ? o.result.priority : o.status === 'rejected_security' ? 'high' : 'normal')),
          el('td', { text: hasResult ? o.result.intent : o.status }),
          el('td', { text: hasResult ? o.result.summary : o.reviewReasons.join(' ') }),
          el('td', {}, el('span', { className: 'badge', text: hasResult ? o.result.suggestedNextAction : 'review_required' })),
          el('td', {}, confBar),
          el('td', {}, el('div', { className: 'stack' }, ...flags)),
          el(
            'td',
            {},
            el('button', {
              className: 'btn btn-secondary btn-sm',
              type: 'button',
              text: 'Inspect',
              on: { click: () => setActiveView('inbox', { messageId: item.messageId }) },
            }),
          ),
        ),
      );
    }

    root.appendChild(
      el(
        'div',
        { className: 'card' },
        el(
          'div',
          { className: 'table-wrap' },
          el(
            'table',
            {},
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                el('th', { text: 'Message' }),
                el('th', { text: 'Category' }),
                el('th', { text: 'Priority' }),
                el('th', { text: 'Intent' }),
                el('th', { text: 'Summary' }),
                el('th', { text: 'Recommended Action' }),
                el('th', { text: 'Confidence' }),
                el('th', { text: 'Warnings & Missing Info' }),
                el('th', { text: 'Open' }),
              ),
            ),
            tbody,
          ),
        ),
      ),
    );
  }

  clearNode(container);
  container.appendChild(root);
}

/* ============================================================================
 * VIEW 4: DRAFT REVIEW (CORE HUMAN-IN-THE-LOOP WORKSPACE)
 * ========================================================================== */
async function renderDrafts(container) {
  const statusQuery = state.draftStatusFilter === 'all' ? '' : `?status=${encodeURIComponent(state.draftStatusFilter)}`;
  const { items } = await apiGet(`/api/drafts${statusQuery}`);

  const root = el('div', { className: 'stack' });

  const filterButtons = [
    ['pending_review', 'Pending Review'],
    ['all', 'All Drafts'],
    ['approved', 'Approved'],
    ['rejected', 'Rejected'],
    ['revision_requested', 'Revision Requested'],
  ].map(([val, label]) =>
    el('button', {
      type: 'button',
      className: `btn btn-sm ${state.draftStatusFilter === val ? 'btn-primary' : 'btn-secondary'}`,
      text: label,
      on: {
        click: () => {
          state.draftStatusFilter = val;
          state.selectedDraftId = null;
          void renderCurrentView();
        },
      },
    }),
  );

  const generateAllBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
    text: 'Generate Drafts for Mock Inbox',
    on: {
      click: async () => {
        generateAllBtn.disabled = true;
        try {
          const summary = await apiPost('/api/drafts/generate-inbox', {});
          showFeedback(
            'success',
            `Generated ${summary.created} new draft(s) (${summary.duplicates} already existed, ${summary.reviewRequired} skipped/blocked for review).`,
          );
          await refreshNavBadges();
          await renderCurrentView();
        } catch (err) {
          showFeedback('error', err.message);
        } finally {
          generateAllBtn.disabled = false;
        }
      },
    },
  });

  root.appendChild(el('div', { className: 'toolbar' }, ...filterButtons, generateAllBtn));

  if (items.length === 0) {
    root.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', {
          text:
            state.draftStatusFilter === 'pending_review'
              ? 'No drafts pending human review'
              : 'No local drafts in this filter',
        }),
        el('p', {
          text: 'Generate local drafts from the mock Gmail inbox or switch filters to inspect approved/rejected drafts.',
        }),
        el(
          'div',
          { className: 'row-wrap row-center' },
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: 'Generate Drafts for Mock Inbox',
            on: { click: () => generateAllBtn.click() },
          }),
          state.draftStatusFilter !== 'all'
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                text: 'Show All Drafts',
                on: {
                  click: () => {
                    state.draftStatusFilter = 'all';
                    void renderCurrentView();
                  },
                },
              })
            : null,
        ),
      ),
    );
    clearNode(container);
    container.appendChild(root);
    return;
  }

  if (!state.selectedDraftId || !items.some((d) => d.draftId === state.selectedDraftId)) {
    state.selectedDraftId = items[0].draftId;
  }

  const listPanel = el('div', { className: 'list-panel', attrs: { role: 'list' } });
  for (const d of items) {
    const isSelected = d.draftId === state.selectedDraftId;
    listPanel.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: `list-item${isSelected ? ' selected' : ''}`,
          on: {
            click: () => {
              state.selectedDraftId = d.draftId;
              void renderCurrentView();
            },
          },
        },
        el(
          'div',
          { className: 'list-item-meta' },
          el('span', { className: 'mono', text: d.sourceEmailId }),
          el('span', { className: 'mono', text: `v${d.currentVersion}` }),
        ),
        el('div', { className: 'list-item-subject', text: d.sourceSubjectRedacted }),
        el('div', { className: 'card-sub', text: `From: ${d.sourceSenderRedacted}` }),
        el(
          'div',
          { className: 'row-wrap' },
          statusBadge(d.status),
          d.approvedVersion ? el('span', { className: 'badge badge-approved', text: `Approved v${d.approvedVersion}` }) : null,
          d.hasBlockingWarning ? el('span', { className: 'badge badge-rejected', text: 'Warning' }) : null,
        ),
      ),
    );
  }

  const workspaceHost = el('div', { className: 'stack' }, el('div', { className: 'loading-card', text: 'Loading draft workspace…' }));
  root.appendChild(el('div', { className: 'split-grid' }, listPanel, workspaceHost));

  clearNode(container);
  container.appendChild(root);

  const detail = await apiGet(`/api/drafts/${encodeURIComponent(state.selectedDraftId)}`);
  renderDraftWorkspace(workspaceHost, detail);
}

function openApprovalModal({ draft, version, actor, onConfirm }) {
  const modal = document.getElementById('approval-modal');
  const body = document.getElementById('approval-modal-body');
  const confirmBtn = document.getElementById('modal-confirm-btn');

  clearNode(body);
  confirmBtn.disabled = true;

  const checkbox = el('input', { type: 'checkbox', id: 'approval-exact-confirm' });
  checkbox.addEventListener('change', () => {
    confirmBtn.disabled = !checkbox.checked;
  });

  body.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el('div', {
        text: 'Approving records an immutable local SQLite decision on this exact version. No email will be sent and no Gmail draft will be created.',
      }),
    ),
  );

  body.appendChild(
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Draft ID' }),
      el('dd', { className: 'mono', text: draft.draftId }),
      el('dt', { text: 'Version' }),
      el('dd', { className: 'mono', text: `v${version.versionNumber} (lock ${draft.lockVersion})` }),
      el('dt', { text: 'Reviewer' }),
      el('dd', { text: actor }),
      el('dt', { text: 'Recipient' }),
      el('dd', { text: version.recipient }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: version.subject }),
      el('dt', { text: 'Content Hash' }),
      el('dd', { className: 'mono', text: version.contentHash }),
    ),
  );

  body.appendChild(
    el(
      'label',
      { className: 'confirm-check' },
      checkbox,
      el('span', {
        text: `I confirm I have reviewed the exact displayed draft v${version.versionNumber} (hash ${version.contentHash.slice(0, 12)}…) and explicitly approve it locally.`,
      }),
    ),
  );

  state.pendingModalAction = onConfirm;
  modal.classList.remove('hidden');
  checkbox.focus();
}

function closeApprovalModal() {
  const modal = document.getElementById('approval-modal');
  modal.classList.add('hidden');
  state.pendingModalAction = null;
}

function renderDraftWorkspace(host, detail) {
  const { bundle, sourceEmail, threadContext, localOnlyNotice } = detail;
  const { draft, currentVersion: v, versions, decisions } = bundle;

  const wrap = el('div', { className: 'stack' });

  // Header summary card
  wrap.appendChild(
    el(
      'div',
      { className: 'card stack' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          {},
          el('h2', { className: 'card-title', text: `${v.subject}` }),
          el('p', {
            className: 'card-sub mono',
            text: `Draft ${draft.draftId} • v${v.versionNumber} • Lock ${draft.lockVersion} • Source ${draft.sourceEmailId}`,
          }),
        ),
        el(
          'div',
          { className: 'row-wrap' },
          statusBadge(draft.status),
          el('span', {
            className: `badge ${v.validationPassed ? 'badge-approved' : 'badge-rejected'}`,
            text: v.validationPassed ? 'Validation Passed' : 'Validation Failed',
          }),
          el('span', { className: 'badge', text: `Confidence ${(v.confidence * 100).toFixed(0)}%` }),
        ),
      ),
      el('div', { className: 'alert alert-info' }, el('div', { text: localOnlyNotice })),
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Version Hash (SHA-256)' }),
        el('dd', { className: 'mono', text: v.contentHash }),
        el('dt', { text: 'Provider' }),
        el('dd', { text: `${v.providerName} [${v.providerMode.toUpperCase()}]` }),
        el('dt', { text: 'Explanation' }),
        el('dd', { text: v.explanation }),
        v.revisionInstruction ? el('dt', { text: 'Revision Basis' }) : null,
        v.revisionInstruction ? el('dd', { text: v.revisionInstruction }) : null,
      ),
    ),
  );

  // Side-by-side Source Email vs Proposed Draft
  const sourceCard = el(
    'div',
    { className: 'card stack' },
    el('h3', { className: 'card-title', text: 'Source Email (Untrusted Input)' }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Email ID' }),
      el('dd', { className: 'mono', text: draft.sourceEmailId }),
      el('dt', { text: 'From' }),
      el('dd', { text: sourceEmail ? sourceEmail.from : draft.sourceSenderRedacted }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: sourceEmail ? sourceEmail.subject : draft.sourceSubjectRedacted }),
      sourceEmail?.receivedAt ? el('dt', { text: 'Received' }) : null,
      sourceEmail?.receivedAt ? el('dd', { className: 'mono', text: formatDate(sourceEmail.receivedAt) }) : null,
    ),
    el('div', {
      className: 'body-box',
      text: sourceEmail ? sourceEmail.body : '(Source email body is not cached in SQLite; open from mock inbox fixtures.)',
    }),
  );

  if (threadContext.length > 0) {
    sourceCard.appendChild(el('strong', { text: `Prior Thread Context (${threadContext.length})` }));
    for (const msg of threadContext) {
      sourceCard.appendChild(
        el(
          'div',
          { className: 'version-card' },
          el('div', { className: 'card-sub', text: `${msg.from} • ${msg.subject}` }),
          el('div', { text: msg.body }),
        ),
      );
    }
  }

  const draftCard = el(
    'div',
    { className: 'card stack' },
    el('h3', { className: 'card-title', text: `Proposed Response (v${v.versionNumber})` }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Recipient (To)' }),
      el('dd', { className: 'mono', text: v.recipient }),
      el('dt', { text: 'Subject' }),
      el('dd', { text: v.subject }),
    ),
    el('div', { className: 'body-box', id: 'draft-review-body', text: v.body }),
    v.missingInformation.length > 0
      ? el(
          'div',
          { className: 'alert alert-warning' },
          el(
            'div',
            {},
            el('strong', { text: 'Missing Information to Verify: ' }),
            v.missingInformation.join(' • '),
          ),
        )
      : null,
    v.securityWarnings.length > 0
      ? el(
          'div',
          { className: 'alert alert-error' },
          el('div', { text: `Blocking Security Warnings: ${v.securityWarnings.join(', ')}` }),
        )
      : null,
  );

  wrap.appendChild(el('div', { className: 'review-two-col' }, sourceCard, draftCard));

  // Explicit Human Review Controls
  const canApproveOrReject = draft.status === 'pending_review';
  const canRequestRevision = draft.status === 'pending_review' || draft.status === 'approved';
  const canGenerateRevision = draft.status === 'revision_requested';

  const controlsCard = el(
    'div',
    { className: 'card stack' },
    el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title', text: 'Explicit Human Decision' }),
      el('span', { className: 'card-sub', text: 'Server revalidates actor, lifecycle state, lock version, and SHA-256 content hash.' }),
    ),
  );

  const actorInput = el('input', {
    className: 'input',
    id: 'reviewer-actor-input',
    type: 'text',
    value: state.reviewerActor,
    placeholder: 'Enter human reviewer name (e.g. sufyan.reviewer)',
    attrs: { 'aria-label': 'Human reviewer identifier', autocomplete: 'off' },
    on: {
      input: (e) => {
        state.reviewerActor = e.target.value;
      },
    },
  });

  if (canApproveOrReject || canRequestRevision) {
    controlsCard.appendChild(
      el(
        'div',
        { className: 'field' },
        el('label', { attrs: { for: 'reviewer-actor-input' }, text: 'Human Reviewer Identifier (required; AI/system names rejected)' }),
        actorInput,
      ),
    );
  }

  const actionGrid = el('div', { className: 'action-grid' });

  if (canApproveOrReject) {
    const approveBtn = el('button', {
      type: 'button',
      className: 'btn btn-approve',
      id: 'draft-approve-btn',
      text: `Approve Exact v${v.versionNumber}`,
      on: {
        click: () => {
          const actor = actorInput.value.trim();
          if (actor.length < 2) {
            showFeedback('error', 'Please enter a valid human reviewer name (at least 2 characters) before approving.');
            actorInput.focus();
            return;
          }
          openApprovalModal({
            draft,
            version: v,
            actor,
            onConfirm: async () => {
              try {
                const res = await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/approve`, {
                  versionNumber: v.versionNumber,
                  expectedContentHash: v.contentHash,
                  expectedLockVersion: draft.lockVersion,
                  actor,
                  confirmedExactVersion: true,
                });
                closeApprovalModal();
                showFeedback(
                  'success',
                  `Approved ${draft.draftId} v${res.decision.versionNumber} locally by ${res.decision.actor}. No email was sent.`,
                );
                await refreshNavBadges();
                await renderCurrentView();
              } catch (err) {
                closeApprovalModal();
                showFeedback(
                  'error',
                  `Approval blocked [${err.code}]: ${err.message}`,
                  err.status === 409
                    ? el('button', {
                        type: 'button',
                        className: 'btn btn-secondary btn-sm',
                        text: 'Reload Latest Draft',
                        on: { click: () => void renderCurrentView() },
                      })
                    : null,
                );
              }
            },
          });
        },
      },
    });

    actionGrid.appendChild(
      el(
        'div',
        { className: 'action-box' },
        el('h4', { text: 'Approve Locally' }),
        el('div', {
          className: 'card-sub',
          text: 'Opens an explicit confirmation modal binding your approval to this exact SHA-256 content hash.',
        }),
        approveBtn,
      ),
    );

    const rejectReasonInput = el('textarea', {
      className: 'textarea',
      id: 'draft-reject-reason',
      placeholder: 'Optional rejection reason for audit history…',
      attrs: { 'aria-label': 'Rejection reason' },
    });
    const rejectBtn = el('button', {
      type: 'button',
      className: 'btn btn-reject',
      id: 'draft-reject-btn',
      text: `Reject v${v.versionNumber}`,
      on: {
        click: async () => {
          const actor = actorInput.value.trim();
          if (actor.length < 2) {
            showFeedback('error', 'Please enter your human reviewer name before rejecting.');
            actorInput.focus();
            return;
          }
          rejectBtn.disabled = true;
          try {
            const payload = {
              versionNumber: v.versionNumber,
              expectedLockVersion: draft.lockVersion,
              actor,
              ...(rejectReasonInput.value.trim() ? { reason: rejectReasonInput.value.trim() } : {}),
            };
            await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/reject`, payload);
            showFeedback('warning', `Rejected ${draft.draftId} v${v.versionNumber} by ${actor}.`);
            await refreshNavBadges();
            await renderCurrentView();
          } catch (err) {
            showFeedback('error', `Rejection failed [${err.code}]: ${err.message}`);
          } finally {
            rejectBtn.disabled = false;
          }
        },
      },
    });

    actionGrid.appendChild(
      el(
        'div',
        { className: 'action-box' },
        el('h4', { text: 'Reject Draft' }),
        rejectReasonInput,
        rejectBtn,
      ),
    );
  }

  if (canRequestRevision) {
    const revInstrInput = el('textarea', {
      className: 'textarea',
      id: 'draft-revision-instructions',
      placeholder: 'e.g. Make it shorter and ask for two preferred time slots with their time zone.',
      attrs: { 'aria-label': 'Revision instructions' },
    });
    const revBtn = el('button', {
      type: 'button',
      className: 'btn btn-revise',
      id: 'draft-revise-btn',
      text:
        draft.status === 'approved'
          ? `Create New Revised Version (v${v.versionNumber + 1})`
          : `Request Revision & Generate v${v.versionNumber + 1}`,
      on: {
        click: async () => {
          const actor = actorInput.value.trim();
          const instructions = revInstrInput.value.trim();
          if (actor.length < 2) {
            showFeedback('error', 'Please enter your human reviewer name before requesting a revision.');
            actorInput.focus();
            return;
          }
          if (instructions.length < 3) {
            showFeedback('error', 'Revision instructions must be at least 3 characters.');
            revInstrInput.focus();
            return;
          }
          revBtn.disabled = true;
          try {
            const res = await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/revise`, {
              versionNumber: v.versionNumber,
              expectedLockVersion: draft.lockVersion,
              actor,
              instructions,
              generateNow: true,
            });
            const nextVer = res.generated?.outcome === 'created' ? res.generated.bundle.currentVersion.versionNumber : null;
            showFeedback(
              'success',
              nextVer
                ? `Generated new draft version v${nextVer} (pending fresh human approval). Previous v${v.versionNumber} preserved intact.`
                : 'Revision requested. Please check review status.',
            );
            await refreshNavBadges();
            await renderCurrentView();
          } catch (err) {
            showFeedback('error', `Revision blocked [${err.code}]: ${err.message}`);
          } finally {
            revBtn.disabled = false;
          }
        },
      },
    });

    actionGrid.appendChild(
      el(
        'div',
        { className: 'action-box' },
        el('h4', { text: 'Request Controlled Revision' }),
        el('div', {
          className: 'card-sub',
          text:
            draft.status === 'approved'
              ? 'Approved v' + v.versionNumber + ' stays immutable; generates a new version requiring fresh approval.'
              : 'Preserves current version intact and generates a new pending-review version.',
        }),
        revInstrInput,
        revBtn,
      ),
    );
  }

  if (canGenerateRevision) {
    const genRevBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      text: `Generate Pending Revision v${v.versionNumber + 1}`,
      on: {
        click: async () => {
          genRevBtn.disabled = true;
          try {
            await apiPost(`/api/drafts/${encodeURIComponent(draft.draftId)}/generate-revision`, {});
            showFeedback('success', `Generated v${v.versionNumber + 1} for fresh human review.`);
            await refreshNavBadges();
            await renderCurrentView();
          } catch (err) {
            showFeedback('error', err.message);
          } finally {
            genRevBtn.disabled = false;
          }
        },
      },
    });
    actionGrid.appendChild(
      el(
        'div',
        { className: 'action-box' },
        el('h4', { text: 'Revision Pending Generation' }),
        el('div', { className: 'card-sub', text: 'A revision request is recorded for this draft.' }),
        genRevBtn,
      ),
    );
  }

  if (!canApproveOrReject && !canRequestRevision && !canGenerateRevision) {
    controlsCard.appendChild(
      el('div', {
        className: 'alert alert-warning',
        text: `Draft is in terminal status "${draft.status}" and cannot be approved or modified.`,
      }),
    );
  } else {
    controlsCard.appendChild(actionGrid);
  }
  wrap.appendChild(controlsCard);

  // Version History (proving prior versions remain preserved)
  const verCard = el(
    'div',
    { className: 'card stack' },
    el('h3', { className: 'card-title', text: `Version History (${versions.length} version${versions.length === 1 ? '' : 's'} preserved)` }),
  );
  for (const ver of [...versions].reverse()) {
    verCard.appendChild(
      el(
        'div',
        { className: 'version-card stack' },
        el(
          'div',
          { className: 'row-wrap' },
          el('strong', { className: 'mono', text: `v${ver.versionNumber}` }),
          statusBadge(ver.status),
          el('span', { className: 'mono card-sub', text: `hash ${ver.contentHash.slice(0, 16)}…` }),
          el('span', { className: 'card-sub', text: formatDate(ver.createdAt) }),
        ),
        ver.revisionInstruction
          ? el('div', { className: 'card-sub', text: `Revision note: ${ver.revisionInstruction}` })
          : null,
        el('div', { className: 'card-sub', text: ver.explanation }),
        el('div', { className: 'body-box', text: ver.body }),
      ),
    );
  }
  wrap.appendChild(verCard);

  // Decision History for this draft
  const decCard = el(
    'div',
    { className: 'card stack' },
    el('h3', { className: 'card-title', text: `Draft Decision History (${decisions.length})` }),
  );
  if (decisions.length === 0) {
    decCard.appendChild(el('p', { className: 'card-sub', text: 'No human decisions recorded yet for this draft.' }));
  } else {
    const tbody = el('tbody');
    for (const d of decisions) {
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { className: 'mono', text: `v${d.versionNumber}` }),
          el('td', {}, statusBadge(d.decision)),
          el('td', { text: d.actor }),
          el('td', { className: 'mono', text: formatDate(d.decidedAt) }),
          el('td', { text: d.reason || '—' }),
        ),
      );
    }
    decCard.appendChild(
      el(
        'div',
        { className: 'table-wrap' },
        el(
          'table',
          {},
          el(
            'thead',
            {},
            el('tr', {}, el('th', { text: 'Version' }), el('th', { text: 'Decision' }), el('th', { text: 'Human Actor' }), el('th', { text: 'Timestamp' }), el('th', { text: 'Reason / Instructions' })),
          ),
          tbody,
        ),
      ),
    );
  }
  wrap.appendChild(decCard);

  clearNode(host);
  host.appendChild(wrap);
}

/* ============================================================================
 * VIEW 5: APPROVAL HISTORY (READ-ONLY IMMUTABLE DECISIONS)
 * ========================================================================== */
async function renderApprovals(container) {
  const { items } = await apiGet('/api/approvals?limit=200');
  const root = el('div', { className: 'stack' });

  root.appendChild(
    el(
      'div',
      { className: 'alert alert-info' },
      el('div', {
        text: 'Historical human decisions are read-only and immutable in SQLite. Decisions cannot be edited or deleted through the dashboard.',
      }),
    ),
  );

  if (items.length === 0) {
    root.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'No approval decisions recorded yet' }),
        el('p', { text: 'Review a pending draft to record an explicit approval, rejection, or revision request.' }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: 'Open Draft Review',
          on: { click: () => setActiveView('drafts', { draftStatus: 'pending_review' }) },
        }),
      ),
    );
  } else {
    const tbody = el('tbody');
    for (const d of items) {
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { className: 'mono', text: d.draftId }),
          el(
            'td',
            {},
            el('div', { className: 'mono', text: d.sourceEmailId }),
            el('div', { className: 'card-sub', text: d.sourceSubjectRedacted }),
          ),
          el('td', { className: 'mono', text: `v${d.versionNumber} / v${d.currentVersion}` }),
          el('td', {}, statusBadge(d.decision)),
          el('td', { text: d.actor }),
          el('td', { className: 'mono', text: formatDate(d.decidedAt) }),
          el('td', { text: d.reason || '—' }),
          el(
            'td',
            {},
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              text: 'Inspect',
              on: { click: () => setActiveView('drafts', { draftId: d.draftId, draftStatus: 'all' }) },
            }),
          ),
        ),
      );
    }

    root.appendChild(
      el(
        'div',
        { className: 'card' },
        el(
          'div',
          { className: 'table-wrap' },
          el(
            'table',
            {},
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                el('th', { text: 'Draft ID' }),
                el('th', { text: 'Source Message' }),
                el('th', { text: 'Version' }),
                el('th', { text: 'Decision' }),
                el('th', { text: 'Human Actor' }),
                el('th', { text: 'Timestamp' }),
                el('th', { text: 'Reason / Revision Note' }),
                el('th', { text: 'History' }),
              ),
            ),
            tbody,
          ),
        ),
      ),
    );
  }

  clearNode(container);
  container.appendChild(root);
}

/* ============================================================================
 * VIEW 6: AUDIT LOGS (SANITIZED METADATA ONLY)
 * ========================================================================== */
async function renderAuditLogs(container) {
  const params = new URLSearchParams({ scope: state.auditFilter.scope, limit: '200' });
  if (state.auditFilter.eventType !== 'all') params.set('eventType', state.auditFilter.eventType);

  const { items } = await apiGet(`/api/audit-logs?${params.toString()}`);
  const root = el('div', { className: 'stack' });

  const scopeButtons = [
    ['all', 'All Events'],
    ['draft', 'Draft Lifecycle'],
    ['approval', 'Approvals & Rejections'],
    ['ai', 'AI Analysis'],
    ['mailbox', 'Mailbox / Sync'],
    ['policy', 'Policy Decisions'],
    ['errors', 'Errors & Blocks'],
  ].map(([val, label]) =>
    el('button', {
      type: 'button',
      className: `btn btn-sm ${state.auditFilter.scope === val ? 'btn-primary' : 'btn-secondary'}`,
      text: label,
      on: {
        click: () => {
          state.auditFilter.scope = val;
          void renderCurrentView();
        },
      },
    }),
  );

  root.appendChild(el('div', { className: 'toolbar' }, ...scopeButtons, el('span', { className: 'badge', text: `${items.length} event(s)` })));

  if (items.length === 0) {
    root.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'No audit events match this filter' }),
        el('p', { text: 'Run an inbox sync or draft review action to generate sanitized SQLite audit events.' }),
      ),
    );
  } else {
    const tbody = el('tbody');
    for (const ev of items) {
      tbody.appendChild(
        el(
          'tr',
          {},
          el('td', { className: 'mono', text: `#${ev.id}` }),
          el('td', { className: 'mono', text: formatDate(ev.timestamp) }),
          el('td', {}, el('span', { className: 'badge', text: ev.eventType })),
          el('td', {}, statusBadge(ev.outcome || 'recorded')),
          el('td', { className: 'mono', text: ev.emailId }),
          el('td', { className: 'mono', text: JSON.stringify(ev.details) }),
        ),
      );
    }

    root.appendChild(
      el(
        'div',
        { className: 'card' },
        el(
          'div',
          { className: 'table-wrap' },
          el(
            'table',
            {},
            el(
              'thead',
              {},
              el(
                'tr',
                {},
                el('th', { text: 'ID' }),
                el('th', { text: 'Timestamp' }),
                el('th', { text: 'Event Type' }),
                el('th', { text: 'Outcome' }),
                el('th', { text: 'Email / Scope' }),
                el('th', { text: 'Sanitized Metadata' }),
              ),
            ),
            tbody,
          ),
        ),
      ),
    );
  }

  clearNode(container);
  container.appendChild(root);
}

/* ============================================================================
 * VIEW 7: LOCAL SETTINGS & STATUS (READ-ONLY)
 * ========================================================================== */
async function renderSettings(container) {
  const s = await apiGet('/api/settings');
  const root = el('div', { className: 'stack' });

  root.appendChild(
    el(
      'div',
      { className: 'alert alert-warning' },
      el('div', { text: s.statusNotice }),
    ),
  );

  root.appendChild(
    el(
      'div',
      { className: 'card stack' },
      el('h2', { className: 'card-title', text: 'Runtime & Security Posture (Read-Only)' }),
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Application' }),
        el('dd', { text: `${s.appName} v${s.appVersion}` }),
        el('dt', { text: 'Node.js Runtime' }),
        el('dd', { className: 'mono', text: s.nodeVersion }),
        el('dt', { text: 'Bind Interface' }),
        el('dd', { className: 'mono', text: `${s.bindHost} (localhost-only — remote interfaces refused)` }),
        el('dt', { text: 'Gmail Provider' }),
        el('dd', { text: `${s.gmailProviderName} (${s.gmailProviderMode.toUpperCase()}, readOnly=${s.gmailReadOnly})` }),
        el('dt', { text: 'AI Provider' }),
        el('dd', { text: `${s.aiProviderName} (${s.aiProviderMode.toUpperCase()})` }),
        el('dt', { text: 'Simulation Status' }),
        el('dd', {}, el('span', { className: 'badge badge-pending', text: 'SIMULATION ONLY — NO EMAIL SENDING' })),
        el('dt', { text: 'Database Location' }),
        el('dd', { className: 'mono', text: s.databaseLocationDisplay }),
        el('dt', { text: 'Gmail OAuth Status' }),
        el('dd', {
          text: `${s.oauthStatus.state.toUpperCase()} — ${s.oauthStatus.message} (readOnlyOnly=${s.oauthStatus.readOnlyOnly})`,
        }),
        el('dt', { text: 'Real Integrations' }),
        el('dd', { text: 'Not connected. Credential configuration is intentionally disabled in Phase 6.' }),
      ),
    ),
  );

  clearNode(container);
  container.appendChild(root);
}

/* ============================================================================
 * ROUTER & BOOTSTRAP
 * ========================================================================== */
async function renderCurrentView() {
  const main = document.getElementById('main-content');
  clearNode(main);
  main.appendChild(el('div', { className: 'loading-card', text: 'Loading…' }));

  try {
    if (state.view === 'overview') await renderOverview(main);
    else if (state.view === 'inbox') await renderInbox(main);
    else if (state.view === 'ai') await renderAiAnalysis(main);
    else if (state.view === 'drafts') await renderDrafts(main);
    else if (state.view === 'approvals') await renderApprovals(main);
    else if (state.view === 'audit') await renderAuditLogs(main);
    else if (state.view === 'settings') await renderSettings(main);
    await refreshNavBadges();
  } catch (err) {
    clearNode(main);
    main.appendChild(
      el(
        'div',
        { className: 'empty-state' },
        el('h3', { text: 'Unable to load view' }),
        el('p', { text: err instanceof Error ? err.message : String(err) }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          text: 'Retry',
          on: { click: () => void renderCurrentView() },
        }),
      ),
    );
  }
}

function init() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      clearFeedback();
      setActiveView(btn.dataset.view);
    });
  });

  document.getElementById('global-refresh-btn').addEventListener('click', () => {
    void renderCurrentView();
  });

  // Mobile sidebar controls
  const sidebar = document.getElementById('sidebar');
  const openBtn = document.getElementById('mobile-nav-open');
  const closeBtn = document.getElementById('mobile-nav-close');
  openBtn.addEventListener('click', () => {
    sidebar.classList.add('open');
    openBtn.setAttribute('aria-expanded', 'true');
  });
  closeBtn.addEventListener('click', () => {
    sidebar.classList.remove('open');
    openBtn.setAttribute('aria-expanded', 'false');
  });

  // Approval confirmation modal wiring
  document.getElementById('modal-close-btn').addEventListener('click', closeApprovalModal);
  document.getElementById('modal-cancel-btn').addEventListener('click', closeApprovalModal);
  document.getElementById('modal-confirm-btn').addEventListener('click', () => {
    if (typeof state.pendingModalAction === 'function') {
      void state.pendingModalAction();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeApprovalModal();
  });

  void renderCurrentView();
}

init();
