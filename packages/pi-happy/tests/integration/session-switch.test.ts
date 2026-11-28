import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRandomBytes } from 'happy-agent/encryption';

import piHappyExtension from '../../extensions/index';
import { STATUS_CONNECTED } from '../../extensions/ui';
import { MockHappyServer, waitFor } from '../mock-happy-server';
import {
  createHappyHomeFixture,
  createPiHarness,
  MockDaemonServer,
  setHappyTestEnv,
} from './test-helpers';

describe.sequential('pi-happy integration: session switching', () => {
  const token = 'integration-token';
  const secret = getRandomBytes(32);

  let server: MockHappyServer | null = null;
  let daemonServer: MockDaemonServer | null = null;
  let restoreEnv: (() => void) | null = null;
  let cleanupFixture: (() => Promise<void>) | null = null;

  beforeEach(async () => {
    daemonServer = new MockDaemonServer();
    await daemonServer.start();

    server = new MockHappyServer({ token, secret });
    await server.start();
  });

  afterEach(async () => {
    restoreEnv?.();
    restoreEnv = null;

    if (server) {
      await server.stop();
      server = null;
    }

    if (daemonServer) {
      await daemonServer.stop();
      daemonServer = null;
    }

    if (cleanupFixture) {
      await cleanupFixture();
      cleanupFixture = null;
    }
  });

  it('archives the old Happy session, creates a new one, and notifies the daemon twice', async () => {
    const fixture = await createHappyHomeFixture({
      secret,
      token,
      machineId: 'machine-session-switch',
      daemonPort: daemonServer!.httpPort,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);

    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);
    const firstSession = server!.getLastSession();
    await server!.waitForSocketConnection(firstSession.id);
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status for first session');

    await harness.dispatch('session_start', { reason: 'new' });

    await server!.waitForCreatedSessions(2);
    const secondSession = server!.getLastSession();
    await server!.waitForSocketConnection(secondSession.id);
    await waitFor(() => daemonServer!.notifications.length === 2, 10_000, 20, 'Expected two daemon notifications');

    expect(firstSession.id).not.toBe(secondSession.id);
    expect(firstSession.metadata.lifecycleState).toBe('archived');
    expect(firstSession.sessionEndEvents).toHaveLength(1);
    expect(daemonServer!.notifications.map(notification => notification.sessionId)).toEqual([
      firstSession.id,
      secondSession.id,
    ]);

    await harness.dispatch('turn_start', { turnIndex: 1 });
    await waitFor(
      () => server!.getSessionEnvelopes(secondSession.id).length >= 1,
      10_000,
      20,
      'Expected outbound traffic on the new session',
    );
    expect(server!.getSessionEnvelopes(secondSession.id)[0]).toMatchObject({
      ev: { t: 'turn-start' },
    });

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('keeps the same Happy session across a reload, even though pi re-runs the extension factory', async () => {
    const fixture = await createHappyHomeFixture({
      secret,
      token,
      machineId: 'machine-reload',
      daemonPort: daemonServer!.httpPort,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const before = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(before.pi);
    await before.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);
    const session = server!.getLastSession();
    await server!.waitForSocketConnection(session.id);
    await waitFor(() => before.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');

    await before.dispatch('session_shutdown', { reason: 'reload' });

    // pi builds a new extension runtime: new factory run, new pi API, new ctx.
    const after = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(after.pi);
    await after.dispatch('session_start', { reason: 'reload' });

    await after.dispatch('turn_start', { turnIndex: 1 });
    await waitFor(
      () => server!.getSessionEnvelopes(session.id).some(envelope => envelope.ev.t === 'turn-start'),
      10_000, 20, 'Expected outbound traffic on the same session after reload',
    );
    expect(server!.createdSessions).toHaveLength(1);
    expect(session.metadata.lifecycleState).not.toBe('archived');
    expect(session.sessionEndEvents).toHaveLength(0);

    server!.emitIncomingUserMessage(session.id, 'after reload');
    await waitFor(() => after.sentUserMessages.length === 1, 10_000, 20, 'Expected the phone message in the new pi');
    expect(before.sentUserMessages).toHaveLength(0);

    await after.dispatch('session_shutdown', { reason: 'quit' });
    await waitFor(() => session.sessionEndEvents.length === 1, 10_000, 20, 'Expected session-end on quit');
    expect(session.metadata.lifecycleState).toBe('archived');
  });
});
