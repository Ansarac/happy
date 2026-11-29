import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

describe.sequential('pi-happy integration: inbound messages', () => {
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

  it('decrypts inbound mobile messages and routes them as follow-up or steering input', async () => {
    const fixture = await createHappyHomeFixture({
      secret,
      token,
      machineId: 'machine-inbound',
      daemonPort: daemonServer!.httpPort,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const harness = createPiHarness({ cwd: fixture.projectDir });
    piHappyExtension(harness.pi);

    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);

    const session = server!.getLastSession();
    await server!.waitForSocketConnection(session.id);
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');

    server!.emitIncomingUserMessage(session.id, 'Message from phone');

    await waitFor(
      () => harness.sentUserMessages.some(message => message.content === 'Message from phone' && !message.options),
      10_000,
      20,
      'Expected idle inbound message to trigger a follow-up turn',
    );

    expect(harness.notifications).toContainEqual({
      message: '📱 Message from Happy',
      level: 'info',
    });

    harness.sentUserMessages.length = 0;
    (harness.ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValue(false);

    server!.emitIncomingUserMessage(session.id, 'Steer the current turn');

    await waitFor(
      () => harness.sentUserMessages.some(message => message.content === 'Steer the current turn' && message.options?.deliverAs === 'steer'),
      10_000,
      20,
      'Expected non-idle inbound message to be delivered as steer',
    );

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('downloads and decrypts preceding file events: images inline, other files into .happy/attachments/', async () => {
    const fixture = await createHappyHomeFixture({
      secret,
      token,
      machineId: 'machine-inbound-att',
      daemonPort: daemonServer!.httpPort,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const harness = createPiHarness({
      cwd: fixture.projectDir,
      model: { name: 'opus', provider: 'anthropic', id: 'opus', input: ['text', 'image'] },
    });
    piHappyExtension(harness.pi);

    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);

    const session = server!.getLastSession();
    await server!.waitForSocketConnection(session.id);
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nhello');

    // Image-only send (empty text) still delivers.
    server!.emitIncomingAttachment(session.id, { name: 'shot.png', data: pngBytes, image: { width: 100, height: 80 } });
    server!.emitIncomingUserMessage(session.id, '');

    await waitFor(() => harness.sentUserMessages.length === 1, 10_000, 20, 'Expected image-only message');
    expect(harness.sentUserMessages[0]!.content).toEqual([
      { type: 'text', text: '' },
      { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
    ]);

    // File + image + caption: image goes inline, file lands in .happy/attachments/.
    server!.emitIncomingAttachment(session.id, { name: 'shot.png', data: pngBytes });
    server!.emitIncomingAttachment(session.id, { name: 'notes.pdf', data: pdfBytes });
    server!.emitIncomingUserMessage(session.id, 'Read the PDF and check the screenshot');

    await waitFor(() => harness.sentUserMessages.length === 2, 10_000, 20, 'Expected mixed attachment message');
    expect(harness.sentUserMessages[1]!.content).toEqual([
      {
        type: 'text',
        text: 'Read the PDF and check the screenshot\n\n[Attached file saved to .happy/attachments/notes.pdf]',
      },
      { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
    ]);

    const onDisk = await readFile(join(fixture.projectDir, '.happy', 'attachments', 'notes.pdf'));
    expect(new Uint8Array(onDisk)).toEqual(pdfBytes);

    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });
});
