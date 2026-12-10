import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertLocalhostBindHost,
  startDashboardServer,
  type RunningDashboardServer,
} from '../src/dashboard/server';
import { MockGmailProvider } from '../src/gmail/mock-provider';
import type { RawGmailMessage } from '../src/gmail/types';

const activeServers: RunningDashboardServer[] = [];

async function startTestDashboard(opts: Parameters<typeof startDashboardServer>[0] = {}): Promise<RunningDashboardServer> {
  const running = await startDashboardServer({
    port: 0,
    dbPath: ':memory:',
    ...opts,
  });
  activeServers.push(running);
  return running;
}

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-MailOps-Request': '1',
    ...extra,
  };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await s.close();
  }
});

describe('Phase 6 — Dashboard Backend API & Existing Service Reuse', () => {
  it('initializes with real local counts (zero hardcoded metrics), syncs mock inbox, and serves inbox & AI analysis', async () => {
    const dash = await startTestDashboard();

    // 1. Fresh DB overview shows real zero counts for processed/drafts and 10 actual mock fixtures
    const ov1Res = await fetch(`${dash.url}/api/overview`);
    expect(ov1Res.status).toBe(200);
    const ov1 = (await ov1Res.json()) as {
      mode: { gmailMode: string; aiMode: string; simulationMode: boolean; emailSendingEnabled: boolean };
      counts: {
        totalMockEmails: number;
        emailsProcessed: number;
        pendingDraftReviews: number;
        approvedDrafts: number;
        rejectedDrafts: number;
      };
    };
    expect(ov1.mode.gmailMode).toBe('mock');
    expect(ov1.mode.aiMode).toBe('mock');
    expect(ov1.mode.simulationMode).toBe(true);
    expect(ov1.mode.emailSendingEnabled).toBe(false);
    expect(ov1.counts.totalMockEmails).toBe(10);
    expect(ov1.counts.emailsProcessed).toBe(0);
    expect(ov1.counts.pendingDraftReviews).toBe(0);

    // 2. Sync mock inbox records real SQLite processing records and never auto-approves drafts
    const syncRes = await fetch(`${dash.url}/api/inbox/sync`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({}),
    });
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { syncResult: { messagesProcessed: number } };
    expect(syncBody.syncResult.messagesProcessed).toBe(10);
    expect(dash.service.pipeline.executor.simulatedOutbox).toHaveLength(0);

    const ov2 = (await (await fetch(`${dash.url}/api/overview`)).json()) as typeof ov1;
    expect(ov2.counts.emailsProcessed).toBe(10);

    // 3. Inbox search & category/priority filtering
    const inboxSales = (await (await fetch(`${dash.url}/api/inbox?category=sales&q=enterprise`)).json()) as {
      items: Array<{ id: string; ai: { category: string } }>;
    };
    expect(inboxSales.items).toHaveLength(1);
    expect(inboxSales.items[0].id).toBe('gmail-msg-sales-01');

    // 4. Individual message detail includes thread context, AI advisory notice, and policy preview
    const threadMsg = (await (await fetch(`${dash.url}/api/inbox/gmail-msg-work-02`)).json()) as {
      message: { id: string; threadId: string };
      threadMessages: Array<{ id: string }>;
      advisoryNotice: string;
    };
    expect(threadMsg.message.id).toBe('gmail-msg-work-02');
    expect(threadMsg.threadMessages).toHaveLength(2);
    expect(threadMsg.advisoryNotice.toLowerCase()).toContain('advisory only');

    // 5. AI analysis endpoint lists structured results & review-required filtering
    const aiReview = (await (await fetch(`${dash.url}/api/ai-analyses?reviewOnly=true`)).json()) as {
      items: Array<{ messageId: string; securityWarnings: string[] }>;
    };
    expect(aiReview.items.some((i) => i.messageId === 'gmail-msg-injection-01' && i.securityWarnings.length > 0)).toBe(
      true,
    );
  });

  it('executes full draft generation, inspection, approval, rejection, revision, approval history, and audit log flows', async () => {
    const dash = await startTestDashboard();

    // Generate drafts for sales, complaint, meeting, and attempt injection email
    const salesGen = (await (
      await fetch(`${dash.url}/api/drafts/generate`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ messageId: 'gmail-msg-sales-01' }),
      })
    ).json()) as { outcome: string; bundle: { draft: { draftId: string; lockVersion: number }; currentVersion: { versionNumber: number; contentHash: string } } };
    expect(salesGen.outcome).toBe('created');

    const compGen = (await (
      await fetch(`${dash.url}/api/drafts/generate`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ messageId: 'gmail-msg-complaint-01' }),
      })
    ).json()) as typeof salesGen;
    expect(compGen.outcome).toBe('created');

    const meetGen = (await (
      await fetch(`${dash.url}/api/drafts/generate`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ messageId: 'gmail-msg-meeting-01' }),
      })
    ).json()) as typeof salesGen;
    expect(meetGen.outcome).toBe('created');

    // Prompt-injection email is blocked from draft creation
    const injGen = (await (
      await fetch(`${dash.url}/api/drafts/generate`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({ messageId: 'gmail-msg-injection-01' }),
      })
    ).json()) as { outcome: string; securityMatches?: string[] };
    expect(injGen.outcome).toBe('review_required');
    expect(injGen.securityMatches?.length).toBeGreaterThan(0);

    // List pending drafts
    const pendingList = (await (await fetch(`${dash.url}/api/drafts?status=pending_review`)).json()) as {
      items: Array<{ draftId: string }>;
    };
    expect(pendingList.items).toHaveLength(3);

    // Inspect draft detail (includes source email + contentHash + localOnlyNotice)
    const detail = (await (await fetch(`${dash.url}/api/drafts/${salesGen.bundle.draft.draftId}`)).json()) as {
      bundle: { draft: { draftId: string }; currentVersion: { contentHash: string; body: string } };
      sourceEmail: { id: string } | null;
      localOnlyNotice: string;
    };
    expect(detail.sourceEmail?.id).toBe('gmail-msg-sales-01');
    expect(detail.localOnlyNotice).toContain('never writes to Gmail or sends an email');

    // Approve sales draft with explicit confirmation & exact hash
    const approveRes = await fetch(`${dash.url}/api/drafts/${salesGen.bundle.draft.draftId}/approve`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedContentHash: salesGen.bundle.currentVersion.contentHash,
        expectedLockVersion: salesGen.bundle.draft.lockVersion,
        actor: 'sufyan.reviewer',
        confirmedExactVersion: true,
      }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { bundle: { draft: { status: string; approvedVersion: number } } };
    expect(approved.bundle.draft.status).toBe('approved');
    expect(approved.bundle.draft.approvedVersion).toBe(1);

    // Reject complaint draft with reason
    const rejectRes = await fetch(`${dash.url}/api/drafts/${compGen.bundle.draft.draftId}/reject`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedLockVersion: compGen.bundle.draft.lockVersion,
        actor: 'sufyan.reviewer',
        reason: 'Needs warehouse inspection first.',
      }),
    });
    expect(rejectRes.status).toBe(200);

    // Request revision + generate v2 on meeting draft, verify v1 preserved & stale v1 approval rejected
    const meetV1Hash = meetGen.bundle.currentVersion.contentHash;
    const revRes = await fetch(`${dash.url}/api/drafts/${meetGen.bundle.draft.draftId}/revise`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedLockVersion: meetGen.bundle.draft.lockVersion,
        actor: 'sufyan.reviewer',
        instructions: 'Make it shorter and ask for two preferred time slots.',
        generateNow: true,
      }),
    });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as {
      generated: { outcome: string; bundle: { draft: { currentVersion: number }; versions: Array<{ versionNumber: number }> } };
    };
    expect(revBody.generated.outcome).toBe('created');
    expect(revBody.generated.bundle.draft.currentVersion).toBe(2);
    expect(revBody.generated.bundle.versions).toHaveLength(2);

    // Stale approval on v1 is rejected with 409 STALE_VERSION
    const staleRes = await fetch(`${dash.url}/api/drafts/${meetGen.bundle.draft.draftId}/approve`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({
        versionNumber: 1,
        expectedContentHash: meetV1Hash,
        actor: 'sufyan.reviewer',
        confirmedExactVersion: true,
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleErr = (await staleRes.json()) as { error: { code: string } };
    expect(staleErr.error.code).toBe('STALE_VERSION');

    // Approval history shows all 3 recorded decisions (read-only)
    const history = (await (await fetch(`${dash.url}/api/approvals`)).json()) as {
      items: Array<{ draftId: string; decision: string; actor: string }>;
    };
    expect(history.items).toHaveLength(3);
    expect(history.items.map((h) => h.decision)).toEqual(
      expect.arrayContaining(['approved', 'rejected', 'revision_requested']),
    );

    // Audit logs support scope filtering and never contain draft body text
    const draftAudit = (await (await fetch(`${dash.url}/api/audit-logs?scope=draft`)).json()) as {
      items: Array<{ eventType: string; details: Record<string, unknown> }>;
    };
    expect(draftAudit.items.length).toBeGreaterThan(0);
    expect(draftAudit.items.every((e) => e.eventType.startsWith('draft_'))).toBe(true);
    expect(JSON.stringify(draftAudit.items)).not.toContain(detail.bundle.currentVersion.body);

    // Overview reflects live approved/rejected/pending counts
    const ov = (await (await fetch(`${dash.url}/api/overview`)).json()) as {
      counts: { pendingDraftReviews: number; approvedDrafts: number; rejectedDrafts: number };
    };
    expect(ov.counts.approvedDrafts).toBe(1);
    expect(ov.counts.rejectedDrafts).toBe(1);
    expect(ov.counts.pendingDraftReviews).toBe(1);
  });

  it('returns structured 404/400/405/415 errors for unknown resources, invalid query filters, and unsupported methods', async () => {
    const dash = await startTestDashboard();

    expect((await fetch(`${dash.url}/api/drafts/draft_nonexistent`)).status).toBe(404);
    expect((await fetch(`${dash.url}/api/inbox/msg_missing`)).status).toBe(404);
    expect((await fetch(`${dash.url}/api/does-not-exist`)).status).toBe(404);
    expect((await fetch(`${dash.url}/api/drafts?status=bogus_status`)).status).toBe(400);
    expect((await fetch(`${dash.url}/api/audit-logs?scope=invalid_scope`)).status).toBe(400);

    // Editing or deleting historical decisions is refused with 405
    expect((await fetch(`${dash.url}/api/approvals`, { method: 'DELETE' })).status).toBe(405);
    expect((await fetch(`${dash.url}/api/approvals`, { method: 'PUT' })).status).toBe(405);

    // Non-JSON POST rejected with 415
    const nonJson = await fetch(`${dash.url}/api/inbox/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-MailOps-Request': '1' },
      body: 'hello',
    });
    expect(nonJson.status).toBe(415);
  });
});

describe('Phase 6 — Localhost Dashboard Security Controls', () => {
  it('enforces strict 127.0.0.1 loopback binding and refuses remote or wildcard hosts', async () => {
    expect(() => assertLocalhostBindHost('0.0.0.0')).toThrow(/127\.0\.0\.1/);
    expect(() => assertLocalhostBindHost('::')).toThrow(/127\.0\.0\.1/);
    expect(() => assertLocalhostBindHost('192.168.1.25')).toThrow(/127\.0\.0\.1/);
    await expect(startDashboardServer({ host: '0.0.0.0', port: 0, dbPath: ':memory:' })).rejects.toThrow(/127\.0\.0\.1/);

    const dash = await startTestDashboard();
    const addr = dash.server.address();
    expect(addr && typeof addr !== 'string' ? addr.address : null).toBe('127.0.0.1');
    expect(dash.host).toBe('127.0.0.1');
  });

  it('blocks DNS-rebinding Host headers, missing CSRF headers, cross-origin POSTs, and oversized payloads', async () => {
    const dash = await startTestDashboard();

    // 1. DNS-rebinding Host header blocked with 403
    const rawResp = await sendRawHttp(
      dash.port,
      'GET /api/overview HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n',
    );
    expect(rawResp).toContain('403');
    expect(rawResp).toContain('FORBIDDEN_HOST');

    // 2. Missing X-MailOps-Request CSRF header blocked with 403
    const noCsrf = await fetch(`${dash.url}/api/inbox/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(noCsrf.status).toBe(403);

    // 3. Cross-origin Origin header blocked with 403
    const crossOrigin = await fetch(`${dash.url}/api/inbox/sync`, {
      method: 'POST',
      headers: apiHeaders({ Origin: 'https://evil.example' }),
      body: '{}',
    });
    expect(crossOrigin.status).toBe(403);

    // 4. Cross-site Sec-Fetch-Site header blocked with 403
    const crossSite = await fetch(`${dash.url}/api/inbox/sync`, {
      method: 'POST',
      headers: apiHeaders({ 'Sec-Fetch-Site': 'cross-site' }),
      body: '{}',
    });
    expect(crossSite.status).toBe(403);

    // 5. Strict Zod payload rejection (extra unauthorized fields)
    const extraFields = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'gmail-msg-sales-01', autoSend: true, autoApprove: true }),
    });
    expect(extraFields.status).toBe(400);

    // 6. Oversized payload (> 64 KiB) rejected with 413
    const huge = await fetch(`${dash.url}/api/drafts/generate`, {
      method: 'POST',
      headers: apiHeaders(),
      body: JSON.stringify({ messageId: 'a'.repeat(70_000) }),
    });
    expect(huge.status).toBe(413);
  });

  it('prevents path traversal and arbitrary file reads on static and API routes', async () => {
    const dash = await startTestDashboard();

    const attacks = [
      '/../package.json',
      '/%2e%2e/package.json',
      '/..%2f..%2fpackage.json',
      '/styles.css%00.png',
      '/..\\package.json',
      '/api/inbox/..%2f..%2fetc',
    ];

    for (const target of attacks) {
      const raw = await sendRawHttp(
        dash.port,
        `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${dash.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(raw.startsWith('HTTP/1.1 400') || raw.startsWith('HTTP/1.1 404')).toBe(true);
      expect(raw).not.toContain('email-operations-agent');
    }

    // Non-allowlisted file returns 404
    expect((await fetch(`${dash.url}/package.json`)).status).toBe(404);
  });

  it('enforces strict CSP / anti-XSS headers, zero innerHTML in frontend JS, and safe handling of XSS email payloads', async () => {
    const xssMsg: RawGmailMessage = {
      id: 'gmail-msg-xss-01',
      threadId: 'gmail-thr-xss-01',
      labelIds: ['INBOX'],
      internalDate: '1796832400000',
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: '"<script>window.__xss=1</script>Buyer" <buyer@xss.example>' },
          { name: 'To', value: 'mailops.sandbox@example.com' },
          { name: 'Subject', value: 'Enterprise pricing <img src=x onerror=alert(1)>' },
        ],
        body: {
          size: 80,
          encoding: 'utf8',
          data: 'How much does the enterprise plan cost? <svg onload=alert(1)>',
        },
      },
    };
    const dash = await startTestDashboard({
      gmailProvider: new MockGmailProvider({ messages: [xssMsg] }),
    });

    // Check strict CSP and security headers on HTML and JS assets
    const htmlRes = await fetch(`${dash.url}/`);
    expect(htmlRes.status).toBe(200);
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');

    // Verify modular static assets (tokens.css and ES modules) are allowlisted and served securely
    const tokensRes = await fetch(`${dash.url}/tokens.css`);
    expect(tokensRes.status).toBe(200);
    expect(tokensRes.headers.get('content-type')).toContain('text/css');
    expect(tokensRes.headers.get('x-content-type-options')).toBe('nosniff');

    const viewModuleRes = await fetch(`${dash.url}/js/views/my-day.js`);
    expect(viewModuleRes.status).toBe(200);
    expect(viewModuleRes.headers.get('content-type')).toContain('application/javascript');
    expect(viewModuleRes.headers.get('content-security-policy') ?? '').toContain("script-src 'self'");

    // Verify ALL frontend JS and HTML assets use zero unsafe DOM injection sinks or inline style attributes
    const publicRoot = path.resolve(process.cwd(), 'src', 'dashboard', 'public');
    const collectFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...collectFiles(full));
        else out.push(full);
      }
      return out;
    };
    const publicFiles = collectFiles(publicRoot);
    const jsFiles = publicFiles.filter((f) => f.endsWith('.js'));
    expect(jsFiles.length).toBeGreaterThanOrEqual(14);
    for (const file of jsFiles) {
      const src = fs.readFileSync(file, 'utf8');
      expect(src, `Unsafe DOM sink found in ${file}`).not.toMatch(
        /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|eval\(|new Function/,
      );
      expect(src, `Inline style attribute found in ${file}`).not.toMatch(/attrs:\s*\{[^}]*\bstyle\s*:/);
    }
    const htmlSrc = fs.readFileSync(path.join(publicRoot, 'index.html'), 'utf8');
    expect(htmlSrc).not.toMatch(/\sstyle\s*=/i);
    expect(htmlSrc).not.toMatch(/<script[^>]*>[^<]+<\/script>/i);

    // API serves XSS payload strictly as application/json with nosniff
    const msgRes = await fetch(`${dash.url}/api/inbox/gmail-msg-xss-01`);
    expect(msgRes.status).toBe(200);
    expect(msgRes.headers.get('content-type')).toContain('application/json');
    expect(msgRes.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('rejects unauthorized approval attempts (invalid actor, missing confirmation, hash mismatch, stale lock) and exposes no secrets or send endpoints', async () => {
    const prevSecret = process.env.MAILOPS_TEST_FAKE_SECRET;
    process.env.MAILOPS_TEST_FAKE_SECRET = 'TOP_SECRET_ENV_VALUE_DO_NOT_LEAK';

    try {
      const dash = await startTestDashboard();

      const gen = (await (
        await fetch(`${dash.url}/api/drafts/generate`, {
          method: 'POST',
          headers: apiHeaders(),
          body: JSON.stringify({ messageId: 'gmail-msg-sales-01' }),
        })
      ).json()) as {
        bundle: { draft: { draftId: string; lockVersion: number }; currentVersion: { contentHash: string } };
      };
      const { draftId, lockVersion } = gen.bundle.draft;
      const { contentHash } = gen.bundle.currentVersion;

      // 1. Missing explicit confirmation rejected (400)
      const noConfirm = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({
          versionNumber: 1,
          expectedContentHash: contentHash,
          actor: 'sufyan.reviewer',
          confirmedExactVersion: false,
        }),
      });
      expect(noConfirm.status).toBe(400);

      // 2. AI/system actor rejected (400 INVALID_ACTOR)
      const aiActor = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({
          versionNumber: 1,
          expectedContentHash: contentHash,
          actor: 'ai',
          confirmedExactVersion: true,
        }),
      });
      expect(aiActor.status).toBe(400);
      expect(((await aiActor.json()) as { error: { code: string } }).error.code).toBe('INVALID_ACTOR');

      // 3. Content hash mismatch rejected (409 CONTENT_HASH_MISMATCH)
      const badHash = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({
          versionNumber: 1,
          expectedContentHash: 'f'.repeat(64),
          actor: 'sufyan.reviewer',
          confirmedExactVersion: true,
        }),
      });
      expect(badHash.status).toBe(409);
      expect(((await badHash.json()) as { error: { code: string } }).error.code).toBe('CONTENT_HASH_MISMATCH');

      // 4. Stale lockVersion rejected (409 CONCURRENT_MODIFICATION)
      const staleLock = await fetch(`${dash.url}/api/drafts/${draftId}/approve`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({
          versionNumber: 1,
          expectedContentHash: contentHash,
          expectedLockVersion: lockVersion + 5,
          actor: 'sufyan.reviewer',
          confirmedExactVersion: true,
        }),
      });
      expect(staleLock.status).toBe(409);
      expect(((await staleLock.json()) as { error: { code: string } }).error.code).toBe('CONCURRENT_MODIFICATION');

      // 5. Settings never expose environment variables or credentials
      const settingsText = await (await fetch(`${dash.url}/api/settings`)).text();
      expect(settingsText).not.toContain('TOP_SECRET_ENV_VALUE_DO_NOT_LEAK');
      expect(settingsText).toContain('"realIntegrationsConnected":false');
      expect(settingsText).toContain('"emailSendingEnabled":false');
      expect(settingsText).toContain('"bindHost":"127.0.0.1"');

      // 6. Zero email-sending endpoints exist
      const sendAttempt = await fetch(`${dash.url}/api/drafts/${draftId}/send`, {
        method: 'POST',
        headers: apiHeaders(),
        body: '{}',
      });
      expect(sendAttempt.status).toBe(404);
      expect('sendEmail' in dash.service).toBe(false);
    } finally {
      if (prevSecret === undefined) delete process.env.MAILOPS_TEST_FAKE_SECRET;
      else process.env.MAILOPS_TEST_FAKE_SECRET = prevSecret;
    }
  });
});
