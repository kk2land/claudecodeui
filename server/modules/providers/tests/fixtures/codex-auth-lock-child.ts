import { createInterface } from 'node:readline';

import { CodexAuthCoordinator } from '@/modules/providers/list/codex/codex-auth-coordinator.js';

/**
 * Independent OS process used by the shared-auth lock test. `start()` elects
 * on the cadence with no chat demand, reports the result, and holds the SQLite
 * transaction until the parent writes `release`.
 */
const [authPath, lockRoot] = process.argv.slice(2);
if (!authPath || !lockRoot) throw new Error('authPath and lockRoot are required');

const report = (event: string) => {
  process.stdout.write(`${JSON.stringify({ event, canonicalAuthPath: coordinator.canonicalAuthPath })}\n`);
};

const coordinator = new CodexAuthCoordinator({ authPath, lockRoot, cadenceMs: 20 });
await coordinator.start();
report(coordinator.describe().transactionHeld ? 'locked' : 'busy');
if (!coordinator.describe().transactionHeld) {
  const deadline = Date.now() + 10_000;
  while (!coordinator.describe().transactionHeld && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  report(coordinator.describe().transactionHeld ? 'acquired' : 'timeout');
}

const lines = createInterface({ input: process.stdin });
await new Promise<void>((resolve) => {
  lines.once('line', () => resolve());
});
lines.close();
await coordinator.close();
