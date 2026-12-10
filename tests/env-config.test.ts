import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isGeminiApiKeyConfigured,
  loadLocalEnvFile,
  readGeminiApiKeyFromEnv,
} from '../src/config/env-loader';
import { loadRuntimeConfig } from '../src/config/runtime-config';
import { startDashboardServer, type RunningDashboardServer } from '../src/dashboard/server';
import { redactAuditDetails, redactSensitiveText } from '../src/persistence/redact';

const tempDirs: string[] = [];
const activeServers: RunningDashboardServer[] = [];

function createTempEnvFile(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hazel-env-'));
  tempDirs.push(dir);
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, contents, 'utf8');
  return envPath;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Server-side local .env loading and GEMINI_API_KEY secret hygiene', () => {
  it('loads GEMINI_API_KEY from a local .env file without overwriting existing process env vars', () => {
    const fakeKey = 'placeholder_test_key_not_a_real_secret';
    const envPath = createTempEnvFile(
      [
        '# Comment line',
        '',
        `GEMINI_API_KEY="${fakeKey}"`,
        'DRY_RUN=true',
        'EXISTING_VAR=from_file',
      ].join('\n'),
    );

    const targetEnv: Record<string, string | undefined> = {
      EXISTING_VAR: 'from_shell',
    };

    const res = loadLocalEnvFile(envPath, targetEnv);
    expect(res.loaded).toBe(true);
    expect(res.keysLoadedCount).toBe(2);
    expect(readGeminiApiKeyFromEnv(targetEnv)).toBe(fakeKey);
    expect(isGeminiApiKeyConfigured(targetEnv)).toBe(true);
    expect(targetEnv.EXISTING_VAR).toBe('from_shell');
  });

  it('handles missing .env files and blank GEMINI_API_KEY values safely', () => {
    const missing = loadLocalEnvFile(path.join(os.tmpdir(), 'hazel-nonexistent-dir', '.env'), {});
    expect(missing.loaded).toBe(false);
    expect(missing.keysLoadedCount).toBe(0);

    expect(readGeminiApiKeyFromEnv({})).toBeUndefined();
    expect(readGeminiApiKeyFromEnv({ GEMINI_API_KEY: '   ' })).toBeUndefined();
    expect(isGeminiApiKeyConfigured({ GEMINI_API_KEY: '' })).toBe(false);
  });

  it('redacts GEMINI_API_KEY values in text strings and nested audit/error objects', () => {
    const syntheticAiza = 'AIzaSyFakeTestValue0000000000000000000';
    const text = `Failed request with GEMINI_API_KEY=${syntheticAiza} and ?key=${syntheticAiza}`;
    const scrubbedText = redactSensitiveText(text, 300);
    expect(scrubbedText).not.toContain(syntheticAiza);

    const scrubbedObj = redactAuditDetails({
      GEMINI_API_KEY: 'synthetic_non_aiza_secret',
      nested: {
        geminiApiKey: syntheticAiza,
        headers: { 'x-goog-api-key': syntheticAiza },
      },
    });
    expect(JSON.stringify(scrubbedObj)).not.toContain('synthetic_non_aiza_secret');
    expect(JSON.stringify(scrubbedObj)).not.toContain(syntheticAiza);
  });

  it('keeps offline mock defaults unchanged and never exposes GEMINI_API_KEY via /api/settings', async () => {
    const prev = process.env.GEMINI_API_KEY;
    const syntheticKey = 'AIzaSySyntheticDashboardLeakCheck1234567';
    process.env.GEMINI_API_KEY = syntheticKey;

    try {
      const cfg = loadRuntimeConfig(process.env);
      expect(cfg.aiProvider).toBe('mock');
      expect(cfg.gmailProvider).toBe('mock');
      expect(cfg.dryRun).toBe(true);
      expect(cfg.allowExternalWrites).toBe(false);
      expect(cfg.allowEmailSending).toBe(false);

      const dash = await startDashboardServer({ port: 0, dbPath: ':memory:', runtimeConfig: cfg });
      activeServers.push(dash);

      const settingsText = await (await fetch(`${dash.url}/api/settings`)).text();
      expect(settingsText).not.toContain(syntheticKey);
      expect(settingsText).toContain('"aiProviderMode":"mock"');
      expect(settingsText).toContain('"realIntegrationsConnected":false');
    } finally {
      if (prev === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prev;
    }
  });
});
