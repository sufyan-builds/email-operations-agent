/**
 * CLI entry point.
 *
 *   npm start                   interactive menu with durable SQLite history & deterministic mock AI intelligence
 *   npm run demo                run all samples, auto-APPROVE approval requests (in-memory DB by default)
 *   npm run demo:reject         run all samples, auto-REJECT approval requests (in-memory DB by default)
 *   npm run demo:ai             run deterministic mock AI intelligence scenarios (offline, simulation-only)
 *   npm run demo:gmail          run deterministic mock read-only Gmail sync scenarios (offline, simulation-only)
 *   npm run demo:drafts         run human-approved local email drafting & revision workflow (offline, no sending)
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
import { loadLocalEnvFile } from './config/env-loader';
import { loadRuntimeConfig } from './config/runtime-config';
import { MockEmailIntelligenceProvider } from './ai/mock-provider';
import { createAiProviderFromConfig } from './ai/provider-factory';
import type { EmailIntelligenceConfig, EmailIntelligenceProvider } from './ai/types';

loadLocalEnvFile();
import { EmailDraftingService } from './drafts/draft-service';
import { DraftWorkflowError } from './drafts/types';
import { SAMPLE_EMAILS } from './email/samples';
import { EmailOperationsPipeline } from './pipeline/pipeline';
import { CliApprovalProvider, StaticApprovalProvider } from './approval/approval';
import { computeContentHash } from './persistence/redact';
import { DEFAULT_DB_PATH, SqliteMailOpsStore } from './persistence/sqlite-store';
import {
  formatAuditEvents,
  formatDraftDecisionHistory,
  formatDraftForReview,
  formatDraftSummaryList,
  formatDraftVersionHistory,
  formatProcessingHistory,
  formatReport,
} from './ui/format';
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

function resolveAiProviderForCli(defaultEnabled: boolean, aiFlag?: boolean): EmailIntelligenceProvider | null {
  if (aiFlag === false) return null;
  const envProvider = process.env.MAILOPS_AI_PROVIDER?.trim().toLowerCase();
  if (envProvider === 'off' || envProvider === 'none' || envProvider === 'disabled') {
    return aiFlag === true ? new MockEmailIntelligenceProvider() : null;
  }
  if (envProvider === 'gemini') {
    const runtimeConfig = loadRuntimeConfig(process.env);
    return createAiProviderFromConfig(runtimeConfig, process.env);
  }
  if (envProvider === 'mock' || aiFlag === true || defaultEnabled) {
    return new MockEmailIntelligenceProvider();
  }
  return null;
}

async function runAll(answer: 'approved' | 'rejected', cliDbPath?: string, aiFlag?: boolean) {
  const store = new SqliteMailOpsStore(cliDbPath?.trim() || ':memory:');
  try {
    const aiProvider = resolveAiProviderForCli(false, aiFlag);
    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider(answer),
      store,
      ...(aiProvider ? { aiProvider, aiConfig: resolveAiConfigFromEnv() } : {}),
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

async function runDraftReviewMenu(
  rl: readline.Interface,
  draftService: EmailDraftingService,
): Promise<void> {
  const sampleById = new Map<string, Email>(SAMPLE_EMAILS.map((e) => [e.id, e]));

  const selectDraftId = async (promptLabel: string, pendingOnly = false): Promise<string | null> => {
    const drafts = pendingOnly ? draftService.listPendingDrafts(30) : draftService.listDrafts({ limit: 30 });
    if (drafts.length === 0) {
      console.log(pendingOnly ? '\nNo pending-review drafts found.' : '\nNo locally persisted drafts found.');
      return null;
    }
    console.log('\n' + formatDraftSummaryList(drafts));
    const raw = (await rl.question(promptLabel)).trim();
    if (!raw) return null;
    const idx = Number(raw);
    if (Number.isInteger(idx) && idx >= 1 && idx <= drafts.length) {
      return drafts[idx - 1].draftId;
    }
    return raw;
  };

  for (;;) {
    console.log('\nDraft Review Workflow  (LOCAL PERSISTED DRAFTS ONLY — nothing is sent or written to Gmail)');
    console.log('  1. View pending drafts');
    console.log('  2. View all drafts');
    console.log('  3. Generate local draft for a sample email (1-8)');
    console.log('  4. Inspect a draft');
    console.log('  5. Approve a pending draft');
    console.log('  6. Reject a pending draft');
    console.log('  7. Request revision (and optionally generate next version)');
    console.log('  8. View draft version history');
    console.log('  9. View draft approval/decision history');
    console.log('  b. Back to main menu');

    const sub = (await rl.question('Draft action: ')).trim().toLowerCase();
    if (sub === 'b' || sub === 'q') break;

    try {
      if (sub === '1') {
        console.log('\n' + formatDraftSummaryList(draftService.listPendingDrafts(30)));
      } else if (sub === '2') {
        console.log('\n' + formatDraftSummaryList(draftService.listDrafts({ limit: 30 })));
      } else if (sub === '3') {
        SAMPLE_EMAILS.forEach((e, i) => console.log(`  ${i + 1}. [${e.id}] ${e.subject}`));
        const num = Number((await rl.question('Sample number (1-8): ')).trim());
        const email = SAMPLE_EMAILS[num - 1];
        if (!email) {
          console.log('Invalid sample selection.');
          continue;
        }
        const res = await draftService.generateDraft({ email });
        if (res.outcome === 'created') {
          console.log('\n' + formatDraftForReview(res.bundle, email));
        } else if (res.outcome === 'duplicate') {
          console.log(`\nDuplicate skipped: ${res.reason}`);
          console.log('\n' + formatDraftForReview(res.bundle, email));
        } else if (res.outcome === 'review_required') {
          console.log(`\nReview required (no draft persisted): ${res.reasons.join(' | ')}`);
          if (res.validationErrors?.length) {
            console.log(`Validation details: ${res.validationErrors.join(' | ')}`);
          }
        } else {
          console.log(`\nDraft generation failed (${res.timedOut ? 'timeout' : 'error'}): ${res.error}`);
        }
      } else if (sub === '4') {
        const draftId = await selectDraftId('Draft number or ID to inspect: ');
        if (!draftId) continue;
        const bundle = draftService.getDraft(draftId);
        if (!bundle) {
          console.log(`Draft "${draftId}" not found.`);
          continue;
        }
        console.log('\n' + formatDraftForReview(bundle, sampleById.get(bundle.draft.sourceEmailId)));
      } else if (sub === '5') {
        const draftId = await selectDraftId('Pending draft number or ID to approve: ', true);
        if (!draftId) continue;
        const bundle = draftService.getDraft(draftId);
        if (!bundle) {
          console.log(`Draft "${draftId}" not found.`);
          continue;
        }
        console.log('\n' + formatDraftForReview(bundle, sampleById.get(bundle.draft.sourceEmailId)));
        const actor = (await rl.question('Your reviewer name (required, e.g. your name): ')).trim();
        const confirm = (await rl.question(`Type "yes" to approve exact v${bundle.currentVersion.versionNumber} locally: `))
          .trim()
          .toLowerCase();
        if (confirm !== 'yes') {
          console.log('Approval cancelled (explicit "yes" is required).');
          continue;
        }
        const approved = draftService.approveDraft({
          draftId: bundle.draft.draftId,
          versionNumber: bundle.currentVersion.versionNumber,
          expectedContentHash: bundle.currentVersion.contentHash,
          expectedLockVersion: bundle.draft.lockVersion,
          actor,
        });
        console.log(
          `\nApproved locally: ${approved.bundle.draft.draftId} v${approved.decision.versionNumber} by ${approved.decision.actor} (NOT sent).`,
        );
      } else if (sub === '6') {
        const draftId = await selectDraftId('Pending draft number or ID to reject: ', true);
        if (!draftId) continue;
        const bundle = draftService.getDraft(draftId);
        if (!bundle) {
          console.log(`Draft "${draftId}" not found.`);
          continue;
        }
        console.log('\n' + formatDraftForReview(bundle, sampleById.get(bundle.draft.sourceEmailId)));
        const actor = (await rl.question('Your reviewer name: ')).trim();
        const reason = (await rl.question('Rejection reason (optional): ')).trim();
        const rejected = draftService.rejectDraft({
          draftId: bundle.draft.draftId,
          versionNumber: bundle.currentVersion.versionNumber,
          expectedLockVersion: bundle.draft.lockVersion,
          actor,
          reason: reason || undefined,
        });
        console.log(`\nRejected: ${rejected.bundle.draft.draftId} v${rejected.decision.versionNumber} by ${rejected.decision.actor}.`);
      } else if (sub === '7') {
        const draftId = await selectDraftId('Draft number or ID to revise: ');
        if (!draftId) continue;
        const bundle = draftService.getDraft(draftId);
        if (!bundle) {
          console.log(`Draft "${draftId}" not found.`);
          continue;
        }
        console.log('\n' + formatDraftForReview(bundle, sampleById.get(bundle.draft.sourceEmailId)));
        const actor = (await rl.question('Your reviewer name: ')).trim();
        const instructions = (await rl.question('Revision instructions (e.g. "Make it shorter and more formal"): ')).trim();
        draftService.requestRevision({
          draftId: bundle.draft.draftId,
          versionNumber: bundle.currentVersion.versionNumber,
          expectedLockVersion: bundle.draft.lockVersion,
          actor,
          instructions,
        });
        console.log('\nRevision request recorded.');
        const srcEmail = sampleById.get(bundle.draft.sourceEmailId);
        if (srcEmail) {
          const genNow = (await rl.question('Generate new draft version now? (y/n): ')).trim().toLowerCase();
          if (genNow === 'y' || genNow === 'yes') {
            const revised = await draftService.generateRevision({
              draftId: bundle.draft.draftId,
              sourceEmail: srcEmail,
            });
            if (revised.outcome === 'created') {
              console.log('\n' + formatDraftForReview(revised.bundle, srcEmail));
            } else if (revised.outcome === 'review_required') {
              console.log(`\nRevision requires manual review: ${revised.reasons.join(' | ')}`);
            } else if (revised.outcome === 'failed') {
              console.log(`\nRevision generation failed: ${revised.error}`);
            }
          }
        }
      } else if (sub === '8') {
        const draftId = await selectDraftId('Draft number or ID for version history: ');
        if (!draftId) continue;
        console.log('\n' + formatDraftVersionHistory(draftService.getVersionHistory(draftId)));
      } else if (sub === '9') {
        const draftId = await selectDraftId('Draft number or ID for decision history: ');
        if (!draftId) continue;
        console.log('\n' + formatDraftDecisionHistory(draftService.getDecisionHistory(draftId)));
      } else {
        console.log('Invalid selection.');
      }
    } catch (e) {
      if (e instanceof DraftWorkflowError) {
        console.log(`\nDraft workflow blocked [${e.code}]: ${e.message}`);
      } else {
        console.log(`\nUnexpected draft error: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

async function interactive(cliDbPath?: string, aiFlag?: boolean) {
  const dbPath = resolveInteractiveDbPath(cliDbPath);
  const store = new SqliteMailOpsStore(dbPath);
  const configuredProvider = resolveAiProviderForCli(true, aiFlag);
  const useAi = configuredProvider !== null;
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const recovered = store.recoverInterruptedRuns();
    if (recovered.recoveredCount > 0) {
      console.log(
        `\nRecovered ${recovered.recoveredCount} interrupted run(s) from previous session (marked retryable).`,
      );
    }
    const aiProvider = configuredProvider ?? new MockEmailIntelligenceProvider();
    const aiConfig = resolveAiConfigFromEnv();
    const pipeline = new EmailOperationsPipeline({
      approval: new CliApprovalProvider(),
      store,
      ...(useAi ? { aiProvider, aiConfig } : {}),
    });
    const draftService = new EmailDraftingService({
      store,
      aiProvider,
      aiConfig,
    });
    const recoveredDrafts = draftService.recoverIncompleteDrafts();
    if (recoveredDrafts.recoveredCount > 0) {
      console.log(
        `\nRecovered ${recoveredDrafts.recoveredCount} stranded draft(s) from previous session (marked expired).`,
      );
    }

    const aiLabel = !useAi
      ? 'rules-only'
      : aiProvider.mode === 'live'
        ? `${aiProvider.name} (live)`
        : 'mock-offline';

    for (;;) {
      console.log(
        `\nEmail Operations Agent  (all actions are SIMULATED | AI: ${aiLabel} | DB: ${dbPath})`,
      );
      SAMPLE_EMAILS.forEach((e, i) => console.log(`  ${i + 1}. [${e.id}] ${e.subject}`));
      console.log('  c. Enter a custom email');
      console.log('  d. Draft review workflow (local drafts — generate/inspect/approve/reject/revise)');
      console.log('  h. View durable run history');
      console.log('  a. View recent audit log');
      console.log('  r. Retry a failed or interrupted sample email');
      console.log('  q. Quit');
      const choice = (await rl.question('Select: ')).trim().toLowerCase();
      if (choice === 'q') break;
      if (choice === 'd') {
        await runDraftReviewMenu(rl, draftService);
        continue;
      }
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
