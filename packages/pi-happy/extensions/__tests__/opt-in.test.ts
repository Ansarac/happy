// pi-happy is opt-in: installed globally it loads in every pi session but stays
// dormant until --happy, PI_HAPPY=1 or /happy-connect.
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HappySessionClientLike } from '../offline-stub';
import type { PiExtensionApiLike, PiHappyExtensionContext } from '../types';
import { ConnectionState } from '../types';

const { mockCreate, mockLoadConfig, mockLoadCredentials, mockLoadSettings, mockAxiosPost } = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockLoadConfig: vi.fn(),
  mockLoadCredentials: vi.fn(),
  mockLoadSettings: vi.fn(),
  mockAxiosPost: vi.fn(),
}));

vi.mock('../happy-session-client', () => ({ HappySessionClient: { createWithOfflineFallback: mockCreate } }));
vi.mock('../config', () => ({ loadConfig: mockLoadConfig }));
vi.mock('../credentials', () => ({ loadCredentials: mockLoadCredentials }));
vi.mock('../settings', () => ({ loadSettings: mockLoadSettings }));
vi.mock('axios', () => ({ default: { post: mockAxiosPost } }));

import piHappyExtension, { PI_HAPPY_STATUS_KEY } from '../index';

class FakeClient extends EventEmitter {
  readonly rpcHandlerManager = { registerHandler: vi.fn(), unregisterHandler: vi.fn() };
  readonly keepAlive = vi.fn();
  readonly sendSessionDeath = vi.fn();
  readonly markClosing = vi.fn();
  readonly flush = vi.fn(async () => undefined);
  readonly close = vi.fn(async () => undefined);
  readonly updateLifecycleState = vi.fn(async () => undefined);
  readonly sendSessionProtocolMessage = vi.fn();
  readonly updateMetadata = vi.fn(async () => undefined);
  readonly updateAgentState = vi.fn(async () => undefined);
  constructor(readonly sessionId: string) {
    super();
  }
  getMetadata() { return {}; }
  getAgentState() { return null; }
  getConnectionState() { return ConnectionState.Connected; }
  onUserMessage() { /* not used */ }
}

type Handler = (event: any, ctx: any) => unknown;
type Command = { description: string; handler: (args: string, ctx: any) => unknown };

function createPi(flags: Record<string, unknown> = {}) {
  const handlers: Record<string, Handler> = {};
  const commands: Record<string, Command> = {};
  const registered: Record<string, { type: string; default?: unknown; description: string }> = {};
  const values: Record<string, unknown> = {};
  const pi = {
    on: (name: string, handler: Handler) => { handlers[name] = handler; },
    sendUserMessage: vi.fn(),
    getAllTools: () => [{ name: 'read' }],
    getCommands: () => [{ name: 'help' }],
    registerFlag: (name: string, options: any) => { registered[name] = options; values[name] = options.default; },
    getFlag: (name: string) => values[name],
    registerCommand: (name: string, options: Command) => { commands[name] = options; },
  };
  return {
    pi: pi as unknown as PiExtensionApiLike,
    handlers,
    commands,
    registered,
    /** Flag values as pi parses them from the command line, set after the factory ran. */
    parse: () => Object.assign(values, flags),
  };
}

function createCtx(): PiHappyExtensionContext {
  return {
    hasUI: true,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: '/workspace/project',
    model: { name: 'gpt-5', provider: 'openai', id: 'gpt-5' },
    isIdle: vi.fn(() => true),
    abort: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as PiHappyExtensionContext;
}

/** One pi process: the factory runs again for every session replacement. */
function startPi(flags: Record<string, unknown> = {}) {
  const h = createPi(flags);
  piHappyExtension(h.pi);
  h.parse();
  return h;
}

function lastNotification(ctx: PiHappyExtensionContext): string {
  return (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as string;
}

describe('pi-happy opt-in', () => {
  let sessions = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockReset();
    sessions = 0;
    mockCreate.mockImplementation(async () => new FakeClient(`session-${++sessions}`));
    mockLoadConfig.mockReturnValue({
      serverUrl: 'https://server.test',
      happyHomeDir: '/nonexistent/happy',
      privateKeyFile: '/nonexistent/happy/access.key',
      settingsFile: '/nonexistent/happy/settings.json',
      daemonStateFile: '/nonexistent/happy/daemon.state.json',
    });
    mockLoadCredentials.mockResolvedValue({
      token: 'test-token',
      encryption: { type: 'legacy', secret: new Uint8Array(32) },
      contentKeyPair: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) },
    });
    mockLoadSettings.mockResolvedValue({ machineId: 'machine-1' });
    mockAxiosPost.mockResolvedValue({ data: { status: 'ok' } });
    // The setup file opts every test in; these tests start from the installed default.
    delete process.env.PI_HAPPY;
  });

  afterEach(() => {
    delete process.env.PI_HAPPY;
  });

  async function newSession(h: ReturnType<typeof startPi>, reason: string, ctx = createCtx()) {
    await h.handlers.session_start?.({ reason }, ctx);
    return ctx;
  }

  it('registers --happy and --no-happy, and the three commands, without touching anything', () => {
    const h = startPi();
    expect(h.registered.happy).toMatchObject({ type: 'boolean', default: false });
    expect(h.registered['no-happy']).toMatchObject({ type: 'boolean', default: false });
    expect(Object.keys(h.commands).sort()).toEqual(['happy-connect', 'happy-disconnect', 'happy-status']);
    expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(mockLoadCredentials).not.toHaveBeenCalled();
  });

  it('is dormant by default: no credentials read, no session, no network, no UI, across the whole lifecycle', async () => {
    const h = startPi();
    const ctx = await newSession(h, 'startup');
    await h.handlers.agent_start?.({}, ctx);
    await h.handlers.message_update?.({ assistantMessageEvent: { type: 'text_delta', delta: 'x' } }, ctx);
    await h.handlers.input?.({ source: 'interactive', text: 'hi' }, ctx);
    await h.handlers.agent_end?.({ messages: [] }, ctx);
    await h.handlers.session_shutdown?.({ reason: 'new' }, ctx);
    const next = await newSession(h, 'new');
    await h.handlers.session_shutdown?.({ reason: 'quit' }, next);

    expect(mockLoadConfig).not.toHaveBeenCalled();
    expect(mockLoadCredentials).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
    for (const c of [ctx, next]) {
      expect(c.ui.setStatus).not.toHaveBeenCalled();
      expect(c.ui.setWidget).not.toHaveBeenCalled();
      expect(c.ui.notify).not.toHaveBeenCalled();
    }
  });

  it('/happy-status says it is dormant, and /happy-disconnect has nothing to show', async () => {
    const h = startPi();
    const ctx = await newSession(h, 'startup');
    await h.commands['happy-status']!.handler('', ctx);
    expect(lastNotification(ctx)).toBe('Happy is dormant: start with --happy or run /happy-connect');

    await h.commands['happy-disconnect']!.handler('', ctx);
    const next = await newSession(h, 'new');
    expect(next.ui.setStatus).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('--happy connects at startup and again on /new', async () => {
    const h = startPi({ happy: true });
    const ctx = await newSession(h, 'startup');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(PI_HAPPY_STATUS_KEY, expect.stringContaining('Connected'));

    await h.handlers.session_shutdown?.({ reason: 'new' }, ctx);
    await newSession(h, 'new');
    expect(mockCreate).toHaveBeenCalledTimes(2);

    await h.commands['happy-status']!.handler('', ctx);
    expect(lastNotification(ctx)).not.toContain('dormant');
  });

  it('PI_HAPPY=1 connects, is read once and removed from the environment', async () => {
    process.env.PI_HAPPY = '1';
    const h = startPi();
    expect(process.env.PI_HAPPY).toBeUndefined();

    await newSession(h, 'startup');
    expect(mockCreate).toHaveBeenCalledTimes(1);

    // The factory runs again on /new and reload; the process-wide runtime remembers.
    const fresh = startPi();
    await newSession(fresh, 'new');
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('a nested pi process does not inherit PI_HAPPY from this one', () => {
    process.env.PI_HAPPY = '1';
    startPi();
    expect(process.env).not.toHaveProperty('PI_HAPPY');
  });

  it.each(['0', '', 'yes-please'])('PI_HAPPY=%j does not opt in', async value => {
    process.env.PI_HAPPY = value;
    const h = startPi();
    await newSession(h, 'startup');
    expect(process.env.PI_HAPPY).toBeUndefined();
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('/happy-connect from dormant connects the current session, and /new keeps it enabled', async () => {
    const h = startPi();
    const ctx = await newSession(h, 'startup');
    expect(mockCreate).not.toHaveBeenCalled();

    await h.commands['happy-connect']!.handler('', ctx);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(PI_HAPPY_STATUS_KEY, expect.stringContaining('Connected'));

    await h.handlers.session_shutdown?.({ reason: 'new' }, ctx);
    const fresh = startPi();
    await newSession(fresh, 'new');
    expect(mockCreate).toHaveBeenCalledTimes(2);

    // reload keeps the Happy session it has (still enabled, not dormant, not a new one).
    await fresh.handlers.session_shutdown?.({ reason: 'reload' }, ctx);
    const reloaded = startPi();
    const reloadCtx = await newSession(reloaded, 'reload');
    expect(mockCreate).toHaveBeenCalledTimes(2);
    await reloaded.commands['happy-status']!.handler('', reloadCtx);
    expect(lastNotification(reloadCtx)).toContain('session-2');
  });

  it('/happy-disconnect makes pi dormant again; /new stays off even with --happy; /happy-connect lifts it', async () => {
    const h = startPi({ happy: true });
    const ctx = await newSession(h, 'startup');
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await h.commands['happy-disconnect']!.handler('', ctx);
    await h.commands['happy-status']!.handler('', ctx);
    expect(lastNotification(ctx)).toContain('dormant');

    await h.handlers.session_shutdown?.({ reason: 'new' }, ctx);
    const fresh = startPi({ happy: true });
    const newCtx = await newSession(fresh, 'new');
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(newCtx.ui.setStatus).toHaveBeenLastCalledWith(PI_HAPPY_STATUS_KEY, expect.stringContaining('Disconnected'));

    await fresh.commands['happy-connect']!.handler('', newCtx);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('--no-happy wins over --happy and over PI_HAPPY=1, and /happy-connect refuses', async () => {
    process.env.PI_HAPPY = '1';
    const h = startPi({ happy: true, 'no-happy': true });
    const ctx = await newSession(h, 'startup');
    await newSession(h, 'new');
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockLoadCredentials).not.toHaveBeenCalled();

    await h.commands['happy-status']!.handler('', ctx);
    expect(lastNotification(ctx)).toContain('--no-happy');

    await h.commands['happy-connect']!.handler('', ctx);
    expect(lastNotification(ctx)).toContain('--no-happy');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('keeps a session held by an older module version across a reload instead of going dormant', async () => {
    const key = Symbol.for('pi-happy.process-runtime');
    const client = new FakeClient('old-session');
    (globalThis as Record<symbol, unknown>)[key] = {
      client: client as unknown as HappySessionClientLike, mapper: null, uiManager: null, config: null, settings: null,
      credentials: null, authenticated: true, keepAliveTimer: null, thinking: false, consecutiveFailures: 0,
      failureWarningShown: false, notifiedSessionIds: new Set<string>(), disabled: false, pi: null, lastCtx: null,
    };

    const h = startPi();
    await newSession(h, 'reload');
    expect((globalThis as Record<symbol, { enabled?: boolean }>)[key]!.enabled).toBe(true);
    expect(client.close).not.toHaveBeenCalled();
  });
});
