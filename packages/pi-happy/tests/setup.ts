// pi-happy keeps its runtime on globalThis (one per pi process) so a Happy session
// survives the extension factory re-running on /new, /resume, /fork and reload.
// Tests build many extensions in one process, so start each test from a clean slate.
import { beforeEach } from 'vitest';

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-happy.process-runtime')];
});
