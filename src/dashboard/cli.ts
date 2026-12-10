/**
 * Localhost Operations Dashboard CLI launcher.
 *
 *   npm run dashboard
 *   npm run dashboard -- --port 4173 --db .data/mailops.sqlite
 *
 * Strictly binds ONLY to 127.0.0.1 (never exposed to remote interfaces).
 * Runs completely offline with deterministic mock Gmail and mock AI providers.
 */
import 'reflect-metadata';
import { DEFAULT_DB_PATH } from '../persistence/sqlite-store';
import { DASHBOARD_BIND_HOST, DEFAULT_DASHBOARD_PORT, startDashboardServer } from './server';

function parseArgs(argv: string[]): { port: number; dbPath: string } {
  let port = Number(process.env.MAILOPS_DASHBOARD_PORT ?? DEFAULT_DASHBOARD_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    port = DEFAULT_DASHBOARD_PORT;
  }
  let dbPath = process.env.MAILOPS_DB_PATH?.trim() || DEFAULT_DB_PATH;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
      }
    } else if (arg === '--db' && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (arg === '--host' && argv[i + 1]) {
      const requestedHost = argv[++i];
      if (requestedHost !== DASHBOARD_BIND_HOST) {
        throw new Error(
          `Refused --host "${requestedHost}". Hazel MailOps dashboard binds strictly to ${DASHBOARD_BIND_HOST}.`,
        );
      }
    }
  }
  return { port, dbPath };
}

async function main(): Promise<void> {
  const { port, dbPath } = parseArgs(process.argv.slice(2));
  const running = await startDashboardServer({
    host: DASHBOARD_BIND_HOST,
    port,
    dbPath,
  });

  console.log('\nHazel MailOps — Local Operations Dashboard');
  console.log('='.repeat(64));
  console.log(`  URL        : ${running.url}`);
  console.log(`  Bind host  : ${running.host} (localhost-only)`);
  console.log(`  Mode       : OFFLINE MOCK | SIMULATION ONLY | NO EMAILS SENT`);
  console.log(`  Database   : ${dbPath === ':memory:' ? ':memory:' : dbPath}`);
  console.log('='.repeat(64));
  console.log('Press Ctrl+C to stop the local dashboard server.\n');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}; shutting down local dashboard cleanly...`);
    await running.close();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('Failed to start Hazel MailOps dashboard:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
