// pi-happy keeps its runtime on globalThis (one per pi process) so a Happy session
// survives the extension factory re-running on /new, /resume, /fork and reload.
// Tests build many extensions in one process, so start each test from a clean slate.
import { beforeEach } from 'vitest';

//
// pi-happy is opt-in and reads PI_HAPPY once per runtime, then deletes it. Tests of
// the bridge itself run opted in; the opt-in tests delete PI_HAPPY (or set the flag).
beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-happy.process-runtime')];
  process.env.PI_HAPPY = '1';
});

// killPiSession falls back to SIGTERM on its own process when pi does not exit.
// A test that exercises killSession leaves that timer behind; if it fired in the
// test runner it would kill the runner. Swallow SIGTERM aimed at ourselves.
const realKill = process.kill.bind(process);
process.kill = ((pid: number, signal?: string | number) =>
  pid === process.pid && signal === 'SIGTERM' ? true : realKill(pid, signal)) as typeof process.kill;
