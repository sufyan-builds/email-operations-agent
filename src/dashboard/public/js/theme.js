/**
 * Light / Dark / System theme controller.
 * Persists preference in localStorage under `hazel.theme` and responds live to OS changes.
 */
import { clearNode, svgIcon } from './dom.js';

const STORAGE_KEY = 'hazel.theme';
const VALID_MODES = new Set(['light', 'dark', 'system']);

let currentPreference = 'system';
const listeners = new Set();
let systemMediaQuery = null;

function getSystemTheme() {
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function getThemePreference() {
  return currentPreference;
}

export function getResolvedTheme() {
  return currentPreference === 'system' ? getSystemTheme() : currentPreference;
}

function applyResolvedTheme() {
  const resolved = getResolvedTheme();
  document.documentElement.dataset.theme = resolved;
  updateTopbarToggle();
  for (const fn of listeners) fn(currentPreference, resolved);
}

function updateTopbarToggle() {
  const btn = document.getElementById('theme-toggle-btn');
  if (!btn) return;
  const resolved = getResolvedTheme();
  clearNode(btn);
  btn.appendChild(svgIcon(resolved === 'dark' ? 'sun' : 'moon', 16));
  btn.setAttribute(
    'aria-label',
    `Theme: ${currentPreference} (currently ${resolved}). Click to switch theme.`,
  );
  btn.title = `Theme: ${currentPreference} (active: ${resolved})`;
}

export function setThemePreference(mode) {
  const next = VALID_MODES.has(mode) ? mode : 'system';
  currentPreference = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore storage failures */
  }
  applyResolvedTheme();
}

export function cycleThemePreference() {
  const resolved = getResolvedTheme();
  setThemePreference(resolved === 'dark' ? 'light' : 'dark');
}

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function initTheme() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && VALID_MODES.has(saved)) {
      currentPreference = saved;
    }
  } catch {
    /* default to system */
  }

  applyResolvedTheme();

  if (typeof window !== 'undefined' && window.matchMedia) {
    systemMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => {
      if (currentPreference === 'system') applyResolvedTheme();
    };
    if (systemMediaQuery.addEventListener) systemMediaQuery.addEventListener('change', handler);
    else if (systemMediaQuery.addListener) systemMediaQuery.addListener(handler);
  }
}
