import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRandomBytes } from 'happy-agent/encryption';

import piHappyExtension from '../../extensions/index';
import { STATUS_CONNECTED } from '../../extensions/ui';
import { MockHappyServer, waitFor } from '../mock-happy-server';
import {
  createHappyHomeFixture,
  createPiHarness,
  setHappyTestEnv,
} from './test-helpers';

describe.sequential('pi-happy integration: terminal input and tool results', () => {
  const token = 'integration-token';
  const secret = getRandomBytes(32);

  let server: MockHappyServer | null = null;
  let restoreEnv: (() => void) | null = null;
  let cleanupFixture: (() => Promise<void>) | null = null;

  beforeEach(async () => {
    server = new MockHappyServer({ token, secret });
    await server.start();
  });

  afterEach(async () => {
    restoreEnv?.();
    restoreEnv = null;
    await server?.stop();
    server = null;
    await cleanupFixture?.();
    cleanupFixture = null;
  });

  async function startSession() {
    const fixture = await createHappyHomeFixture({ secret, token, machineId: 'machine-input' });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);
    const session = server!.getLastSession();
    await server!.waitForSocketConnection(session.id);
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');
    return { harness, session };
  }

  it('shows a terminal prompt on the phone exactly once and does not loop it back into pi', async () => {
    const { harness, session } = await startSession();

    await harness.dispatch('input', { text: 'typed in the terminal', source: 'interactive' });

    await waitFor(
      () => server!.getSessionEnvelopes(session.id).some(envelope => envelope.role === 'user'),
      10_000, 20, 'Expected the user envelope on the server',
    );
    // Give the echo of our own message time to come back over the socket.
    await new Promise(resolve => setTimeout(resolve, 300));

    const userEnvelopes = server!.getSessionEnvelopes(session.id).filter(envelope => envelope.role === 'user');
    expect(userEnvelopes).toHaveLength(1);
    expect(userEnvelopes[0]).toMatchObject({ role: 'user', ev: { t: 'text', text: 'typed in the terminal' } });
    expect(harness.sentUserMessages).toEqual([]);

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('forwards only the text of a phone message, and the phone message is not mirrored back', async () => {
    const { harness, session } = await startSession();

    server!.emitIncomingUserMessage(session.id, 'from the phone', {
      sentFrom: 'android',
      permissionMode: 'default',
      appendSystemPrompt: 'S'.repeat(20_000),
    });

    await waitFor(() => harness.sentUserMessages.length === 1, 10_000, 20, 'Expected the phone message in pi');
    expect(harness.sentUserMessages).toEqual([{ content: 'from the phone', options: undefined }]);
    expect(harness.sendUserMessage.mock.calls[0]).toEqual(['from the phone']);

    // pi reports it back through `input` with source 'extension'.
    await harness.dispatch('input', { text: 'from the phone', source: 'extension' });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(server!.getSessionEnvelopes(session.id).filter(envelope => envelope.role === 'user')).toHaveLength(0);

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('sends tool output and the error flag to the server', async () => {
    const { harness, session } = await startSession();

    await harness.dispatch('turn_start', { turnIndex: 0 });
    await harness.dispatch('tool_execution_start', { toolCallId: 't1', toolName: 'bash', args: { command: 'false' } });
    await harness.dispatch('tool_execution_end', {
      toolCallId: 't1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'exit code 1' }] },
      isError: true,
    });

    await waitFor(
      () => server!.getSessionEnvelopes(session.id).some(envelope => envelope.ev.t === 'tool-call-end'),
      10_000, 20, 'Expected tool-call-end on the server',
    );
    const end = server!.getSessionEnvelopes(session.id).find(envelope => envelope.ev.t === 'tool-call-end')!;
    expect(end.ev).toMatchObject({ result: 'exit code 1', isError: true });
    expect(end.turn).toBeTruthy();

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });
});
