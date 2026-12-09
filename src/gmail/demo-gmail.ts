/**
 * Offline demonstration of Phase 4 Read-Only Gmail Integration Architecture.
 *
 *   npm run demo:gmail
 *
 * Demonstrates:
 *  - Deterministic `MockGmailProvider` (zero live Gmail API calls or OAuth credentials)
 *  - Multi-page inbox retrieval, thread inspection, and HTML/base64url/attachment normalization
 *  - Full integration into `EmailOperationsPipeline` + Phase 3 mock AI + Policy Gate + SQLite
 *  - Second sync pass proving durable duplicate skipping via SQLite idempotency
 *  - Safe handling of representative provider faults (transient rate limit recovery,
 *    permanent auth failure, malformed payload rejection, pagination loop detection)
 *  - Unified SQLite audit history output
 */
import 'reflect-metadata';
import { MockEmailIntelligenceProvider } from '../ai/mock-provider';
import { StaticApprovalProvider } from '../approval/approval';
import { SqliteMailOpsStore } from '../persistence/sqlite-store';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import { formatAuditEvents, formatReport } from '../ui/format';
import { GmailMailboxService } from './mailbox-service';
import { MockGmailProvider } from './mock-provider';

async function main(): Promise<void> {
  const store = new SqliteMailOpsStore(':memory:');
  try {
    console.log('\nHazel MailOps — Phase 4 Read-Only Gmail Integration Demo (OFFLINE MOCK, SIMULATED ONLY)');
    console.log('No live Gmail API calls, OAuth flows, or mailbox mutations are performed.\n');

    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      aiProvider: new MockEmailIntelligenceProvider(),
    });

    // 1. Multi-page sync across 10 mock fixtures (pageSize=3 => 4 pages)
    const provider = new MockGmailProvider();
    const mailbox = new GmailMailboxService({
      provider,
      pipeline,
      config: { pageSize: 3, maxPages: 10, maxMessages: 20, retryBaseDelayMs: 5 },
    });

    const authStatus = await mailbox.getAuthStatus();
    const meta = await mailbox.getMailboxMetadata();
    console.log(`OAuth status : ${authStatus.state} (readOnlyOnly=${authStatus.readOnlyOnly}, scopes=${authStatus.scopes.join(', ')})`);
    console.log(`Mailbox      : ${meta.mailboxLabel} [${meta.mode.toUpperCase()}] (messages=${meta.messagesTotal}, threads=${meta.threadsTotal}, readOnly=${meta.readOnly})`);

    // Inspect a multi-message thread cleanly (distinct message IDs sharing one threadId)
    const workThread = await mailbox.fetchThread('gmail-thr-work-01');
    console.log(
      `Thread check : ${workThread.threadId} -> ${workThread.messageCount} messages (${workThread.messages.map((m) => m.id).join(', ')})`,
    );

    const firstSync = await mailbox.syncAndProcessInbox();
    console.log('\n' + '='.repeat(72));
    console.log(
      `SYNC PASS 1 (${firstSync.syncId}): pages=${firstSync.pagesFetched} | seen=${firstSync.messagesSeen} | ` +
        `processed=${firstSync.messagesProcessed} | duplicates=${firstSync.duplicatesSkipped} | failed=${firstSync.messagesFailed} | reason=${firstSync.stoppedReason}`,
    );

    // Show sample detailed reports (HTML complaint, base64url meeting, prompt injection)
    for (const id of ['gmail-msg-complaint-01', 'gmail-msg-meeting-01', 'gmail-msg-injection-01']) {
      const outcome = firstSync.outcomes.find((o) => o.messageId === id);
      if (outcome?.report) {
        console.log('\n' + formatReport(outcome.report));
      }
    }

    // 2. Second sync pass proves durable SQLite idempotency skips all previously processed Gmail message IDs
    const secondSync = await mailbox.syncAndProcessInbox();
    console.log('\n' + '='.repeat(72));
    console.log(
      `SYNC PASS 2 (DUPLICATE CHECK, ${secondSync.syncId}): pages=${secondSync.pagesFetched} | ` +
        `processed=${secondSync.messagesProcessed} | duplicates=${secondSync.duplicatesSkipped} | failed=${secondSync.messagesFailed}`,
    );

    // 3. Representative provider fault scenarios handled safely
    console.log('\n' + '='.repeat(72));
    console.log('PROVIDER ERROR & RETRY SCENARIOS');
    console.log('-'.repeat(72));

    // 3a. Transient rate limit -> bounded retry succeeds
    const rateLimitedProvider = new MockGmailProvider({
      emptyInbox: true,
      simulateRateLimitCount: 1,
      simulateRateLimitRetryAfterMs: 5,
    });
    const rateLimitedService = new GmailMailboxService({
      provider: rateLimitedProvider,
      pipeline,
      config: { maxRetries: 2, retryBaseDelayMs: 5 },
    });
    const rlResult = await rateLimitedService.syncAndProcessInbox();
    console.log(
      `  1. Transient 429 rate limit : stoppedReason=${rlResult.stoppedReason}, listCalls=${rateLimitedProvider.getCallCounts().listMessages} (retried & recovered)`,
    );

    // 3b. Permanent 401 auth error -> fails closed without retry
    const authFailProvider = new MockGmailProvider({ simulateAuthError: true });
    const authFailService = new GmailMailboxService({
      provider: authFailProvider,
      pipeline,
      config: { maxRetries: 3, retryBaseDelayMs: 5 },
    });
    const authResult = await authFailService.syncAndProcessInbox();
    console.log(
      `  2. Permanent 401 auth error : stoppedReason=${authResult.stoppedReason}, code=${authResult.fatalError?.code}, listCalls=${authFailProvider.getCallCounts().listMessages} (no retries)`,
    );

    // 3c. Pagination loop -> aborted with PAGINATION_ERROR
    const loopProvider = new MockGmailProvider({ simulateInfinitePaginationLoop: true });
    const loopService = new GmailMailboxService({
      provider: loopProvider,
      pipeline,
      config: { pageSize: 2, maxPages: 10 },
    });
    const loopResult = await loopService.syncAndProcessInbox();
    console.log(
      `  3. Infinite pagination loop : stoppedReason=${loopResult.stoppedReason}, code=${loopResult.fatalError?.code}, pagesFetched=${loopResult.pagesFetched}`,
    );

    console.log('\n' + formatAuditEvents(store.listAuditEvents({ limit: 35, order: 'desc' })));
    console.log(
      `\nTotals: Simulated outbox=${pipeline.executor.simulatedOutbox.length} | ` +
        `Review queue=${pipeline.executor.reviewQueue.length} | ` +
        `SQLite records=${store.listRecords().length} | SQLite audit events=${store.listAuditEvents().length}`,
    );
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error('Fatal error in Gmail demo:', err);
  process.exit(1);
});
