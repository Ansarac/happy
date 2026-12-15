import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiHappyCredentials } from '../credentials';
import type { HappySessionClientLike } from '../offline-stub';
import type {
  PiExtensionApiLike,
  PiHappyEventMap,
  PiHappyExtensionContext,
  PiHappyModelSelectEvent,
} from '../types';
import { ConnectionState } from '../types';

const { mockCreateWithOfflineFallback, mockLoadConfig, mockLoadCredentials, mockLoadSettings, mockAxiosPost } = vi.hoisted(() => ({
  mockCreateWithOfflineFallback: vi.fn(),
  mockLoadConfig: vi.fn(),
  mockLoadCredentials: vi.fn(),
  mockLoadSettings: vi.fn(),
  mockAxiosPost: vi.fn(),
}));

vi.mock('../happy-session-client', () => ({
  HappySessionClient: {
    createWithOfflineFallback: mockCreateWithOfflineFallback,
  },
}));

vi.mock('../config', () => ({
  loadConfig: mockLoadConfig,
}));

vi.mock('../credentials', () => ({
  loadCredentials: mockLoadCredentials,
}));

vi.mock('../settings', () => ({
  loadSettings: mockLoadSettings,
}));

vi.mock('axios', () => ({
  default: {
    post: mockAxiosPost,
  },
}));

import piHappyExtension, {
  inferRunEndStatus,
  RELOAD_METADATA_BUDGET_MS,
  PI_HAPPY_CONNECTED_STATUS,
  PI_HAPPY_DISCONNECTED_STATUS,
  PI_HAPPY_NOT_LOGGED_IN_STATUS,
  PI_HAPPY_OFFLINE_STATUS,
  PI_HAPPY_STATUS_KEY,
  PI_HAPPY_SYNC_FAILING_NOTIFICATION,
} from '../index';

type RegisteredHandlers = {
  [K in keyof PiHappyEventMap]?: (event: PiHappyEventMap[K], ctx: PiHappyExtensionContext) => void | Promise<void>;
};

class FakeSessionClient extends EventEmitter implements HappySessionClientLike {
  readonly rpcHandlerManager = {
    registerHandler: vi.fn(),
    unregisterHandler: vi.fn(),
  };

  private userMessageHandler: ((message: any) => void) | null = null;
  private connectionState: ConnectionState;
  private metadata: Record<string, unknown>;
  private agentState: Record<string, unknown> | null;

  readonly sentEnvelopes: any[] = [];
  readonly keepAlive = vi.fn((thinking: boolean, mode?: 'local' | 'remote') => {
    void thinking;
    void mode;
  });
  readonly sendSessionDeath = vi.fn();
  readonly markClosing = vi.fn();
  readonly flush = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => undefined);
  readonly updateLifecycleState = vi.fn(async (state: string) => {
    this.metadata = {
      ...this.metadata,
      lifecycleState: state,
      lifecycleStateSince: Date.now(),
    };
  });
  readonly sendSessionProtocolMessage = vi.fn((envelope: any) => {
    this.sentEnvelopes.push(envelope);
  });
  readonly updateMetadata = vi.fn(async (handler: (metadata: any) => any) => {
    this.metadata = handler(this.metadata);
  });
  readonly updateAgentState = vi.fn(async (handler: (agentState: any) => any) => {
    this.agentState = handler(this.agentState);
  });

  constructor(
    readonly sessionId: string,
    initialState: ConnectionState,
    initialMetadata: Record<string, unknown> = {},
    initialAgentState: Record<string, unknown> | null = null,
  ) {
    super();
    this.connectionState = initialState;
    this.metadata = initialMetadata;
    this.agentState = initialAgentState;
  }

  getMetadata(): Record<string, unknown> {
    return this.metadata;
  }

  getAgentState(): Record<string, unknown> | null {
    return this.agentState;
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  onUserMessage(callback: (message: any) => void): void {
    this.userMessageHandler = callback;
  }

  emitConnectionState(state: ConnectionState): void {
    this.connectionState = state;
    this.emit('connectionState', state);
  }

  deliverUserMessage(text: string, meta?: Record<string, unknown>): void {
    this.userMessageHandler?.({
      role: 'user',
      content: {
        type: 'text',
        text,
      },
      ...(meta ? { meta } : {}),
    });
  }
}

function createCredentials(): PiHappyCredentials {
  return {
    token: 'test-token',
    encryption: {
      type: 'legacy',
      secret: new Uint8Array(32),
    },
    contentKeyPair: {
      publicKey: new Uint8Array(32),
      secretKey: new Uint8Array(64),
    },
  };
}

function createPiApiStub(): {
  pi: PiExtensionApiLike;
  handlers: RegisteredHandlers;
  sendUserMessage: ReturnType<typeof vi.fn>;
  getAllTools: ReturnType<typeof vi.fn>;
  getCommands: ReturnType<typeof vi.fn>;
} {
  const handlers: RegisteredHandlers = {};
  const sendUserMessage = vi.fn();
  const getAllTools = vi.fn(() => [{ name: 'read' }, { name: 'bash' }]);
  const getCommands = vi.fn(() => [{ name: 'help' }, { name: 'compact' }]);
  const flagValues: Record<string, unknown> = {};

  return {
    handlers,
    sendUserMessage,
    getAllTools,
    getCommands,
    pi: {
      on(eventName, handler) {
        handlers[eventName] = handler as never;
      },
      sendUserMessage,
      getAllTools,
      getCommands,
      registerFlag(name, opts) {
        flagValues[name] = opts.default;
      },
      getFlag(name) {
        return flagValues[name];
      },
      registerCommand() {
        // no-op for event wiring tests
      },
    },
  };
}

function createContext(overrides: Partial<PiHappyExtensionContext> = {}): PiHappyExtensionContext {
  return {
    hasUI: true,
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      notify: vi.fn(),
    },
    cwd: '/workspace/project',
    model: { name: 'gpt-5', provider: 'openai', id: 'gpt-5' },
    isIdle: vi.fn(() => true),
    abort: vi.fn(),
    shutdown: vi.fn(),
    ...overrides,
  };
}

describe('pi-happy event wiring', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    // clearAllMocks keeps queued once-values; a test that queues more clients than it uses must not leak them.
    mockCreateWithOfflineFallback.mockReset();
    mockLoadCredentials.mockResolvedValue(createCredentials());
    mockLoadSettings.mockResolvedValue({ machineId: 'machine-123' });
    mockAxiosPost.mockResolvedValue({ data: { status: 'ok' } });
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it('creates a Happy session, bridges outbound and inbound events, syncs metadata, and tears down cleanly', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-event-wiring-'));
    tempDirs.push(tempDir);
    const daemonStateFile = join(tempDir, 'daemon.state.json');
    writeFileSync(daemonStateFile, JSON.stringify({ httpPort: 4321 }));

    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: tempDir,
      privateKeyFile: join(tempDir, 'access.key'),
      settingsFile: join(tempDir, 'settings.json'),
      daemonStateFile,
    });

    let fakeClient: FakeSessionClient | undefined;
    mockCreateWithOfflineFallback.mockImplementation(async (_credentials, _config, _tag, metadata) => {
      fakeClient = new FakeSessionClient('session-123', ConnectionState.Connected, metadata as Record<string, unknown>);
      return fakeClient;
    });

    const { pi, handlers, sendUserMessage } = createPiApiStub();
    const ctx = createContext();

    piHappyExtension(pi);

    await handlers.session_start?.({ reason: 'startup' }, ctx);

    expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
    expect(fakeClient).toBeDefined();
    const client = fakeClient!;
    const [, clientConfig, sessionTag, metadata, agentState] = mockCreateWithOfflineFallback.mock.calls[0]!;
    expect(typeof sessionTag).toBe('string');
    expect(clientConfig).toEqual(expect.objectContaining({
      serverUrl: 'https://server.test',
      cwd: '/workspace/project',
      onAbort: expect.any(Function),
      onShutdown: expect.any(Function),
      onSessionSwap: expect.any(Function),
    }));
    expect(metadata).toMatchObject({
      path: '/workspace/project',
      machineId: 'machine-123',
      flavor: 'pi',
      startedBy: 'terminal',
      hostPid: process.pid,
      happyHomeDir: tempDir,
      happyLibDir: '',
      happyToolsDir: '',
      tools: ['read', 'bash'],
      slashCommands: ['help', 'compact'],
      currentModelCode: 'openai/gpt-5',
    });
    expect(agentState).toEqual({ controlledByUser: false });
    expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_CONNECTED_STATUS);

    expect(mockAxiosPost).toHaveBeenCalledWith(
      'http://127.0.0.1:4321/session-started',
      expect.objectContaining({
        sessionId: 'session-123',
        metadata: expect.objectContaining({
          flavor: 'pi',
          machineId: 'machine-123',
          tools: ['read', 'bash'],
          slashCommands: ['help', 'compact'],
        }),
      }),
      expect.objectContaining({ timeout: 5_000 }),
    );

    await handlers.agent_start?.({}, ctx);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.keepAlive).toHaveBeenCalledWith(true, 'local');

    await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } }, ctx);
    await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: ' world' } }, ctx);
    await handlers.tool_execution_start?.({ toolCallId: 'tool-1', toolName: 'bash', args: { command: 'ls -la' } }, ctx);
    await handlers.tool_execution_end?.({ toolCallId: 'tool-1' }, ctx);
    await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'Done.' } }, ctx);
    await handlers.agent_end?.({
      messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] }],
    }, ctx);

    expect(client.sentEnvelopes.map(envelope => envelope.ev.t)).toEqual([
      'turn-start',
      'text',
      'tool-call-start',
      'tool-call-end',
      'text',
      'turn-end',
    ]);
    expect(client.sentEnvelopes[1]).toMatchObject({ ev: { t: 'text', text: 'Hello world' } });
    expect(client.sentEnvelopes[5]).toMatchObject({ ev: { t: 'turn-end', status: 'completed' } });
    expect(client.keepAlive).toHaveBeenLastCalledWith(false, 'local');

    const modelSelectEvent: PiHappyModelSelectEvent = { model: { name: 'claude-sonnet-4', provider: 'anthropic', id: 'claude-sonnet-4' } };
    await handlers.model_select?.(modelSelectEvent, ctx);
    expect(client.getMetadata()).toMatchObject({ currentModelCode: 'anthropic/claude-sonnet-4' });

    (ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    client.deliverUserMessage('From mobile');
    expect(sendUserMessage).toHaveBeenCalledWith('From mobile');
    expect((ctx.ui.notify as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('📱 Message from Happy', 'info');

    (ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    client.deliverUserMessage('Steer me');
    expect(sendUserMessage).toHaveBeenCalledWith('Steer me', { deliverAs: 'steer' });

    await handlers.session_shutdown?.({ reason: 'quit' }, ctx);
    expect(client.updateLifecycleState).toHaveBeenCalledWith('archived');
    expect(client.sendSessionDeath).toHaveBeenCalledTimes(1);
    expect(client.flush).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
    expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_DISCONNECTED_STATUS);

    client.keepAlive.mockClear();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(client.keepAlive).not.toHaveBeenCalled();
  });

  describe('session lifecycle by reason (pi 1.x)', () => {
    function configure(): { tempDir: string } {
      const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-lifecycle-'));
      tempDirs.push(tempDir);
      const daemonStateFile = join(tempDir, 'daemon.state.json');
      writeFileSync(daemonStateFile, JSON.stringify({ httpPort: 7654 }));

      mockLoadConfig.mockReturnValue({
        serverUrl: 'https://server.test',
        happyHomeDir: tempDir,
        privateKeyFile: join(tempDir, 'access.key'),
        settingsFile: join(tempDir, 'settings.json'),
        daemonStateFile,
      });
      return { tempDir };
    }

    function queueClients(count: number): FakeSessionClient[] {
      const clients = Array.from({ length: count }, (_, index) =>
        new FakeSessionClient(`session-${index + 1}`, ConnectionState.Connected, { flavor: 'pi' }));
      for (const client of clients) {
        mockCreateWithOfflineFallback.mockResolvedValueOnce(client);
      }
      return clients;
    }

    function expectArchived(client: FakeSessionClient): void {
      expect(client.updateLifecycleState).toHaveBeenCalledWith('archived');
      expect(client.sendSessionDeath).toHaveBeenCalledTimes(1);
      expect(client.flush).toHaveBeenCalledTimes(1);
      expect(client.close).toHaveBeenCalledTimes(1);
    }

    function expectUntouched(client: FakeSessionClient): void {
      expect(client.updateLifecycleState).not.toHaveBeenCalled();
      expect(client.sendSessionDeath).not.toHaveBeenCalled();
      expect(client.close).not.toHaveBeenCalled();
    }

    it('startup creates one Happy session and notifies the daemon', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);

      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
      expectUntouched(first!);
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    });

    it.each(['new', 'resume', 'fork'] as const)(
      'session_start %s archives the current Happy session and creates a new one (same process)',
      async reason => {
        configure();
        const [first, second] = queueClients(2);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);
        // pi emits session_shutdown(reason) for the old session before session_start(reason).
        await handlers.session_shutdown?.({ reason }, ctx);
        expectUntouched(first!);
        await handlers.session_start?.({ reason, previousSessionFile: '/s/old.jsonl' }, ctx);

        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(2);
        expectArchived(first!);
        expectUntouched(second!);

        await handlers.agent_start?.({}, ctx);
        expect(first!.sentEnvelopes).toHaveLength(0);
        expect(second!.sentEnvelopes).toHaveLength(1);
        expect(second!.sentEnvelopes[0]).toMatchObject({ ev: { t: 'turn-start' } });

        expect(mockAxiosPost).toHaveBeenCalledTimes(2);
        expect(mockAxiosPost).toHaveBeenNthCalledWith(
          1, 'http://127.0.0.1:7654/session-started', expect.objectContaining({ sessionId: 'session-1' }), expect.any(Object),
        );
        expect(mockAxiosPost).toHaveBeenNthCalledWith(
          2, 'http://127.0.0.1:7654/session-started', expect.objectContaining({ sessionId: 'session-2' }), expect.any(Object),
        );
        expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_CONNECTED_STATUS);
      },
    );

    it('session_shutdown for new/resume/fork/reload does nothing to the Happy session', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);

      for (const reason of ['new', 'resume', 'fork', 'reload'] as const) {
        await handlers.session_shutdown?.({ reason }, ctx);
      }

      expectUntouched(first!);
      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
    });

    it('session_start reload keeps the Happy session and refreshes its metadata', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers, getAllTools } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      await handlers.session_shutdown?.({ reason: 'reload' }, ctx);

      getAllTools.mockReturnValue([{ name: 'read' }, { name: 'bash' }, { name: 'new-tool' }]);
      await handlers.session_start?.({ reason: 'reload' }, ctx);

      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
      expectUntouched(first!);
      expect(first!.getMetadata()).toMatchObject({ tools: ['read', 'bash', 'new-tool'] });

      await handlers.agent_start?.({}, ctx);
      expect(first!.sentEnvelopes).toHaveLength(1);
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    });

    it('session_start reload bounds the metadata refresh', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      first!.updateMetadata.mockClear();
      await handlers.session_shutdown?.({ reason: 'reload' }, ctx);
      await handlers.session_start?.({ reason: 'reload' }, ctx);

      expect(RELOAD_METADATA_BUDGET_MS).toBeGreaterThanOrEqual(3_000);
      expect(RELOAD_METADATA_BUDGET_MS).toBeLessThanOrEqual(5_000);
      expect(first!.updateMetadata).toHaveBeenCalledTimes(1);
      expect(first!.updateMetadata).toHaveBeenCalledWith(expect.any(Function), { budgetMs: RELOAD_METADATA_BUDGET_MS });
    });

    it('session_shutdown quit archives, sends session-end, flushes and closes the client', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      await handlers.session_shutdown?.({ reason: 'quit' }, ctx);

      expectArchived(first!);
      expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_DISCONNECTED_STATUS);
    });

    it('treats a missing reason as startup for session_start and quit for session_shutdown', async () => {
      configure();
      const [first, second] = queueClients(2);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({} as never, ctx);
      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);

      // A second reason-less start is another startup: the open session is archived first.
      await handlers.session_start?.({} as never, ctx);
      expectArchived(first!);
      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(2);

      await handlers.session_shutdown?.({} as never, ctx);
      expectArchived(second!);
    });

    it('does not reconnect on reload after /happy-disconnect', async () => {
      configure();
      const [first] = queueClients(1);
      const { pi, handlers } = createPiApiStub();
      const commands = new Map<string, { handler: (args: string, ctx: PiHappyExtensionContext) => Promise<void> }>();
      pi.registerCommand = ((name: string, opts: never) => { commands.set(name, opts); }) as never;
      const ctx = createContext();

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      await commands.get('happy-disconnect')!.handler('', ctx);
      expectArchived(first!);

      await handlers.session_shutdown?.({ reason: 'reload' }, ctx);
      await handlers.session_start?.({ reason: 'reload' }, ctx);

      expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
    });

    describe('the extension factory re-runs (pi creates a new extension runtime per session)', () => {
      it('reload: the live client is carried to the new factory and keeps its Happy session', async () => {
        configure();
        const [first] = queueClients(1);
        const old = createPiApiStub();
        const oldCtx = createContext();

        piHappyExtension(old.pi);
        await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
        await old.handlers.session_shutdown?.({ reason: 'reload' }, oldCtx);

        // pi invalidates oldCtx / old.pi here; any call on them throws.
        const stale = new Error('This extension ctx is stale after session replacement or reload.');
        (oldCtx.abort as ReturnType<typeof vi.fn>).mockImplementation(() => { throw stale; });
        (oldCtx.isIdle as ReturnType<typeof vi.fn>).mockImplementation(() => { throw stale; });
        old.sendUserMessage.mockImplementation(() => { throw stale; });

        const fresh = createPiApiStub();
        const newCtx = createContext();
        piHappyExtension(fresh.pi);
        await fresh.handlers.session_start?.({ reason: 'reload' }, newCtx);

        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
        expectUntouched(first!);

        // Outbound events from the new runner reach the same Happy client.
        await fresh.handlers.agent_start?.({}, newCtx);
        expect(first!.sentEnvelopes).toHaveLength(1);

        // Phone -> pi goes to the new pi and ctx, never the stale ones.
        first!.deliverUserMessage('after reload');
        expect(fresh.sendUserMessage).toHaveBeenCalledWith('after reload');
        expect(old.sendUserMessage).not.toHaveBeenCalled();

        // Abort / kill from the phone use the new ctx.
        const clientConfig = mockCreateWithOfflineFallback.mock.calls[0]![1];
        await clientConfig.onAbort();
        await clientConfig.onShutdown();
        expect(newCtx.abort).toHaveBeenCalledTimes(1);
        expect(newCtx.shutdown).toHaveBeenCalledTimes(1);
        expect(oldCtx.shutdown).not.toHaveBeenCalled();

        // Quit through the new runner archives the carried-over session.
        await fresh.handlers.session_shutdown?.({ reason: 'quit' }, newCtx);
        expectArchived(first!);
      });

      it("phone dictation asks the live ctx's pi for the databricks key, and nothing between sessions", async () => {
        configure();
        queueClients(1);
        const old = createPiApiStub();
        const oldKey = vi.fn(async () => 'old-key');
        const oldCtx = createContext({ modelRegistry: { getAvailable: () => [], getApiKeyForProvider: oldKey } });

        piHappyExtension(old.pi);
        await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
        const clientConfig = mockCreateWithOfflineFallback.mock.calls[0]![1];
        expect(await clientConfig.getTranscribeToken()).toBe('old-key');
        expect(oldKey).toHaveBeenCalledWith('databricks');

        await old.handlers.session_shutdown?.({ reason: 'reload' }, oldCtx);
        expect(await clientConfig.getTranscribeToken()).toBeUndefined();

        const fresh = createPiApiStub();
        const newCtx = createContext({ modelRegistry: { getAvailable: () => [], getApiKeyForProvider: async () => 'new-key' } });
        piHappyExtension(fresh.pi);
        await fresh.handlers.session_start?.({ reason: 'reload' }, newCtx);
        expect(await clientConfig.getTranscribeToken()).toBe('new-key');
        expect(oldKey).toHaveBeenCalledTimes(1);

        // A pi without getApiKeyForProvider has no key to give.
        newCtx.modelRegistry = { getAvailable: () => [] };
        expect(await clientConfig.getTranscribeToken()).toBeUndefined();
      });

      it.each(['new', 'resume', 'fork'] as const)(
        '%s: the new factory archives the Happy session the old factory created',
        async reason => {
          configure();
          const [first, second] = queueClients(2);
          const old = createPiApiStub();
          const oldCtx = createContext();

          piHappyExtension(old.pi);
          await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
          await old.handlers.session_shutdown?.({ reason }, oldCtx);
          expectUntouched(first!);

          const fresh = createPiApiStub();
          const newCtx = createContext();
          piHappyExtension(fresh.pi);
          await fresh.handlers.session_start?.({ reason }, newCtx);

          expectArchived(first!);
          expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(2);
          expectUntouched(second!);

          // The new session's callbacks use the new ctx.
          const clientConfig = mockCreateWithOfflineFallback.mock.calls[1]![1];
          await clientConfig.onAbort();
          expect(newCtx.abort).toHaveBeenCalledTimes(1);
          expect(oldCtx.abort).not.toHaveBeenCalled();

          second!.deliverUserMessage('hello new session');
          expect(fresh.sendUserMessage).toHaveBeenCalledWith('hello new session');
          expect(old.sendUserMessage).not.toHaveBeenCalled();

          // The new UI status is written through the new ctx.
          expect((newCtx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_CONNECTED_STATUS);
        },
      );

      it('a phone message between session_shutdown and the next session_start never calls the stale pi or ctx', async () => {
        configure();
        const [first] = queueClients(1);
        const old = createPiApiStub();
        const oldCtx = createContext();

        piHappyExtension(old.pi);
        await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
        await old.handlers.session_shutdown?.({ reason: 'new' }, oldCtx);

        expect(() => first!.deliverUserMessage('in the gap')).not.toThrow();

        expect(old.sendUserMessage).not.toHaveBeenCalled();
        expect(oldCtx.isIdle).not.toHaveBeenCalled();
      });
    });
  });

  describe('terminal input to the phone', () => {
    async function start(): Promise<{
      client: FakeSessionClient;
      pi: ReturnType<typeof createPiApiStub>;
      ctx: PiHappyExtensionContext;
    }> {
      const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-input-'));
      tempDirs.push(tempDir);
      mockLoadConfig.mockReturnValue({
        serverUrl: 'https://server.test',
        happyHomeDir: tempDir,
        privateKeyFile: join(tempDir, 'access.key'),
        settingsFile: join(tempDir, 'settings.json'),
        daemonStateFile: join(tempDir, 'daemon.state.json'),
      });
      const client = new FakeSessionClient('session-1', ConnectionState.Connected, { flavor: 'pi' });
      mockCreateWithOfflineFallback.mockResolvedValue(client);

      const pi = createPiApiStub();
      const ctx = createContext();
      piHappyExtension(pi.pi);
      await pi.handlers.session_start?.({ reason: 'startup' }, ctx);
      return { client, pi, ctx };
    }

    it('forwards a prompt typed in the terminal as one user envelope', async () => {
      const { client, pi, ctx } = await start();

      await pi.handlers.input?.({ text: 'fix the build', source: 'interactive' }, ctx);

      expect(client.sentEnvelopes).toHaveLength(1);
      expect(client.sentEnvelopes[0]).toMatchObject({ role: 'user', ev: { t: 'text', text: 'fix the build' } });
      expect(client.sentEnvelopes[0].turn).toBeUndefined();
    });

    it('forwards a steering prompt typed while the agent is streaming, once', async () => {
      const { client, pi, ctx } = await start();
      (ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValue(false);

      await pi.handlers.agent_start?.({}, ctx);
      await pi.handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'Working on it' } }, ctx);
      await pi.handlers.input?.({ text: 'also run the tests', source: 'interactive', streamingBehavior: 'steer' }, ctx);

      expect(client.sentEnvelopes.map(e => [e.role, e.ev.t])).toEqual([
        ['agent', 'turn-start'],
        ['agent', 'text'],
        ['user', 'text'],
      ]);
      expect(client.sentEnvelopes[1]).toMatchObject({ ev: { text: 'Working on it' } });
      expect(client.sentEnvelopes[2]).toMatchObject({ ev: { text: 'also run the tests' } });
    });

    it('does not forward input that did not come from the terminal', async () => {
      const { client, pi, ctx } = await start();

      await pi.handlers.input?.({ text: 'from an extension', source: 'extension' }, ctx);
      await pi.handlers.input?.({ text: 'from rpc', source: 'rpc' }, ctx);

      expect(client.sentEnvelopes).toHaveLength(0);
    });

    it('never echoes a phone message back: pi.sendUserMessage input has source extension', async () => {
      const { client, pi, ctx } = await start();
      // Faithful to pi: sendUserMessage() runs the prompt through the input event with source 'extension'.
      pi.sendUserMessage.mockImplementation((text: string) => {
        void pi.handlers.input?.({ text, source: 'extension' }, ctx);
      });

      client.deliverUserMessage('typed on the phone');
      await Promise.resolve();

      expect(pi.sendUserMessage).toHaveBeenCalledWith('typed on the phone');
      expect(client.sentEnvelopes).toHaveLength(0);

      // ...while a terminal prompt right after still goes out, exactly once.
      await pi.handlers.input?.({ text: 'typed in the terminal', source: 'interactive' }, ctx);
      expect(client.sentEnvelopes).toHaveLength(1);
    });

    it('ignores empty input and sends nothing without a session', async () => {
      const { client, pi, ctx } = await start();

      await pi.handlers.input?.({ text: '', source: 'interactive' }, ctx);
      expect(client.sentEnvelopes).toHaveLength(0);

      await pi.handlers.session_shutdown?.({ reason: 'quit' }, ctx);
      client.sentEnvelopes.length = 0;
      await pi.handlers.input?.({ text: 'after shutdown', source: 'interactive' }, ctx);
      expect(client.sentEnvelopes).toHaveLength(0);
    });

    it('forwards only the text of a phone message to pi, never its meta', async () => {
      const { client, pi } = await start();

      client.deliverUserMessage('run the tests', {
        sentFrom: 'android',
        permissionMode: 'default',
        appendSystemPrompt: 'X'.repeat(50_000),
        model: 'claude',
      });

      expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(pi.sendUserMessage.mock.calls[0]).toEqual(['run the tests']);

      (pi.sendUserMessage as ReturnType<typeof vi.fn>).mockClear();
      client.deliverUserMessage('steer please', { appendSystemPrompt: 'Y'.repeat(100) });
      // idle in this stub, so no options at all; with a busy agent only deliverAs is passed
      expect(pi.sendUserMessage.mock.calls[0]).toEqual(['steer please']);
    });
  });

  describe('tool results and turns', () => {
    async function start(): Promise<{ client: FakeSessionClient; handlers: RegisteredHandlers; ctx: PiHappyExtensionContext }> {
      const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-tools-'));
      tempDirs.push(tempDir);
      mockLoadConfig.mockReturnValue({
        serverUrl: 'https://server.test',
        happyHomeDir: tempDir,
        privateKeyFile: join(tempDir, 'access.key'),
        settingsFile: join(tempDir, 'settings.json'),
        daemonStateFile: join(tempDir, 'daemon.state.json'),
      });
      const client = new FakeSessionClient('session-1', ConnectionState.Connected, { flavor: 'pi' });
      mockCreateWithOfflineFallback.mockResolvedValue(client);
      const { pi, handlers } = createPiApiStub();
      const ctx = createContext();
      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      return { client, handlers, ctx };
    }

    it('sends the tool output and error flag on tool-call-end', async () => {
      const { client, handlers, ctx } = await start();

      await handlers.agent_start?.({}, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'bash', args: { command: 'cat nope' } }, ctx);
      await handlers.tool_execution_end?.({
        toolCallId: 't1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'cat: nope: No such file or directory' }] },
        isError: true,
      }, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 't2', toolName: 'read', args: { path: 'a.txt' } }, ctx);
      await handlers.tool_execution_end?.({
        toolCallId: 't2',
        toolName: 'read',
        result: { content: [{ type: 'text', text: 'contents' }] },
        isError: false,
      }, ctx);

      const ends = client.sentEnvelopes.filter(e => e.ev.t === 'tool-call-end');
      expect(ends[0].ev).toMatchObject({ result: 'cat: nope: No such file or directory', isError: true });
      expect(ends[1].ev).toEqual({ t: 'tool-call-end', call: ends[1].ev.call, result: 'contents' });
    });

    it('does not send cards for nested tool calls', async () => {
      const { client, handlers, ctx } = await start();

      await handlers.agent_start?.({}, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 'p', toolName: 'execute', args: {} }, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 'c', toolName: 'read', args: {}, parentToolCallId: 'p' }, ctx);
      await handlers.tool_execution_end?.({ toolCallId: 'c', toolName: 'read', result: 'x', isError: false, parentToolCallId: 'p' }, ctx);
      await handlers.tool_execution_end?.({ toolCallId: 'p', toolName: 'execute', result: 'done', isError: false }, ctx);

      expect(client.sentEnvelopes.map(e => e.ev.t)).toEqual(['turn-start', 'tool-call-start', 'tool-call-end']);
    });

    it('every agent envelope carries a turn, even when the client joined mid-turn', async () => {
      const { client, handlers, ctx } = await start();

      // No agent_start seen (e.g. /happy-connect or a session created mid-turn).
      await handlers.message_update?.({ assistantMessageEvent: { type: 'thinking_delta', delta: 'hmm' } }, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'bash', args: {} }, ctx);
      await handlers.tool_execution_end?.({ toolCallId: 't1', toolName: 'bash', result: 'ok', isError: false }, ctx);
      await handlers.agent_end?.({ messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'x' }] }] }, ctx);

      const agentEnvelopes = client.sentEnvelopes.filter(e => e.role === 'agent');
      expect(agentEnvelopes.length).toBeGreaterThan(3);
      expect(agentEnvelopes.every(e => typeof e.turn === 'string' && e.turn.length > 0)).toBe(true);
      expect(new Set(agentEnvelopes.map(e => e.turn)).size).toBe(1);
      expect(agentEnvelopes[0].ev.t).toBe('turn-start');
      expect(agentEnvelopes.at(-1)!.ev.t).toBe('turn-end');
    });
  });

  describe('review fixes', () => {
    function configure(): void {
      const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-review-'));
      tempDirs.push(tempDir);
      const daemonStateFile = join(tempDir, 'daemon.state.json');
      writeFileSync(daemonStateFile, JSON.stringify({ httpPort: 7654 }));
      mockLoadConfig.mockReturnValue({
        serverUrl: 'https://server.test',
        happyHomeDir: tempDir,
        privateKeyFile: join(tempDir, 'access.key'),
        settingsFile: join(tempDir, 'settings.json'),
        daemonStateFile,
      });
    }

    function queueClients(
      count: number,
      state: ConnectionState = ConnectionState.Connected,
    ): FakeSessionClient[] {
      const clients = Array.from({ length: count }, (_, index) =>
        new FakeSessionClient(`session-${index + 1}`, state, { flavor: 'pi' }));
      for (const client of clients) {
        mockCreateWithOfflineFallback.mockResolvedValueOnce(client);
      }
      return clients;
    }

    function withCommands(stub: ReturnType<typeof createPiApiStub>) {
      const commands = new Map<string, { handler: (args: string, ctx: PiHappyExtensionContext) => Promise<void> }>();
      stub.pi.registerCommand = ((name: string, opts: never) => { commands.set(name, opts); }) as never;
      return commands;
    }

    function expectArchived(client: FakeSessionClient): void {
      expect(client.updateLifecycleState).toHaveBeenCalledWith('archived');
      expect(client.sendSessionDeath).toHaveBeenCalledTimes(1);
      expect(client.close).toHaveBeenCalledTimes(1);
    }

    function notifications(ctx: PiHappyExtensionContext): string[] {
      return (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0]));
    }

    describe('logging (finding 2)', () => {
      const consoleMethods = ['debug', 'info', 'warn', 'error', 'log'] as const;
      let output: string[];

      beforeEach(() => {
        output = [];
        for (const method of consoleMethods) {
          vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
            output.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
          });
        }
      });

      afterEach(() => {
        vi.restoreAllMocks();
        delete process.env.PI_HAPPY_DEBUG;
      });

      function axiosLikeError(): Error {
        return Object.assign(new Error('Request failed with status code 401'), {
          isAxiosError: true,
          config: { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } },
          response: { status: 401, config: { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } } },
        });
      }

      it('session_start writes nothing to the console and a client error never reaches it', async () => {
        configure();
        const [client] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);
        client!.emit('error', axiosLikeError());

        expect(output).toEqual([]);
      });

      it('with PI_HAPPY_DEBUG on, a token-bearing error is logged as message and status only', async () => {
        process.env.PI_HAPPY_DEBUG = '1';
        const savedHome = process.env.HAPPY_HOME_DIR;
        const logHome = mkdtempSync(join(tmpdir(), 'pi-happy-logs-'));
        tempDirs.push(logHome);
        process.env.HAPPY_HOME_DIR = logHome;
        configure();
        const [client] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        try {
          piHappyExtension(pi);
          await handlers.session_start?.({ reason: 'startup' }, ctx);
          client!.emit('error', axiosLikeError());
        } finally {
          if (savedHome === undefined) delete process.env.HAPPY_HOME_DIR;
          else process.env.HAPPY_HOME_DIR = savedHome;
        }

        expect(output).toEqual([]);
        const logDir = join(logHome, 'logs');
        const text = readdirSync(logDir).map(file => readFileSync(join(logDir, file), 'utf8')).join('\n');
        expect(text).toContain('Request failed with status code 401 (status 401)');
        expect(text).not.toContain('SECRET-TOKEN-123');
        expect(text).not.toContain('pi-happy session_start');
      });

      it('a failing event handler is not printed by default', async () => {
        configure();
        const [client] = queueClients(1);
        client!.sendSessionProtocolMessage.mockImplementation(() => { throw axiosLikeError(); });
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);
        await handlers.agent_start?.({}, ctx);

        expect(output).toEqual([]);
      });
    });

    describe('inbound message in the gap between shutdown and start (finding 3)', () => {
      it.each(['reload', 'new'] as const)('%s: is queued and delivered to the next live pi', async reason => {
        configure();
        const [first] = queueClients(reason === 'new' ? 2 : 1);
        const old = createPiApiStub();
        const oldCtx = createContext();

        piHappyExtension(old.pi);
        await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
        await old.handlers.session_shutdown?.({ reason }, oldCtx);

        first!.deliverUserMessage('typed during the switch');
        expect(old.sendUserMessage).not.toHaveBeenCalled();

        const fresh = createPiApiStub();
        const newCtx = createContext();
        piHappyExtension(fresh.pi);
        await fresh.handlers.session_start?.({ reason }, newCtx);

        // Even when the Happy session was replaced (/new): the user typed it, pi gets it once.
        expect(fresh.sendUserMessage).toHaveBeenCalledTimes(1);
        expect(fresh.sendUserMessage).toHaveBeenCalledWith('typed during the switch');
        expect(old.sendUserMessage).not.toHaveBeenCalled();
      });

      it('uses a runtime created by an older module version that lacks the queue', async () => {
        configure();
        (globalThis as Record<symbol, unknown>)[Symbol.for('pi-happy.process-runtime')] = {
          client: null, mapper: null, uiManager: null, config: null, settings: null, credentials: null,
          authenticated: false, keepAliveTimer: null, thinking: false, consecutiveFailures: 0,
          failureWarningShown: false, notifiedSessionIds: new Set<string>(), disabled: false,
          pi: null, lastCtx: null,
        };
        const [first] = queueClients(1);
        const old = createPiApiStub();
        const oldCtx = createContext();

        piHappyExtension(old.pi);
        await old.handlers.session_start?.({ reason: 'startup' }, oldCtx);
        await old.handlers.session_shutdown?.({ reason: 'reload' }, oldCtx);
        expect(() => first!.deliverUserMessage('gap')).not.toThrow();

        const fresh = createPiApiStub();
        piHappyExtension(fresh.pi);
        await fresh.handlers.session_start?.({ reason: 'reload' }, createContext());
        expect(fresh.sendUserMessage).toHaveBeenCalledWith('gap');
      });
    });

    describe('offline stub recovery racing a session switch (finding 4)', () => {
      it('marks the stub closing before it archives, and a swap after quit is not adopted', async () => {
        configure();
        const [offline] = queueClients(1, ConnectionState.Offline);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);
        const onSessionSwap = mockCreateWithOfflineFallback.mock.calls[0]![1].onSessionSwap;
        mockAxiosPost.mockClear();
        (ctx.ui.notify as ReturnType<typeof vi.fn>).mockClear();

        const closing = handlers.session_shutdown?.({ reason: 'quit' }, ctx);
        // Synchronously, before pi's handler first yields: a recovery cannot slip in before it.
        expect(offline!.markClosing).toHaveBeenCalledTimes(1);
        await closing;
        expect(offline!.updateLifecycleState).not.toHaveBeenCalled();
        expect(offline!.close).toHaveBeenCalledTimes(1);
        expect(offline!.markClosing.mock.invocationCallOrder[0]!)
          .toBeLessThan(offline!.close.mock.invocationCallOrder[0]!);

        const recovered = new FakeSessionClient('session-recovered', ConnectionState.Connected, { flavor: 'pi' });
        await onSessionSwap(recovered);

        expect(mockAxiosPost).not.toHaveBeenCalled();
        expect(notifications(ctx)).not.toContain('📱 Happy: Reconnected!');
        await handlers.agent_start?.({}, ctx);
        expect(recovered.sentEnvelopes).toHaveLength(0);
      });

      it('a swap for a stub that /new already replaced is ignored', async () => {
        configure();
        const [offline] = queueClients(1, ConnectionState.Offline);
        const [second] = queueClients(1);
        void offline;
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);
        const onSessionSwap = mockCreateWithOfflineFallback.mock.calls[0]![1].onSessionSwap;
        await handlers.session_shutdown?.({ reason: 'new' }, ctx);
        await handlers.session_start?.({ reason: 'new' }, ctx);

        const recovered = new FakeSessionClient('session-recovered', ConnectionState.Connected, { flavor: 'pi' });
        await onSessionSwap(recovered);

        await handlers.agent_start?.({}, ctx);
        expect(second!.sentEnvelopes).toHaveLength(1);
        expect(recovered.sentEnvelopes).toHaveLength(0);
        expect(mockAxiosPost).not.toHaveBeenCalledWith(
          expect.any(String), expect.objectContaining({ sessionId: 'session-recovered' }), expect.anything(),
        );
      });
    });

    describe('shutdown cannot hang offline (finding 5)', () => {
      it('quit resolves within the bound when archive and flush never answer', async () => {
        configure();
        const [first] = queueClients(1);
        first!.updateLifecycleState.mockImplementation(() => new Promise<undefined>(() => undefined));
        first!.flush.mockImplementation(() => new Promise<undefined>(() => undefined));
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();

        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        let done = false;
        const shutdown = handlers.session_shutdown?.({ reason: 'quit' }, ctx);
        void Promise.resolve(shutdown).then(() => { done = true; });

        await vi.advanceTimersByTimeAsync(3_000);
        expect(done).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(done).toBe(true);
        expect(first!.sendSessionDeath).toHaveBeenCalledTimes(1);
        expect(first!.close).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    describe('turn status and open turns on shutdown (finding 6)', () => {
      const run = (stopReason: string, content: unknown[] = [{ type: 'text', text: 'x' }]) =>
        ({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', stopReason, content }] });

      it('stopReason error is failed, aborted is cancelled, stop is completed', () => {
        expect(inferRunEndStatus(run('error'))).toBe('failed');
        expect(inferRunEndStatus(run('error', []))).toBe('failed');
        expect(inferRunEndStatus(run('aborted'))).toBe('cancelled');
        expect(inferRunEndStatus(run('stop'))).toBe('completed');
        expect(inferRunEndStatus(run('toolUse'))).toBe('completed');
      });

      it('the status comes from the last assistant message of the run', () => {
        const tool = { role: 'toolResult', toolCallId: 't1', content: [] };
        expect(inferRunEndStatus({
          messages: [
            { role: 'assistant', stopReason: 'error', content: [] },
            { role: 'assistant', stopReason: 'stop', content: [] },
            tool,
          ],
        })).toBe('completed');
        expect(inferRunEndStatus({
          messages: [{ role: 'assistant', stopReason: 'toolUse', content: [] }, tool, { role: 'assistant', stopReason: 'aborted', content: [] }],
        })).toBe('cancelled');
        expect(inferRunEndStatus({ messages: [] })).toBe('completed');
        expect(inferRunEndStatus({})).toBe('completed');
      });

      it('agent_end with an errored assistant message sends turn-end failed', async () => {
        configure();
        const [first] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();
        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        await handlers.agent_start?.({}, ctx);
        await handlers.agent_end?.({ messages: [{ role: 'assistant', stopReason: 'error', content: [] }] }, ctx);

        expect(first!.sentEnvelopes.at(-1)).toMatchObject({ ev: { t: 'turn-end', status: 'failed' } });
      });

      it('agent_end with an aborted assistant message sends turn-end cancelled', async () => {
        configure();
        const [first] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();
        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        await handlers.agent_start?.({}, ctx);
        await handlers.agent_end?.({ messages: [{ role: 'assistant', stopReason: 'aborted', content: [] }] }, ctx);

        expect(first!.sentEnvelopes.at(-1)).toMatchObject({ ev: { t: 'turn-end', status: 'cancelled' } });
      });

      it('one prompt with tool use and a steer message is one Happy turn, closed at agent_end', async () => {
        configure();
        const [first] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();
        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        const assistant = (stopReason: string) => ({ role: 'assistant', stopReason, content: [] });
        await handlers.agent_start?.({}, ctx);
        // pi's per-LLM-call turn_start / turn_end are not mapped at all.
        expect(Object.keys(handlers)).not.toContain('turn_start');
        expect(Object.keys(handlers)).not.toContain('turn_end');
        // LLM call 1: text and a tool call
        await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'looking' } }, ctx);
        await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'read', args: {} }, ctx);
        await handlers.tool_execution_end?.({ toolCallId: 't1', toolName: 'read', result: 'ok', isError: false }, ctx);
        // a steer message typed during the run
        await handlers.input?.({ text: 'and the tests', source: 'interactive', streamingBehavior: 'steer' }, ctx);
        // LLM call 2
        await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'done' } }, ctx);
        await handlers.agent_end?.({ messages: [assistant('toolUse'), assistant('stop')] }, ctx);

        const agent = first!.sentEnvelopes.filter(e => e.role === 'agent');
        expect(agent.map(e => e.ev.t)).toEqual(['turn-start', 'text', 'tool-call-start', 'tool-call-end', 'text', 'turn-end']);
        expect(new Set(agent.map(e => e.turn)).size).toBe(1);
        expect(agent.at(-1)).toMatchObject({ ev: { t: 'turn-end', status: 'completed' } });
        expect(first!.sentEnvelopes.filter(e => e.role === 'user')).toHaveLength(1);

        // The next prompt is a new turn.
        await handlers.agent_start?.({}, ctx);
        const starts = first!.sentEnvelopes.filter(e => e.ev.t === 'turn-start');
        expect(starts).toHaveLength(2);
        expect(starts[1].turn).not.toBe(starts[0].turn);
      });

      it('agent_end fails the tool calls that are still open', async () => {
        configure();
        const [first] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();
        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        await handlers.agent_start?.({}, ctx);
        await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'bash', args: {} }, ctx);
        await handlers.agent_end?.({ messages: [{ role: 'assistant', stopReason: 'aborted', content: [] }] }, ctx);

        expect(first!.sentEnvelopes.map(e => e.ev.t)).toEqual(['turn-start', 'tool-call-start', 'tool-call-end', 'turn-end']);
        expect(first!.sentEnvelopes[2]).toMatchObject({ ev: { t: 'tool-call-end', isError: true } });
      });

      it('quit closes an open turn as cancelled and fails its running tool call, before archiving', async () => {
        configure();
        const [first] = queueClients(1);
        const { pi, handlers } = createPiApiStub();
        const ctx = createContext();
        piHappyExtension(pi);
        await handlers.session_start?.({ reason: 'startup' }, ctx);

        await handlers.agent_start?.({}, ctx);
        await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'working' } }, ctx);
        await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'bash', args: {} }, ctx);
        await handlers.session_shutdown?.({ reason: 'quit' }, ctx);

        expect(first!.sentEnvelopes.map(e => e.ev.t)).toEqual([
          'turn-start', 'text', 'tool-call-start', 'tool-call-end', 'turn-end',
        ]);
        expect(first!.sentEnvelopes[3]).toMatchObject({ ev: { t: 'tool-call-end', isError: true } });
        expect(first!.sentEnvelopes[4]).toMatchObject({ ev: { t: 'turn-end', status: 'cancelled' } });
        expect(first!.sendSessionProtocolMessage.mock.invocationCallOrder.at(-1)!)
          .toBeLessThan(first!.updateLifecycleState.mock.invocationCallOrder[0]!);
      });
    });

    describe('/happy-connect and /happy-disconnect (findings 8, 9 and nits)', () => {
      it('does not replace the mapper while a turn is open', async () => {
        configure();
        const [first] = queueClients(1);
        const stub = createPiApiStub();
        const commands = withCommands(stub);
        const ctx = createContext();
        piHappyExtension(stub.pi);
        await stub.handlers.session_start?.({ reason: 'startup' }, ctx);

        await stub.handlers.agent_start?.({}, ctx);
        await commands.get('happy-connect')!.handler('', ctx);
        await stub.handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'x' } }, ctx);
        await stub.handlers.agent_end?.({ messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'x' }] }] }, ctx);

        expect(first!.sentEnvelopes.map(e => e.ev.t)).toEqual(['turn-start', 'text', 'turn-end']);
        expect(new Set(first!.sentEnvelopes.map(e => e.turn)).size).toBe(1);
        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
      });

      it('creates no mapper when connecting fails (not logged in)', async () => {
        configure();
        mockLoadCredentials.mockResolvedValue(null);
        const stub = createPiApiStub();
        const commands = withCommands(stub);
        const ctx = createContext();
        piHappyExtension(stub.pi);
        await stub.handlers.session_start?.({ reason: 'startup' }, ctx);

        await commands.get('happy-connect')!.handler('', ctx);
        mockLoadCredentials.mockResolvedValue(createCredentials());
        const [late] = queueClients(1);
        await stub.handlers.agent_start?.({}, ctx);

        expect(late!.sentEnvelopes).toHaveLength(0);
        expect(mockCreateWithOfflineFallback).not.toHaveBeenCalled();
      });

      it('closes an Offline client without archiving it before it creates the next session', async () => {
        configure();
        const [offline] = queueClients(1, ConnectionState.Offline);
        const [second] = queueClients(1);
        const stub = createPiApiStub();
        const commands = withCommands(stub);
        const ctx = createContext();
        piHappyExtension(stub.pi);
        await stub.handlers.session_start?.({ reason: 'startup' }, ctx);

        await commands.get('happy-connect')!.handler('', ctx);

        // An unreachable server cannot acknowledge an archive: close at once.
        expect(offline!.updateLifecycleState).not.toHaveBeenCalled();
        expect(offline!.close).toHaveBeenCalledTimes(1);
        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(2);
        expect(offline!.close.mock.invocationCallOrder[0]!)
          .toBeLessThan(mockCreateWithOfflineFallback.mock.invocationCallOrder[1]!);

        // Phone messages reach pi once: the old client no longer routes them.
        second!.deliverUserMessage('after reconnect');
        offline!.deliverUserMessage('from the closed one');
        expect(stub.sendUserMessage).toHaveBeenCalledTimes(2);

        await stub.handlers.agent_start?.({}, ctx);
        expect(second!.sentEnvelopes).toHaveLength(1);
        expect(offline!.sentEnvelopes).toHaveLength(0);
      });

      it('after /happy-disconnect, reload rebinds the new UI and stays disconnected', async () => {
        configure();
        const [first] = queueClients(1);
        const stub = createPiApiStub();
        const commands = withCommands(stub);
        const ctx = createContext();
        piHappyExtension(stub.pi);
        await stub.handlers.session_start?.({ reason: 'startup' }, ctx);
        await commands.get('happy-disconnect')!.handler('', ctx);
        expectArchived(first!);

        await stub.handlers.session_shutdown?.({ reason: 'reload' }, ctx);
        const fresh = createPiApiStub();
        const newCtx = createContext();
        piHappyExtension(fresh.pi);
        await fresh.handlers.session_start?.({ reason: 'reload' }, newCtx);

        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
        expect(newCtx.ui.setStatus).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_DISCONNECTED_STATUS);

        // Later UI updates land on the new UI, not the old one.
        (ctx.ui.setStatus as ReturnType<typeof vi.fn>).mockClear();
        await fresh.handlers.session_start?.({ reason: 'reload' }, newCtx);
        expect(ctx.ui.setStatus).not.toHaveBeenCalled();
      });

      it.each(['new', 'resume', 'fork'] as const)('after /happy-disconnect, %s does not reconnect', async reason => {
        configure();
        const [first] = queueClients(1);
        queueClients(1);
        const stub = createPiApiStub();
        const commands = withCommands(stub);
        const ctx = createContext();
        piHappyExtension(stub.pi);
        await stub.handlers.session_start?.({ reason: 'startup' }, ctx);
        await commands.get('happy-disconnect')!.handler('', ctx);
        expectArchived(first!);

        await stub.handlers.session_shutdown?.({ reason }, ctx);
        const newCtx = createContext();
        await stub.handlers.session_start?.({ reason }, newCtx);

        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(1);
        expect(newCtx.ui.setStatus).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_DISCONNECTED_STATUS);

        // /happy-connect lifts the hold.
        await commands.get('happy-connect')!.handler('', newCtx);
        expect(mockCreateWithOfflineFallback).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('daemon start, models, thinking level, usage and kill', () => {
    const opus = { name: 'Claude Opus', id: 'opus', provider: 'anthropic', contextWindow: 200_000, reasoning: true };
    const mini = { name: 'Mini', id: 'mini', provider: 'openai', contextWindow: 128_000, reasoning: false };

    function configure(): void {
      const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-models-'));
      tempDirs.push(tempDir);
      mockLoadConfig.mockReturnValue({
        serverUrl: 'https://server.test',
        happyHomeDir: tempDir,
        privateKeyFile: join(tempDir, 'access.key'),
        settingsFile: join(tempDir, 'settings.json'),
        daemonStateFile: join(tempDir, 'daemon.state.json'),
      });
    }

    async function start() {
      configure();
      const client = new FakeSessionClient('session-1', ConnectionState.Connected, { flavor: 'pi' });
      mockCreateWithOfflineFallback.mockImplementation(async (_c, _cfg, _tag, metadata) => {
        (client as any).metadata = { ...(metadata as object) };
        return client;
      });

      const state = { model: opus as any, level: 'medium' };
      const calls: string[] = [];
      const { pi, handlers, sendUserMessage } = createPiApiStub();
      Object.assign(pi, {
        setModel: vi.fn(async (model: any) => { calls.push(`setModel:${model.id}`); state.model = model; state.level = 'off'; return true; }),
        getThinkingLevel: vi.fn(() => state.level),
        setThinkingLevel: vi.fn((level: string) => { calls.push(`level:${level}`); state.level = level; }),
      });
      sendUserMessage.mockImplementation((text: string) => { calls.push(`send:${text}`); });
      const ctx = createContext({
        modelRegistry: { getAvailable: () => [opus, mini] },
        scopedModels: [],
      });
      Object.defineProperty(ctx, 'model', { get: () => state.model });

      piHappyExtension(pi);
      await handlers.session_start?.({ reason: 'startup' }, ctx);
      return { client, handlers, ctx, pi, state, calls };
    }

    afterEach(() => {
      delete process.env.HAPPY_STARTED_BY;
    });

    it('publishes the model block at session creation', async () => {
      const { client } = await start();
      const metadata = client.getMetadata() as any;

      expect(metadata.currentModelCode).toBe('anthropic/opus');
      expect(metadata.models.map((entry: any) => entry.code)).toEqual(['anthropic/opus', 'openai/mini']);
      expect(metadata.thoughtLevels.map((entry: any) => entry.code)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
      expect(metadata.currentThoughtLevelCode).toBe('medium');
      expect(metadata).not.toHaveProperty('operatingModes');
      expect(metadata).not.toHaveProperty('reasoning');
    });

    it('marks daemon-started sessions from HAPPY_STARTED_BY at creation', async () => {
      process.env.HAPPY_STARTED_BY = 'daemon';
      const { client } = await start();
      expect(mockCreateWithOfflineFallback.mock.calls[0]![3]).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
      expect(client.getMetadata()).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
    });

    it('publishes metadata.sandbox from HAPPY_SANDBOX_INFO (and null without it)', async () => {
      const info = { v: 1, platform: 'linux', networkMode: 'allowed', writable: ['/w', '/tmp'], deniedRead: ['/h/.ssh'], unixSocketsBlocked: true, sessionIsolation: 'workspace', workspaceRoot: '/w' };
      process.env.HAPPY_SANDBOX_INFO = JSON.stringify(info);
      try {
        const { client } = await start();
        expect(mockCreateWithOfflineFallback.mock.calls[0]![3].sandbox).toMatchObject({
          enabled: true, enforced: true, sessionIsolation: 'workspace', networkMode: 'allowed', workspaceRoot: '/w',
          allowWrite: ['/w', '/tmp'], denyRead: ['/h/.ssh'], unixSocketsBlocked: true,
        });
        expect(client.getMetadata()).toHaveProperty('sandbox.enabled', true);
      } finally {
        delete process.env.HAPPY_SANDBOX_INFO;
      }
    });

    it('publishes sandbox: null when HAPPY_SANDBOX_INFO is absent or invalid', async () => {
      await start();
      expect(mockCreateWithOfflineFallback.mock.calls[0]![3].sandbox).toBeNull();
    });

    it('reads HAPPY_STARTED_BY once, removes it from the environment, and keeps daemon across /new', async () => {
      process.env.HAPPY_STARTED_BY = 'daemon';
      const { client, handlers, ctx } = await start();

      // A nested pi launched from a tool would inherit this; it must be gone.
      expect(process.env.HAPPY_STARTED_BY).toBeUndefined();
      expect(mockCreateWithOfflineFallback.mock.calls[0]![3]).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });

      const second = new FakeSessionClient('session-2', ConnectionState.Connected, { flavor: 'pi' });
      mockCreateWithOfflineFallback.mockImplementation(async (_c, _cfg, _tag, metadata) => {
        (second as any).metadata = { ...(metadata as object) };
        return second;
      });
      await handlers.session_shutdown?.({ reason: 'new' }, ctx);
      await handlers.session_start?.({ reason: 'new' }, ctx);

      expect(client).not.toBe(second);
      expect(mockCreateWithOfflineFallback.mock.calls[1]![3]).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
      expect(process.env.HAPPY_STARTED_BY).toBeUndefined();
    });

    it('a terminal start stays terminal even if HAPPY_STARTED_BY appears later', async () => {
      const { handlers, ctx } = await start();
      process.env.HAPPY_STARTED_BY = 'daemon';
      await handlers.session_shutdown?.({ reason: 'new' }, ctx);
      await handlers.session_start?.({ reason: 'new' }, ctx);
      expect(mockCreateWithOfflineFallback.mock.calls[1]![3]).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
    });

    it('delivers messages deferred between sessions in arrival order, awaiting an async model switch', async () => {
      const { client, handlers, ctx, pi, state, calls } = await start();
      let releaseSwitch: () => void = () => undefined;
      (pi as any).setModel = vi.fn(async (model: any) => {
        calls.push(`setModel:${model.id}`);
        await new Promise<void>(resolve => { releaseSwitch = resolve; });
        state.model = model;
        state.level = 'off';
        return true;
      });

      await handlers.session_shutdown?.({ reason: 'new' }, ctx);
      client.deliverUserMessage('first', { model: 'openai/mini' });
      client.deliverUserMessage('second', { model: 'openai/mini' });
      client.deliverUserMessage('third');
      expect(calls).toEqual([]);

      const next = new FakeSessionClient('session-2', ConnectionState.Connected, { flavor: 'pi' });
      mockCreateWithOfflineFallback.mockImplementation(async (_c, _cfg, _tag, metadata) => {
        (next as any).metadata = { ...(metadata as object) };
        return next;
      });
      await handlers.session_start?.({ reason: 'new' }, ctx);

      // The first message waits on its switch; the others queue behind it.
      await vi.waitFor(() => expect(calls).toEqual(['setModel:mini']));
      releaseSwitch();
      await vi.waitFor(() => expect(calls).toEqual(['setModel:mini', 'send:first', 'send:second', 'send:third']));
    });

    it('republishes on model_select and thinking_level_select, and on reload', async () => {
      const { client, handlers, ctx, state } = await start();

      state.model = mini;
      state.level = 'off';
      await handlers.model_select?.({ model: mini, previousModel: opus, source: 'set' }, ctx);
      expect(client.getMetadata()).toMatchObject({
        currentModelCode: 'openai/mini',
        thoughtLevels: [{ code: 'off', value: 'Off' }],
        currentThoughtLevelCode: 'off',
      });

      state.model = opus;
      state.level = 'high';
      await handlers.thinking_level_select?.({ level: 'high', previousLevel: 'off' }, ctx);
      expect(client.getMetadata()).toMatchObject({ currentModelCode: 'anthropic/opus', currentThoughtLevelCode: 'high' });
      expect((client.getMetadata() as any).models[0].defaultThinkingLevel).toBe('high');

      client.updateMetadata.mockClear();
      await handlers.thinking_level_select?.({ level: 'high', previousLevel: 'high' }, ctx);
      expect(client.updateMetadata).not.toHaveBeenCalled();

      state.level = 'low';
      await handlers.session_shutdown?.({ reason: 'reload' }, ctx);
      await handlers.session_start?.({ reason: 'reload' }, ctx);
      expect(client.getMetadata()).toMatchObject({ currentThoughtLevelCode: 'low' });
    });

    it('applies the phone model and effort before delivering the text', async () => {
      const { client, calls } = await start();

      client.deliverUserMessage('use mini', { model: 'openai/mini', effort: 'high', appendSystemPrompt: 'S' });
      // mini does not reason: pi clamps 'high' to the 'off' it already has, so no level call.
      await vi.waitFor(() => expect(calls).toEqual(['setModel:mini', 'send:use mini']));

      client.deliverUserMessage('use opus', { model: 'anthropic/opus', effort: 'high' });
      await vi.waitFor(() => expect(calls.slice(2)).toEqual(['setModel:opus', 'level:high', 'send:use opus']));

      client.deliverUserMessage('same again', { model: 'anthropic/opus', effort: 'high' });
      expect(calls.slice(5)).toEqual(['send:same again']);
    });

    it('sends usage on the last text envelope of an assistant message and on the first tool call of a tool-only one', async () => {
      const { client, handlers, ctx } = await start();
      const usage = (input: number) => ({ input, output: 7, cacheRead: 1000, cacheWrite: 20, totalTokens: 0, cost: {} });

      await handlers.agent_start?.({}, ctx);
      await handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'Let me look.' } }, ctx);
      await handlers.message_end?.({ message: { role: 'assistant', provider: 'anthropic', model: 'opus', usage: usage(11) } }, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 't1', toolName: 'read', args: {} }, ctx);
      await handlers.tool_execution_end?.({ toolCallId: 't1' }, ctx);
      // Tool-only assistant message: pi reports its end before the tool starts.
      await handlers.message_end?.({ message: { role: 'assistant', provider: 'anthropic', model: 'opus', usage: usage(22) } }, ctx);
      await handlers.tool_execution_start?.({ toolCallId: 't2', toolName: 'bash', args: {} }, ctx);
      await handlers.message_end?.({ message: { role: 'user', usage: usage(99) } }, ctx);
      await handlers.agent_end?.({ messages: [] }, ctx);

      const withUsage = client.sentEnvelopes.filter(envelope => envelope.usage);
      expect(client.sentEnvelopes.map(envelope => envelope.ev.t)).toEqual([
        'turn-start', 'text', 'tool-call-start', 'tool-call-end', 'tool-call-start', 'tool-call-end', 'turn-end',
      ]);
      expect(withUsage.map(envelope => envelope.ev.t)).toEqual(['text', 'tool-call-start']);
      expect(withUsage[0].usage).toEqual({
        input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 20, context_window: 200_000,
      });
      expect(withUsage[1].usage.input_tokens).toBe(22);
      expect(client.sentEnvelopes.filter(envelope => ['turn-start', 'turn-end'].includes(envelope.ev.t)).every(envelope => !envelope.usage)).toBe(true);
    });

    it('killSession aborts a running turn first, then shuts down', async () => {
      const { ctx } = await start();
      const order: string[] = [];
      (ctx.isIdle as ReturnType<typeof vi.fn>).mockReturnValue(false);
      (ctx.abort as ReturnType<typeof vi.fn>).mockImplementation(() => order.push('abort'));
      (ctx.shutdown as ReturnType<typeof vi.fn>).mockImplementation(() => order.push('shutdown'));

      await mockCreateWithOfflineFallback.mock.calls[0]![1].onShutdown();
      expect(order).toEqual(['abort', 'shutdown']);
    });
  });

  it('shows not logged in status and skips Happy startup when credentials are unavailable', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-no-creds-'));
    tempDirs.push(tempDir);

    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: tempDir,
      privateKeyFile: join(tempDir, 'access.key'),
      settingsFile: join(tempDir, 'settings.json'),
      daemonStateFile: join(tempDir, 'daemon.state.json'),
    });
    mockLoadCredentials.mockResolvedValue(null);

    const { pi, handlers } = createPiApiStub();
    const ctx = createContext();

    piHappyExtension(pi);
    await handlers.session_start?.({ reason: 'startup' }, ctx);

    expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_NOT_LOGGED_IN_STATUS);
    expect(mockCreateWithOfflineFallback).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('shows offline status initially and notifies the daemon after a recovered live session swap', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-offline-'));
    tempDirs.push(tempDir);
    const daemonStateFile = join(tempDir, 'daemon.state.json');
    writeFileSync(daemonStateFile, JSON.stringify({ httpPort: 8123 }));

    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: tempDir,
      privateKeyFile: join(tempDir, 'access.key'),
      settingsFile: join(tempDir, 'settings.json'),
      daemonStateFile,
    });

    const offlineClient = new FakeSessionClient('offline-session-tag', ConnectionState.Offline, { flavor: 'pi' });
    mockCreateWithOfflineFallback.mockResolvedValue(offlineClient);

    const { pi, handlers } = createPiApiStub();
    const ctx = createContext();

    piHappyExtension(pi);
    await handlers.session_start?.({ reason: 'startup' }, ctx);

    expect((ctx.ui.setStatus as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(PI_HAPPY_STATUS_KEY, PI_HAPPY_OFFLINE_STATUS);
    expect(mockAxiosPost).not.toHaveBeenCalled();

    const recoveredClient = new FakeSessionClient('session-live-123', ConnectionState.Connected, { flavor: 'pi' });
    const onSessionSwap = mockCreateWithOfflineFallback.mock.calls[0]?.[1]?.onSessionSwap as ((client: HappySessionClientLike) => Promise<void>) | undefined;
    await onSessionSwap?.(recoveredClient);

    expect(mockAxiosPost).toHaveBeenCalledWith(
      'http://127.0.0.1:8123/session-started',
      expect.objectContaining({ sessionId: 'session-live-123' }),
      expect.any(Object),
    );
  });

  it('captures inbound message bridge failures without crashing and warns once after ten failures', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-inbound-failures-'));
    tempDirs.push(tempDir);

    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: tempDir,
      privateKeyFile: join(tempDir, 'access.key'),
      settingsFile: join(tempDir, 'settings.json'),
      daemonStateFile: join(tempDir, 'daemon.state.json'),
    });

    const client = new FakeSessionClient('session-123', ConnectionState.Connected);
    mockCreateWithOfflineFallback.mockResolvedValue(client);

    const { pi, handlers, sendUserMessage } = createPiApiStub();
    sendUserMessage.mockImplementation(() => {
      throw new Error('send failed');
    });
    const ctx = createContext();

    piHappyExtension(pi);
    await handlers.session_start?.({ reason: 'startup' }, ctx);

    for (let index = 0; index < 10; index += 1) {
      client.deliverUserMessage(`From mobile ${index}`);
    }

    const warnings = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls
      .filter(([message, level]) => message === PI_HAPPY_SYNC_FAILING_NOTIFICATION && level === 'warning');

    expect(warnings).toHaveLength(1);
  });

  it('warns once after ten consecutive handler failures without crashing pi event processing', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pi-happy-failures-'));
    tempDirs.push(tempDir);

    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: tempDir,
      privateKeyFile: join(tempDir, 'access.key'),
      settingsFile: join(tempDir, 'settings.json'),
      daemonStateFile: join(tempDir, 'daemon.state.json'),
    });

    const failingClient = new FakeSessionClient('session-123', ConnectionState.Connected);
    failingClient.sendSessionProtocolMessage.mockImplementation(() => {
      throw new Error('boom');
    });
    mockCreateWithOfflineFallback.mockResolvedValue(failingClient);

    const { pi, handlers } = createPiApiStub();
    const ctx = createContext();

    piHappyExtension(pi);
    await handlers.session_start?.({ reason: 'startup' }, ctx);

    for (let index = 0; index < 10; index += 1) {
      await handlers.tool_execution_start?.({
        toolCallId: `tool-${index}`,
        toolName: 'bash',
        args: { command: `echo ${index}` },
      }, ctx);
    }

    const notifications = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls
      .filter(([message]) => message === PI_HAPPY_SYNC_FAILING_NOTIFICATION);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toEqual([PI_HAPPY_SYNC_FAILING_NOTIFICATION, 'warning']);
  });
});
