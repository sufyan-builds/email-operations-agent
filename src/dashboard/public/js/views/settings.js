/**
 * Settings view — Theme preferences (Light / Dark / System), locally saved reviewer name,
 * truthful simulated provider status, and local safety posture.
 *
 * Strictly NO credential-entry forms and NO exposed environment variables or secrets.
 */
import { apiGet } from '../api.js';
import { badge, disclosure, showFeedback } from '../components.js';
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

  // Truthful offline / practice / Gemini status notice driven by backend response
  const aiStatus = data.aiStatus;
  const isLiveAiOnly = data.gmailProviderMode === 'mock' && data.aiProviderMode === 'live';
  const bannerClass =
    aiStatus?.connectivityState === 'error'
      ? 'alert alert-error'
      : isLiveAiOnly || data.realIntegrationsConnected
        ? 'alert alert-info'
        : 'alert alert-warning';
  const bannerHeading = isLiveAiOnly
    ? `${aiStatus?.statusLabel || 'Gemini configured'} — sample inbox only`
    : data.realIntegrationsConnected
      ? 'Gmail connected with safety protections active'
      : 'Practice mode — no real accounts connected';
  const bannerText = isLiveAiOnly
    ? aiStatus?.statusDetail || data.statusNotice
    : data.realIntegrationsConnected
      ? data.statusNotice
      : 'Hazel is using offline sample emails so you can explore safely. Your real Gmail account is not connected, and no emails are ever sent.';

  root.appendChild(
    el(
      'div',
      { className: bannerClass },
      el(
        'div',
        { className: 'alert-content' },
        el('strong', { text: bannerHeading }),
        el('span', { text: bannerText }),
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
      text: 'Choose how Hazel looks on this device.',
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

  // 2. Your Name (local browser preference)
  const reviewerCard = el('section', { className: 'card stack-sm' });
  const reviewerInput = el('input', {
    id: 'settings-reviewer-input',
    type: 'text',
    className: 'input',
    placeholder: 'e.g. Sufyan',
    value: state.reviewerName,
    attrs: { 'aria-label': 'Your name for approval history' },
  });
  const reviewerErr = el('div', { className: 'alert alert-error hidden', attrs: { role: 'alert' } });

  reviewerCard.appendChild(el('h3', { className: 'card-title', text: 'Your Name' }));
  reviewerCard.appendChild(
    el('p', {
      className: 'card-sub',
      text: 'Save your name on this device so you do not have to retype it when approving replies.',
    }),
  );
  reviewerCard.appendChild(
    el(
      'div',
      { className: 'field' },
      el('label', { attrs: { for: 'settings-reviewer-input' }, text: 'Name shown in your approval history' }),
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
        text: 'Save Name',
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
            showFeedback('success', `Saved "${v.value}" on this device for your approval history.`);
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
            showFeedback('info', 'Cleared your saved name from this browser.');
          },
        },
      }),
    ),
  );
  grid.appendChild(reviewerCard);

  // 3. Connection Status (plain language, truthful, zero credential forms)
  const isMockGmail = data.gmailProviderMode === 'mock';
  const snapCount = data.snapshotStatus ? data.snapshotStatus.messagesSynced : 0;
  const snapErrors = data.snapshotStatus ? data.snapshotStatus.failedMessages : 0;
  const aiBadgeTone =
    aiStatus?.connectivityState === 'connected_verified'
      ? 'positive'
      : aiStatus?.connectivityState === 'error'
        ? 'danger'
        : 'attention';

  const providerCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Connection Status' }),
    el('p', {
      className: 'card-sub',
      text: 'Shows whether Hazel is using offline sample emails or a live assistant. API keys are kept server-side only and never shown here.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Email account' }),
      el(
        'dd',
        {},
        badge(isMockGmail ? 'Practice mode (sample emails)' : 'Gmail connected (read-only)', isMockGmail ? 'attention' : 'positive'),
      ),
      el('dt', { text: 'Real Gmail' }),
      el('dd', { text: data.oauthStatus.configured ? 'Configured' : 'Not connected' }),
      el('dt', { text: 'Reply assistant' }),
      el(
        'dd',
        {},
        badge(aiStatus?.statusLabel || 'Offline practice mode', aiBadgeTone),
      ),
      el('dt', { text: 'Loaded emails' }),
      el('dd', {
        text:
          snapErrors > 0
            ? `${snapCount} ready (${snapErrors} had loading issues)`
            : `${snapCount} sample ${snapCount === 1 ? 'email' : 'emails'} ready`,
      }),
    ),
  );
  grid.appendChild(providerCard);

  // 4. Safety Protections (plain language everyday guarantees)
  const safetyCard = el(
    'section',
    { className: 'card stack-sm' },
    el('h3', { className: 'card-title', text: 'Safety Protections' }),
    el('p', {
      className: 'card-sub',
      text: 'Built-in rules that keep you in control. Passwords and account keys are never shown here.',
    }),
    el(
      'dl',
      { className: 'meta-dl' },
      el('dt', { text: 'Sending emails' }),
      el('dd', {}, badge('Turned off — never sends', 'positive')),
      el('dt', { text: 'Your approval' }),
      el('dd', {}, badge('Required for every reply', 'positive')),
      el('dt', { text: 'Gmail changes' }),
      el(
        'dd',
        {},
        badge(
          data.dryRun || !data.allowExternalWrites ? 'Blocked (stays on this computer)' : 'Guarded by approval',
          data.dryRun || !data.allowExternalWrites ? 'positive' : 'attention',
        ),
      ),
      el('dt', { text: 'Where data lives' }),
      el('dd', { text: 'Only on this computer (private local session)' }),
    ),
  );
  grid.appendChild(safetyCard);

  root.appendChild(grid);

  // 5. Progressive Disclosure: Advanced technical & connection details
  root.appendChild(
    disclosure('Advanced technical & connection details', [
      el(
        'dl',
        { className: 'meta-dl' },
        el('dt', { text: 'Mailbox provider' }),
        el('dd', { text: `${data.gmailProviderName} (${data.gmailProviderMode} mode)` }),
        el('dt', { text: 'AI provider' }),
        el('dd', { text: `${data.aiProviderName} (${data.aiProviderMode} mode • ${aiStatus?.model || 'default'})` }),
        el('dt', { text: 'AI connectivity' }),
        el('dd', { text: `${aiStatus?.connectivityState || 'offline_mock'} (API key configured: ${aiStatus?.apiKeyConfigured ? 'yes' : 'no'})` }),
        el('dt', { text: 'AI session usage' }),
        el('dd', {
          text: aiStatus?.usage
            ? `${aiStatus.usage.totalCalls} calls (${aiStatus.usage.succeededCalls} ok, ${aiStatus.usage.failedCalls} failed) • ${aiStatus.usage.totalTokens} tokens`
            : '0 calls • 0 tokens',
        }),
        el('dt', { text: 'Google OAuth state' }),
        el('dd', { className: 'mono', text: data.oauthStatus.state }),
        el('dt', { text: 'OAuth detail' }),
        el('dd', { text: data.oauthStatus.message }),
        el('dt', { text: 'Planned initial scope' }),
        el('dd', { className: 'mono', text: (data.oauthStatus.scopes || []).join(', ') || 'gmail.readonly (future)' }),
        el('dt', { text: 'Snapshot cache' }),
        el('dd', {
          text: data.snapshotStatus
            ? `${data.snapshotStatus.state} (${data.snapshotStatus.messagesSynced} messages cached, ${data.snapshotStatus.failedMessages} errors)`
            : 'Unavailable',
        }),
        el('dt', { text: 'DRY_RUN guard' }),
        el('dd', { text: data.dryRun ? 'Enabled (blocks external writes)' : 'Disabled' }),
        el('dt', { text: 'External draft writes' }),
        el('dd', { text: data.allowExternalWrites ? 'Opted in (guarded)' : 'Disabled by default' }),
        el('dt', { text: 'Network binding' }),
        el('dd', { className: 'mono', text: `${data.bindHost} (localhost only)` }),
        el('dt', { text: 'Local database' }),
        el('dd', { className: 'mono', text: data.databaseLocationDisplay }),
        el('dt', { text: 'Application version' }),
        el('dd', { className: 'mono', text: `v${data.appVersion}` }),
        el('dt', { text: 'Node.js runtime' }),
        el('dd', { className: 'mono', text: data.nodeVersion }),
      ),
    ]),
  );

  container.appendChild(root);
}
