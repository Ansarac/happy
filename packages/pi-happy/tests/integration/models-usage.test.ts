import { sessionEnvelopeSchema } from '@slopus/happy-wire';
import { getRandomBytes } from 'happy-agent/encryption';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import piHappyExtension from '../../extensions/index';
import { STATUS_CONNECTED } from '../../extensions/ui';
import type { PiHappyModelLike } from '../../extensions/types';
import { MockHappyServer, waitFor } from '../mock-happy-server';
import {
  createHappyHomeFixture,
  createPiHarness,
  MockDaemonServer,
  setHappyTestEnv,
} from './test-helpers';

const opus: PiHappyModelLike = { name: 'Claude Opus', id: 'opus', provider: 'anthropic', contextWindow: 200_000, reasoning: true };
const mini: PiHappyModelLike = { name: 'Mini', id: 'mini', provider: 'openai', contextWindow: 128_000, reasoning: false };

/** The shape the Android app accepts: one malformed entry and it drops all metadata. */
function expectAppAcceptsModelMetadata(metadata: Record<string, any>): void {
  expect(Array.isArray(metadata.models)).toBe(true);
  expect(metadata.models.length).toBeLessThanOrEqual(200);
  for (const entry of metadata.models) {
    expect(Object.keys(entry).sort()).toEqual(
      ['code', 'contextWindow', 'defaultThinkingLevel', 'providerName', 'thinkingLevels', 'value'].sort(),
    );
    expect(typeof entry.code).toBe('string');
    expect(typeof entry.value).toBe('string');
    expect(typeof entry.providerName).toBe('string');
    expect(Number.isInteger(entry.contextWindow) && entry.contextWindow > 0).toBe(true);
    expect(entry.thinkingLevels.every((level: unknown) => typeof level === 'string')).toBe(true);
    expect(entry.thinkingLevels).toContain(entry.defaultThinkingLevel);
  }
  expect(metadata.thoughtLevels.every((level: any) => typeof level.code === 'string' && typeof level.value === 'string')).toBe(true);
  expect(metadata.thoughtLevels.map((level: any) => level.code)).toContain(metadata.currentThoughtLevelCode);
  expect(metadata.models.map((entry: any) => entry.code)).toContain(metadata.currentModelCode);
  expect(metadata).not.toHaveProperty('operatingModes');
  expect(metadata).not.toHaveProperty('reasoning');
  const modelFields = JSON.stringify([metadata.currentModelCode, metadata.models, metadata.thoughtLevels, metadata.currentThoughtLevelCode]);
  expect(modelFields).not.toContain('null');
}

describe.sequential('pi-happy integration: daemon start, models, thinking, usage and kill', () => {
  const token = 'integration-token';
  const secret = getRandomBytes(32);

  let server: MockHappyServer | null = null;
  let daemonServer: MockDaemonServer | null = null;
  let restoreEnv: (() => void) | null = null;
  let cleanupFixture: (() => Promise<void>) | null = null;
  const previousStartedBy = process.env.HAPPY_STARTED_BY;

  beforeEach(async () => {
    daemonServer = new MockDaemonServer();
    await daemonServer.start();
    server = new MockHappyServer({ token, secret });
    await server.start();
  });

  afterEach(async () => {
    if (previousStartedBy === undefined) {
      delete process.env.HAPPY_STARTED_BY;
    } else {
      process.env.HAPPY_STARTED_BY = previousStartedBy;
    }
    restoreEnv?.();
    restoreEnv = null;
    await server?.stop();
    server = null;
    await daemonServer?.stop();
    daemonServer = null;
    await cleanupFixture?.();
    cleanupFixture = null;
  });

  async function startSession() {
    const fixture = await createHappyHomeFixture({
      secret, token, machineId: 'machine-models', daemonPort: daemonServer!.httpPort,
    });
    cleanupFixture = fixture.cleanup;
    restoreEnv = setHappyTestEnv(fixture.happyHomeDir, server!.serverUrl);

    const state = { model: opus, level: 'medium' };
    const calls: string[] = [];
    const harness = createPiHarness({ cwd: fixture.projectDir });
    Object.assign(harness.pi, {
      setModel: vi.fn(async (model: PiHappyModelLike) => { calls.push(`setModel:${model.id}`); state.model = model; state.level = 'off'; return true; }),
      getThinkingLevel: vi.fn(() => state.level),
      setThinkingLevel: vi.fn((level: string) => { calls.push(`level:${level}`); state.level = level; }),
    });
    harness.sendUserMessage.mockImplementation((text: string) => { calls.push(`send:${text}`); });
    Object.assign(harness.ctx, { modelRegistry: { getAvailable: () => [opus, mini] }, scopedModels: [] });
    Object.defineProperty(harness.ctx, 'model', { get: () => state.model, configurable: true });

    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(1);
    const session = server!.getLastSession();
    await server!.waitForSocketConnection(session.id);
    await waitFor(() => harness.latestStatus() === STATUS_CONNECTED, 10_000, 20, 'Expected connected status');
    return { harness, session, state, calls };
  }

  it('creates a terminal-started session by default and a daemon-started one with HAPPY_STARTED_BY=daemon', async () => {
    delete process.env.HAPPY_STARTED_BY;
    const terminal = await startSession();
    expect(terminal.session.metadata).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
    await terminal.harness.dispatch('session_shutdown', { reason: 'quit' });

    // A new pi process: the runtime (and the startup environment read) starts over.
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-happy.process-runtime')];
    process.env.HAPPY_STARTED_BY = 'daemon';
    process.env.PI_HAPPY = '1';
    const harness = createPiHarness();
    piHappyExtension(harness.pi);
    await harness.dispatch('session_start', { reason: 'startup' });
    await server!.waitForCreatedSessions(2);
    const session = server!.getLastSession();
    expect(session.metadata).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
    await waitFor(() => daemonServer!.notifications.length >= 2, 10_000, 20, 'Expected the daemon to be notified');
    expect(daemonServer!.notifications.at(-1)!.metadata).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('publishes models, thinking levels and the current selection, and republishes on model switch', async () => {
    const { harness, session, state } = await startSession();

    expectAppAcceptsModelMetadata(session.metadata);
    expect(session.metadata).toMatchObject({
      currentModelCode: 'anthropic/opus',
      currentThoughtLevelCode: 'medium',
    });
    expect((session.metadata as any).models.map((entry: any) => entry.code)).toEqual(['anthropic/opus', 'openai/mini']);

    state.model = mini;
    state.level = 'off';
    await harness.dispatch('model_select', { model: mini, previousModel: opus, source: 'set' });
    await waitFor(
      () => (server!.getSession(session.id).metadata as any).currentModelCode === 'openai/mini',
      10_000, 20, 'Expected the model switch on the server',
    );
    const after = server!.getSession(session.id).metadata as any;
    expectAppAcceptsModelMetadata(after);
    expect(after.thoughtLevels).toEqual([{ code: 'off', value: 'Off' }]);
    expect(after.currentThoughtLevelCode).toBe('off');

    state.model = opus;
    state.level = 'high';
    await harness.dispatch('thinking_level_select', { level: 'high', previousLevel: 'off' });
    await waitFor(
      () => (server!.getSession(session.id).metadata as any).currentThoughtLevelCode === 'high',
      10_000, 20, 'Expected the level change on the server',
    );
    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('applies meta.model and meta.effort from a phone message before delivering it', async () => {
    const { harness, session, calls } = await startSession();

    server!.emitIncomingUserMessage(session.id, 'switch please', {
      sentFrom: 'android', model: 'openai/mini', effort: 'low', appendSystemPrompt: 'S'.repeat(10_000),
    });
    await waitFor(() => calls.includes('send:switch please'), 10_000, 20, 'Expected the message in pi');
    // mini does not reason: pi clamps 'low' to the 'off' it already has, so no level call.
    expect(calls).toEqual(['setModel:mini', 'send:switch please']);

    server!.emitIncomingUserMessage(session.id, 'think', { model: 'anthropic/opus', effort: 'low' });
    await waitFor(() => calls.includes('send:think'), 10_000, 20, 'Expected the second message in pi');
    expect(calls.slice(2)).toEqual(['setModel:opus', 'level:low', 'send:think']);

    // An unknown model is reported once in the terminal and the text still arrives.
    harness.notifications.length = 0;
    server!.emitIncomingUserMessage(session.id, 'one', { model: 'nope/x' });
    server!.emitIncomingUserMessage(session.id, 'two', { model: 'nope/x' });
    await waitFor(() => calls.includes('send:two'), 10_000, 20, 'Expected both messages in pi');
    expect(calls.slice(-2)).toEqual(['send:one', 'send:two']);
    expect(harness.notifications.filter(entry => entry.level === 'warning')).toHaveLength(1);
    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('sends token usage with the assistant message, schema-valid, never on turn boundaries', async () => {
    const { harness, session } = await startSession();

    await harness.dispatch('agent_start', {});
    await harness.dispatch('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'Working on it.' } });
    await harness.dispatch('message_end', {
      message: {
        role: 'assistant', provider: 'anthropic', model: 'opus',
        usage: { input: 1234.4, output: 56, cacheRead: 7000, cacheWrite: 0, totalTokens: 8290, cost: {} },
      },
    });
    await harness.dispatch('agent_end', { messages: [] });

    await waitFor(
      () => server!.getSessionEnvelopes(session.id).some(envelope => envelope.ev.t === 'turn-end'),
      10_000, 20, 'Expected the turn to end on the server',
    );
    const envelopes = server!.getSessionEnvelopes(session.id);
    for (const envelope of envelopes) {
      expect(() => sessionEnvelopeSchema.parse(envelope)).not.toThrow();
    }

    const withUsage = envelopes.filter(envelope => envelope.usage);
    expect(withUsage).toHaveLength(1);
    expect(withUsage[0]).toMatchObject({
      ev: { t: 'text', text: 'Working on it.' },
      usage: {
        input_tokens: 1234, output_tokens: 56, cache_read_input_tokens: 7000, cache_creation_input_tokens: 0, context_window: 200_000,
      },
    });
    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });

  it('killSession from the phone aborts the running turn, then shuts pi down', async () => {
    const { harness, session } = await startSession();
    const order: string[] = [];
    (harness.ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (harness.ctx.abort as ReturnType<typeof vi.fn>).mockImplementation(() => order.push('abort'));
    (harness.ctx.shutdown as ReturnType<typeof vi.fn>).mockImplementation(() => order.push('shutdown'));

    await server!.waitForRpcRegistration(session.id, 'killSession');
    const response = await server!.callRpc(session.id, 'killSession', {});

    expect(response).toEqual({ success: true });
    expect(order).toEqual(['abort', 'shutdown']);
    await harness.dispatch('session_shutdown', { reason: 'quit' });
  });
});
