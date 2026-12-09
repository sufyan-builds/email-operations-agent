/**
 * CLI entry point.
 *
 *   npm start                   interactive menu with durable local SQLite history & idempotency
 *   npm run demo                run all samples, auto-APPROVE approval requests (in-memory DB by default)
 *   npm run demo:reject         run all samples, auto-REJECT approval requests (in-memory DB by default)
 *
 * Optional flags / env:
 *   --db <path>                 override SQLite database path (or set MAILOPS_DB_PATH)
 *
 * Everything is simulated. No email is ever sent.
 */
import 'reflect-metadata';
import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { SAMPLE_EMAILS } from './email/samples';
import { EmailOperationsPipeline } from './pipeline/pipeline';
import { CliApprovalProvider, StaticApprovalProvider } from './approval/approval';
import { computeContentHash } from './persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from './persistence/sqlite-store';
import { formatAuditEvents, formatProcessingHistory, formatReport } from './ui/format';
import { Email } from './types';

function parseCliArgs(argv: string[]): { mode: 'interactive' | 'approve' | 'reject'; dbPath?: string } {
  let mode: 'interactive' | 'approve' | 'reject' = 'interactive';
  let dbPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--approve') mode = 'approve';
    else if (arg === '--reject') mode = 'reject';
    else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    }
  }
  return { mode, dbPath };
}

function resolveInteractiveDbPath(cliDbPath?: string): string {
  const fromCli = cliDbPath?.trim();
  if (fromCli) return fromCli;
  const fromEnv = process.env.MAILOPS_DB_PATH?.trim();
  if (fromEnv) return fromEnv;
  return DEFAULT_DB_PATH;
}

async function runAll(answer: 'approved' | 'rejected', cliDbPath?: string) {
  const store = new SqliteMailOpsStore(cliDbPath?.trim() || ':memory:');
  try {
    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider(answer),
      store,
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

async function interactive(cliDbPath?: string) {
  const dbPath = resolveInteractiveDbPath(cliDbPath);
  const store = new SqliteMailOpsStore(dbPath);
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
    });

    for (;;) {
      console.log(`\nEmail Operations Agent  (all actions are SIMULATED | DB: ${dbPath})`);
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
  const { mode, dbPath } = parseCliArgs(process.argv.slice(2));
  if (mode === 'approve') return runAll('approved', dbPath);
  if (mode === 'reject') return runAll('rejected', dbPath);
  return interactive(dbPath);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('Fatal error:', e);
    process.exit(1);
  },
);
