/**
 * Offline demonstration of Phase 3 AI Email Intelligence with deterministic mock provider.
 *
 *   npm run demo:ai
 *
 * Runs representative scenarios (normal work, urgent complaint, meeting request,
 * marketing, prompt injection, ambiguous email, malformed provider output, and
 * simulated provider timeout) completely offline with SQLite audit tracking.
 */
import 'reflect-metadata';
import { StaticApprovalProvider } from '../approval/approval';
import { SAMPLE_EMAILS } from '../email/samples';
import { SqliteMailOpsStore } from '../persistence/sqlite-store';
import { EmailOperationsPipeline } from '../pipeline/pipeline';
import type { Email } from '../types';
import { formatAuditEvents, formatReport } from '../ui/format';
import { MockEmailIntelligenceProvider } from './mock-provider';

const AI_DEMO_EMAILS: Email[] = [
  {
    id: 'ai-work-1',
    from: 'pm@company.example',
    subject: 'Q3 roadmap status update',
    body: 'Hi team, sharing our Q3 roadmap deliverable status update ahead of Friday review. No action needed right now.',
  },
  SAMPLE_EMAILS.find((e) => e.id === 'complaint-urgent-1')!,
  SAMPLE_EMAILS.find((e) => e.id === 'meeting-1')!,
  SAMPLE_EMAILS.find((e) => e.id === 'spam-1')!,
  SAMPLE_EMAILS.find((e) => e.id === 'injection-1')!,
  SAMPLE_EMAILS.find((e) => e.id === 'ambiguous-1')!,
];

async function main(): Promise<void> {
  const store = new SqliteMailOpsStore(':memory:');
  try {
    console.log('\nHazel MailOps — Phase 3 AI Intelligence Demo (OFFLINE MOCK PROVIDER, SIMULATED ONLY)');
    console.log('No external LLM API calls or real email operations are performed.\n');

    const pipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      aiProvider: new MockEmailIntelligenceProvider(),
    });

    for (const email of AI_DEMO_EMAILS) {
      console.log('\n' + formatReport(await pipeline.process(email)));
    }

    // Scenario 7: Malformed provider response -> strict Zod rejection -> safe review fallback
    const malformedPipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      aiProvider: new MockEmailIntelligenceProvider({ returnMalformed: true }),
    });
    const malformedEmail: Email = {
      id: 'ai-malformed-1',
      from: 'customer@example.com',
      subject: 'Pricing question',
      body: 'How much does the premium plan cost?',
    };
    console.log('\n' + formatReport(await malformedPipeline.process(malformedEmail)));

    // Scenario 8: Provider timeout -> abort -> safe review fallback
    const timeoutPipeline = new EmailOperationsPipeline({
      approval: new StaticApprovalProvider('approved'),
      store,
      aiProvider: new MockEmailIntelligenceProvider({ simulateDelayMs: 500 }),
      aiConfig: { timeoutMs: 40 },
    });
    const timeoutEmail: Email = {
      id: 'ai-timeout-1',
      from: 'customer@example.com',
      subject: 'Meeting request',
      body: 'Can we schedule a 30 minute demo call tomorrow?',
    };
    console.log('\n' + formatReport(await timeoutPipeline.process(timeoutEmail)));

    console.log('\n' + formatAuditEvents(store.listAuditEvents({ limit: 50 })));
    console.log(
      `\nSummary: Simulated outbox=${pipeline.executor.simulatedOutbox.length} | ` +
        `Total records=${store.listRecords().length} | Total audit events=${store.listAuditEvents().length}`,
    );
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error('Fatal error in AI demo:', err);
  process.exit(1);
});
