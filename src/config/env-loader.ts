/**
 * Minimal, zero-dependency local `.env` loader and server-side secret accessors.
 *
 * Security invariants:
 *  - Server-side only (never imported by `src/dashboard/public/` frontend assets).
 *  - Never logs, prints, or returns raw secret values from `loadLocalEnvFile()`.
 *  - Never overwrites environment variables already set in `process.env`.
 *  - Missing `.env` files are ignored cleanly so offline mock mode works out of the box.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EnvRecord } from './runtime-config';

export interface LoadLocalEnvResult {
  readonly loaded: boolean;
  readonly path: string;
  readonly keysLoadedCount: number;
}

const ENV_LINE_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  // Strip inline comment when unquoted and preceded by whitespace
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

/**
 * Loads key-value pairs from a local `.env` file into `targetEnv` (defaults to `process.env`)
 * without overwriting already-defined environment variables.
 */
export function loadLocalEnvFile(
  filePath: string = path.resolve(process.cwd(), '.env'),
  targetEnv: Record<string, string | undefined> = process.env,
): LoadLocalEnvResult {
  if (!fs.existsSync(filePath)) {
    return { loaded: false, path: filePath, keysLoadedCount: 0 };
  }

  const content = fs.readFileSync(filePath, 'utf8');
  let keysLoadedCount = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = ENV_LINE_RE.exec(line);
    if (!match) continue;

    const key = match[1];
    const value = unquoteEnvValue(match[2]);

    // Existing process environment always takes precedence over `.env`
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
      keysLoadedCount += 1;
    }
  }

  return { loaded: true, path: filePath, keysLoadedCount };
}

/**
 * Server-side accessor for `GEMINI_API_KEY`.
 * Returns `undefined` when unset or blank; never exposes the key to frontend or API responses.
 */
export function readGeminiApiKeyFromEnv(env: EnvRecord = process.env): string | undefined {
  const raw = env.GEMINI_API_KEY?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

/**
 * Safe boolean check for whether a non-empty `GEMINI_API_KEY` is present in server-side env.
 */
export function isGeminiApiKeyConfigured(env: EnvRecord = process.env): boolean {
  return readGeminiApiKeyFromEnv(env) !== undefined;
}
