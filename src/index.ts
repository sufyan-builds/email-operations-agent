/**
 * CLI entry point.
 *
 *   npm start                   interactive menu with durable SQLite history & deterministic mock AI intelligence
 *   npm run demo                run all samples, auto-APPROVE approval requests (in-memory DB by default)
 *   npm run demo:reject         run all samples, auto-REJECT approval requests (in-memory DB by default)
 *   npm run demo:ai             run deterministic mock AI intelligence scenarios (offline, simulation-only)
 *
 * Optional flags / env:
 *   --db <path>                 override SQLite database path (or set MAILOPS_DB_PATH)
 *   --ai / --no-ai              enable or disable the deterministic mock AI layer (or set MAILOPS_AI_PROVIDER=mock|off)
 *
 * Everything is simulated and offline. No external LLM API or email mailbox is contacted.
 */
import 'reflect-metadata';
import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { MockEmailIntelligenceProvider } from './ai/mock-provider';
import type { EmailIntelligenceConfig } from './ai/types';
import { SAMPLE_EMAILS } from './email/samples';
import { EmailOperationsPipeline } from './pipeline/pipeline';
import { CliApprovalProvider, StaticApprovalProvider } from './approval/approval';
import { computeContentHash } from './persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from './persistence/sqlite-store';
import { formatAuditEvents, formatProcessingHistory, formatReport } from './ui/format';
import { Email } from './types';

function parseCliArgs(argv: string[]): {
  mode: 'interactive' | 'approve' | 'reject';
  dbPath?: string;
  aiFlag?: boolean;
} {
  let mode: 'interactive' | 'approve' | 'reject' = 'interactive';
  let dbPath: string | undefined;
  let aiFlag: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--approve') mode = 'approve';
    else if (arg === '--reject') mode = 'reject';
    else if (arg === '--ai') aiFlag = true;
    else if (arg === '--no-ai') aiFlag = false;
    else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    }
  }
  return { mode, dbPath, aiFlag };
}

function resolveInteractiveDbPath(cliDbPath?: string): string {
  const fromCli = cliDbPath?.trim();
  if (fromCli) return fromCli;
  const fromEnv = process.env.MAILOPS_DB_PATH?.trim();
  if (fromEnv) return fromEnv;
  return DEFAULT_DB_PATH;
}

function readOptionalNumberEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveAiConfigFromEnv(): Partial<EmailIntelligenceConfig> {
  return {
    timeoutMs: readOptionalNumberEnv('AI_TIMEOUT_MS'),
    reviewConfidenceThreshold: readOptionalNumberEnv('AI_REVIEW_CONFIDENCE_THRESHOLD'),
    highConfidenceThreshold: readOptionalNumberEnv('AI_HIGH_CONFIDENCE_THRESHOLD'),
  };
}

function shouldUseMockAi(defaultEnabled: boolean, aiFlag?: boolean): boolean {
  if (typeof aiFlag === 'boolean') return aiFlag;
  const envProvider = process.env.MAILOPS_AI_PROVIDER?.trim().toLowerCase();
  if (envProvider === 'off' || envProvider === 'none' || envProvider === 'disabled') return false;
  if (envProvider === 'mock') return true;
  return defaultEnabled;
}

async function runAll(answer: 'approved' | 'rejected', cliDbPath?: string, aiFlag?: boolean) {
  const store = new SqliteMailOpsStore(cliDbPath?.trim() || ':memory:');
  try {
    const useAi = shouldUseMockAi(false, aiFlag);
    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider(answer),
      store,
      ...(useAi ? { aiProvider: new MockEmailIntelligenceProvider(), aiConfig: resolveAiConfigFromEnv() } : {}),
    });
    console.log(`\nDemo mode: every approval request is automatically ${answer.toUpperCase()}.`);
    for (const email of SAMPLE_EMAILS) {
      console.log('\n' + formatReport(await pipeline.process(email)));
    }
    console.log('\n' + '='.repeat(72));
    console.log(`Simulated outbox: ${pipeline.executor.simulatedOutbox.length} | Review queue: ${pipeline.executor.reviewQueue.length} | Labels: ${pipeline.executor.labels.length}`);
  } finally {
    store.close();
  }
}

async function interactive(cliDbPath?: string, aiFlag?: boolean) {
  const dbPath = resolveInteractiveDbPath(cliDbPath);
  const store = new SqliteMailOpsStore(dbPath);
  const useAi = shouldUseMockAi(true, aiFlag);
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const recovered = store.recoverInterruptedRuns();
    if (recovered.recoveredCount > 0) {
      console.log(
        `\nRecovered ${recovered.recoveredCount} interrupted run(s) from previous session (marked retryable).`,
      );
    }
    const pipeline = new EmailOperationsPipeline({
      approval: new CliApprovalProvider(),
      store,
      ...(useAi ? { aiProvider: new MockEmailIntelligenceProvider(), aiConfig: resolveAiConfigFromEnv() } : {}),
    });

    for (;;) {
      console.log(
        `\nEmail Operations Agent  (all actions are SIMULATED | AI: ${useAi ? 'mock-offline' : 'rules-only'} | DB: ${dbPath})`,
      );
      SAMPLE_EMAILS.forEach((e, i) => console.log(`  ${i + 1}. [${e.id}] ${e.subject}`));
      console.log('  c. Enter a custom email');
      console.log('  h. View durable run history');
      console.log('  a. View recent audit log');
      console.log('  r. Retry a failed or interrupted sample email');
      console.log('  q. Quit');
      const choice = (await rl.question('Select: ')).trim().toLowerCase();
      if (choice === 'q') break;
      if (choice === 'h') {
        console.log('\n' + formatProcessingHistory(store.listRecords({ limit: 20 })));
        continue;
      }
      if (choice === 'a') {
        console.log('\n' + formatAuditEvents(store.listAuditEvents({ limit: 25, order: 'desc' })));
        continue;
      }
      let allowRetry = false;
      let email: Email | undefined;
      if (choice === 'r') {
        const retryChoice = (await rl.question('Sample number to retry (1-8): ')).trim();
        email = SAMPLE_EMAILS[Number(retryChoice) - 1];
        allowRetry = true;
      } else if (choice === 'c') {
        const from = await rl.question('From: ');
        const subject = await rl.question('Subject: ');
        const body = await rl.question('Body (single line): ');
        const draftEmail: Email = { id: '', from, subject, body };
        email = { id: `custom-${computeContentHash(draftEmail).slice(0, 12)}`, from, subject, body };
      } else {
        email = SAMPLE_EMAILS[Number(choice) - 1];
      }
      if (!email) {
        console.log('Invalid selection.');
        continue;
      }
      // The approval prompt opens its own readline; pause ours meanwhile.
      rl.pause();
      console.log('\n' + formatReport(await pipeline.process(email, { allowRetry })));
      rl.resume();
    }
  } finally {
    rl.close();
    store.close();
  }
}

async function main() {
  const { mode, dbPath, aiFlag } = parseCliArgs(process.argv.slice(2));
  if (mode === 'approve') return runAll('approved', dbPath, aiFlag);
  if (mode === 'reject') return runAll('rejected', dbPath, aiFlag);
  return interactive(dbPath, aiFlag);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('Fatal error:', e);
    process.exit(1);
  },
);
