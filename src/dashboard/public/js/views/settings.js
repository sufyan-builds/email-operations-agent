/**
 * Settings view — Theme preferences (Light / Dark / System), locally saved reviewer name,
 * truthful simulated provider status, and local safety posture.
 *
 * Strictly NO credential-entry forms and NO exposed environment variables or secrets.
 */
import { apiGet } from '../api.js';
import { badge, showFeedback } from '../components.js';
import { validateReviewerNameClient } from '../copy.js';
import { clearNode, el } from '../dom.js';
import { saveReviewerName, state } from '../state.js';
import {
  getResolvedTheme,
  getThemePreference,
  onThemeChange,
  setThemePreference,
} from '../theme.js';

let activeThemeUnsub = null;

export async function renderSettings(container) {
  if (activeThemeUnsub) {
    activeThemeUnsub();
    activeThemeUnsub = null;
  }

  const data = await apiGet('/api/settings');
  clearNode(container);

  const root = el('div', { className: 'stack' });

  // Truthful offline / simulated status notice driven by backend response
  root.appendChild(
    el(
      'div',
      { className: data.realIntegrationsConnected ? 'alert alert-info' : 'alert alert-warning' },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', {
          text: data.realIntegrationsConnected
            ? 'Live provider connected under safety guards'
            : 'Offline local simulation mode — real integrations are not connected',
        }),
        el('span', { text: data.statusNotice }),
      ),
    ),
  );

  const grid = el('div', { className: 'settings-grid' });

  // 1. Appearance (Light / Dark / System)
  const themeCard = el('section', { className: 'card stack-sm' });
  const themeHint = el('p', { className: 'card-sub' });
  const themeBtns = new Map();

  const updateThemeUi = () => {
    const pref = getThemePreference();
    const resolved = getResolvedTheme();
    for (const [mode, btn] of themeBtns.entries()) {
      const active = pref === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    themeHint.textContent =
      pref === 'system'
        ? `Following your operating system preference (currently ${resolved}). Saved automatically in this browser.`
        : `Using ${pref} theme. Saved automatically across reloads.`;
  };

  const themeGroup = el(
    'div',
    { className: 'segmented', attrs: { role: 'group', 'aria-label': 'Color theme preference' } },
    ...[
      { key: 'light', label: 'Light' },
      { key: 'dark', label: 'Dark' },
      { key: 'system', label: 'System' },
    ].map((opt) => {
      const btn = el('button', {
        type: 'button',
        className: 'seg-btn',
        text: opt.label,
        attrs: { 'data-theme-choice': opt.key },
        on: {
          click: () => {
            setThemePreference(opt.key);
            updateThemeUi();
          },
        },
      });
      themeBtns.set(opt.key, btn);
      return btn;
    }),
  );

  themeCard.appendChild(el('h3', { className: 'card-title', text: 'Appearance' }));
  themeCard.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Choose how Hazel looks on this device. Light and dark modes share semantic high-contrast surfaces.',
    }),
  );
  themeCard.appendChild(themeGroup);
  themeCard.appendChild(themeHint);
  updateThemeUi();

  activeThemeUnsub = onThemeChange(() => {
    if (document.body.contains(themeCard)) {
      updateThemeUi();
    } else if (activeThemeUnsub) {
      activeThemeUnsub();
      activeThemeUnsub = null;
    }
  });
  grid.appendChild(themeCard);

  // 2. Local Reviewer Identity
  const reviewerCard = el('section', { className: 'card stack-sm' });
  const reviewerInput = el('input', {
    id: 'settings-reviewer-input',
    type: 'text',
    className: 'input',
    placeholder: 'e.g. Sufyan',
    value: state.reviewerName,
    attrs: { 'aria-label': 'Default human reviewer name' },
  });
  const reviewerErr = el('div', { className: 'alert alert-error hidden', attrs: { role: 'alert' } });

  reviewerCard.appendChild(el('h3', { className: 'card-title', text: 'Reviewer Identity' }));
  reviewerCard.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Remember your display name locally so you don’t have to retype it on every draft approval. Re-validated on the server for every decision.',
    }),
  );
  reviewerCard.appendChild(
    el(
      'div',
      { className: 'field' },
      el('label', { attrs: { for: 'settings-reviewer-input' }, text: 'Display name for local approval records' }),
      reviewerInput,
    ),
  );
  reviewerCard.appendChild(reviewerErr);
  reviewerCard.appendChild(
    el(
      'div',
      { className: 'row-wrap' },
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        text: 'Save Reviewer Name',
        on: {
          click: () => {
            const v = validateReviewerNameClient(reviewerInput.value);
            if (!v.ok) {
              reviewerErr.textContent = v.error;
              reviewerErr.classList.remove('hidden');
              reviewerInput.focus();
              return;
            }
            reviewerErr.classList.add('hidden');
            reviewerErr.textContent = '';
            saveReviewerName(v.value);
            showFeedback('success', `Saved "${v.value}" locally as your default reviewer name.`);
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Clear',
        on: {
          click: () => {
            reviewerInput.value = '';
            reviewerErr.classList.add('hidden');
            reviewerErr.textContent = '';
            saveReviewerName('');
            showFeedback('info', 'Cleared saved reviewer name from this browser.');
          },
        },
      }),
    ),
  );
  grid.appendChild(reviewerCard);

  // 3. Provider & Connection Status (truthful, read-only, zero credential fields)
  const providerCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Connected Providers' }),
    el('p', {
      className: 'card-sub',
      text: 'Read-only view of the providers powering this local session. Credential setup is intentionally disabled while running in offline simulation mode.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Mailbox provider' }),
      el(
        'dd',
        {},
        badge(
          data.gmailProviderMode === 'mock' ? 'Simulated (Read-Only)' : 'Live (Read-Only)',
          data.gmailProviderMode === 'mock' ? 'attention' : 'positive',
        ),
        ' ',
        el('span', { className: 'priority-row-meta', text: data.gmailProviderName }),
      ),
      el('dt', { text: 'AI intelligence' }),
      el(
        'dd',
        {},
        badge(
          data.aiProviderMode === 'mock' ? 'Simulated (Offline Mock)' : 'Live Provider',
          data.aiProviderMode === 'mock' ? 'attention' : 'positive',
        ),
        ' ',
        el('span', { className: 'priority-row-meta', text: data.aiProviderName }),
      ),
      el('dt', { text: 'Google OAuth' }),
      el(
        'dd',
        {},
        badge(data.oauthStatus.configured ? data.oauthStatus.state : 'Not connected', data.oauthStatus.configured ? 'info' : 'neutral'),
        ' ',
        el('span', { className: 'priority-row-meta', text: data.oauthStatus.state }),
      ),
      el('dt', { text: 'OAuth detail' }),
      el('dd', { text: data.oauthStatus.message }),
      el('dt', { text: 'Snapshot cache' }),
      el(
        'dd',
        {
          text: data.snapshotStatus
            ? `${data.snapshotStatus.state} (${data.snapshotStatus.messagesSynced} messages cached, ${data.snapshotStatus.failedMessages} errors)`
            : 'Unavailable',
        },
      ),
      el('dt', { text: 'Planned initial scope' }),
      el('dd', { className: 'mono', text: (data.oauthStatus.scopes || []).join(', ') || 'gmail.readonly (future)' }),
    ),
  );
  grid.appendChild(providerCard);

  // 4. Local Safety Posture & Environment
  const safetyCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Safety & Local Environment' }),
    el('p', {
      className: 'card-sub',
      text: 'Active guardrails enforced on the local server. Environment variables and secrets are never exposed to the browser.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'DRY_RUN guard' }),
      el('dd', {}, badge(data.dryRun ? 'Enabled (blocks external writes)' : 'Disabled', data.dryRun ? 'positive' : 'attention')),
      el('dt', { text: 'External draft writes' }),
      el('dd', {}, badge(data.allowExternalWrites ? 'Opted in (guarded)' : 'Disabled by default', data.allowExternalWrites ? 'attention' : 'positive')),
      el('dt', { text: 'Email sending' }),
      el('dd', {}, badge('Permanently disabled', 'positive')),
      el('dt', { text: 'Human approval' }),
      el('dd', {}, badge('Mandatory for every draft', 'positive')),
      el('dt', { text: 'Network binding' }),
      el('dd', { className: 'mono', text: `${data.bindHost} (localhost only)` }),
      el('dt', { text: 'Local database' }),
      el('dd', { className: 'mono', text: data.databaseLocationDisplay }),
      el('dt', { text: 'Application version' }),
      el('dd', { className: 'mono', text: `v${data.appVersion}` }),
      el('dt', { text: 'Node.js runtime' }),
      el('dd', { className: 'mono', text: data.nodeVersion }),
    ),
  );
  grid.appendChild(safetyCard);

  root.appendChild(grid);
  container.appendChild(root);
}
