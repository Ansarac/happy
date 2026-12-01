import { describe, expect, it } from 'vitest';

import { buildSessionMetadata } from '../session-lifecycle';

const config = { serverUrl: 'http://x', happyHomeDir: '/h', privateKeyFile: '', settingsFile: '', daemonStateFile: '' };
const build = (daemon: boolean) =>
  buildSessionMetadata({ cwd: '/p' }, config, { machineId: 'm' }, '1.0.0', { tools: [], slashCommands: [] }, daemon);

// Where the value comes from (HAPPY_STARTED_BY, read once and removed) is covered
// in event-wiring.test.ts.
describe('buildSessionMetadata startedBy', () => {
  it('is terminal when the daemon did not start pi', () => {
    expect(build(false)).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
  });

  it('is daemon when the daemon started pi', () => {
    expect(build(true)).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
  });

  it('does not read the environment itself', () => {
    const original = process.env.HAPPY_STARTED_BY;
    process.env.HAPPY_STARTED_BY = 'daemon';
    try {
      expect(build(false)).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
    } finally {
      if (original === undefined) {
        delete process.env.HAPPY_STARTED_BY;
      } else {
        process.env.HAPPY_STARTED_BY = original;
      }
    }
  });
});
