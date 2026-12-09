import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeBase64, getRandomBytes } from 'happy-agent/encryption';

import piHappyExtension from '../../extensions/index';
import { STATUS_CONNECTED, STATUS_TICKET_FAILED } from '../../extensions/ui';
import { MockHappyServer, waitFor } from '../mock-happy-server';
import {
  createHappyHomeFixture,
  createPiHarness,
  MockDaemonServer,
  setHappyTestEnv,
} from './test-helpers';

const TICKET = 'a1'.repeat(32);
const REPORT_TOKEN = 'b2'.repeat(32);

describe.sequential('pi-happy integration: session ticket and daemon report auth', () => {
  const token = 'integration-token';
  const secret = getRandomBytes(32);

  let server: MockHappyServer;
  let daemonServer: MockDaemonServer;
  let restoreEnv: (() => void) | null = null;
  let cleanupFixture: (() => Promise<void>) | null = null;

  beforeEach(async () => {
    daemonServer = new MockDaemonServer();
    await daemonServer.start();
    server = new MockHappyServer({ token, secret });
    await server.start();
  });

  afterEach(async () => {
    delete process.env.HAPPY_SESSION_TICKET;
    delete process.env.HAPPY_DAEMON_PORT;
    restoreEnv?.();
    restoreEnv = null;
    await server.stop();
    await daemonServer.stop();
    await cleanupFixture?.();
    cleanupFixture = null;
  });

  /** A happy home that would give wrong answers if anything read it. */
  async function poisonedHome(extra: { withCredentials?: boolean } = {}) {
    const fixture = await createHappyHomeFixture({
      secret: getRandomBytes(32),
      token: 'POISON-token',
      machineId: 'POISON-machine',
      daemonPort: 1,
      controlToken: 'POISON-control-token',
      ...extra,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, 'http://poison.invalid');
    return fixture;
  }

  it('ticket mode: removes the ticket from the environment at load, then runs on the daemon\'s answer alone', async () => {
    const fixture = await poisonedHome();
    daemonServer.ticketResponse = {
      credentials: { token, secret: encodeBase64(secret) },
      serverUrl: server.serverUrl,
      machineId: 'machine-from-ticket',
      reportToken: REPORT_TOKEN,
      hostPid: 4242,
    };
    process.env.HAPPY_SESSION_TICKET = TICKET;
    process.env.HAPPY_DAEMON_PORT = String(daemonServer.httpPort);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    // Synchronously, before pi has dispatched anything or anything awaited.
    expect(process.env.HAPPY_SESSION_TICKET).toBeUndefined();
    expect(process.env.HAPPY_DAEMON_PORT).toBeUndefined();

    await harness.dispatch('session_start', { reason: 'startup' });
    await server.waitForCreatedSessions(1);
    const session = server.getLastSession();
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');
    await waitFor(() => daemonServer.notifications.length === 1, 10_000, 20, 'Expected daemon notification');

    expect(daemonServer.ticketRequests).toEqual([{ ticket: TICKET }]);
    // The daemon's tracked pid, not pi's own (which a pid namespace makes meaningless).
    expect(session.metadata).toMatchObject({ machineId: 'machine-from-ticket', flavor: 'pi', hostPid: 4242 });
    const report = daemonServer.notifications[0];
    expect(report.sessionId).toBe(session.id);
    expect(report.headers?.['x-happy-report-token']).toBe(REPORT_TOKEN);
    expect(report.headers?.authorization).toBeUndefined();

    // /new gets a second session without a second exchange, and reports the same way.
    await harness.dispatch('session_start', { reason: 'new' });
    await waitFor(() => daemonServer.notifications.length === 2, 10_000, 20, 'Expected second notification');
    expect(daemonServer.ticketRequests).toHaveLength(1);
    expect(daemonServer.notifications[1].headers?.['x-happy-report-token']).toBe(REPORT_TOKEN);
  });

  it('ticket mode: a failed exchange is a loud error, and the files are not used instead', async () => {
    // Valid files that would work, were they read.
    const fixture = await createHappyHomeFixture({ secret, token, machineId: 'from-file', daemonPort: daemonServer.httpPort, controlToken: 'file-control-token' });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server.serverUrl);
    daemonServer.ticketResponse = null; // 401
    process.env.HAPPY_SESSION_TICKET = TICKET;
    process.env.HAPPY_DAEMON_PORT = String(daemonServer.httpPort);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });

    expect(harness.latestStatus()).toBe(STATUS_TICKET_FAILED);
    const error = harness.notifications.find(n => n.level === 'error');
    expect(error?.message).toContain(STATUS_TICKET_FAILED);
    expect(error?.message).not.toContain(TICKET);
    expect(server.createdSessions).toHaveLength(0);
    expect(daemonServer.notifications).toHaveLength(0);
  });

  it('file mode: reports to the daemon with the control token from daemon.control.json as a bearer', async () => {
    const fixture = await createHappyHomeFixture({
      secret, token, machineId: 'machine-file', daemonPort: daemonServer.httpPort, controlToken: 'control-token-123',
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await waitFor(() => daemonServer.notifications.length === 1, 10_000, 20, 'Expected daemon notification');

    const report = daemonServer.notifications[0];
    expect(report.headers?.authorization).toBe('Bearer control-token-123');
    expect(report.headers?.['x-happy-report-token']).toBeUndefined();
    expect(daemonServer.ticketRequests).toHaveLength(0);
  });

  it('file mode: still finds a legacy daemon.state.json when there is no daemon.control.json', async () => {
    const fixture = await createHappyHomeFixture({
      secret, token, daemonPort: daemonServer.httpPort, daemonStateFile: 'legacy',
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await waitFor(() => daemonServer.notifications.length === 1, 10_000, 20, 'Expected daemon notification');
    expect(daemonServer.notifications[0].headers?.authorization).toBeUndefined();
  });

  it('file mode: daemon.control.json wins over a stale daemon.state.json', async () => {
    const fixture = await createHappyHomeFixture({
      secret, token, daemonPort: daemonServer.httpPort, controlToken: 'fresh-token',
    });
    cleanupFixture = fixture.cleanup;
    await writeFile(join(fixture.happyHomeDir, 'daemon.state.json'), JSON.stringify({ httpPort: 1 }), 'utf8');
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await waitFor(() => daemonServer.notifications.length === 1, 10_000, 20, 'Expected daemon notification');
    expect(daemonServer.notifications[0].headers?.authorization).toBe('Bearer fresh-token');
  });

  it('file mode: sends no Authorization header when the daemon state has no control token', async () => {
    const fixture = await createHappyHomeFixture({ secret, token, daemonPort: daemonServer.httpPort });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await waitFor(() => daemonServer.notifications.length === 1, 10_000, 20, 'Expected daemon notification');
    expect(daemonServer.notifications[0].headers?.authorization).toBeUndefined();
  });
});
