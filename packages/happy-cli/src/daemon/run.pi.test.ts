import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: null as any,
  webhook: null as any,
  children: null as any,
  access: vi.fn(),
  mkdir: vi.fn(),
  readSettings: vi.fn(),
  isTmuxAvailable: vi.fn(),
  spawnInTmux: vi.fn(),
  spawn: vi.fn(),
  isPiHappyInstalled: vi.fn(),
  piRunsInConsole: vi.fn(),
  startPiConsole: vi.fn(),
  logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() },
}));

vi.mock('axios', () => ({ default: { get: vi.fn() } }));
vi.mock('os', async (importOriginal) => {
  const original = await importOriginal<typeof import('os')>();
  return { ...original, default: { ...original, homedir: () => '/home/person' } };
});
vi.mock('fs/promises', () => ({ default: { access: mocks.access, mkdir: mocks.mkdir } }));
vi.mock('@/ui/logger', () => ({ logger: mocks.logger }));
vi.mock('@/configuration', () => ({ configuration: { serverUrl: 'http://test.invalid', happyHomeDir: '/test-home' } }));
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: async () => ({ credentials: { token: 'test-token' }, machineId: 'machine-1' }) }));
vi.mock('@/ui/doctor', () => ({ getEnvironmentInfo: () => ({}) }));
vi.mock('@/utils/caffeinate', () => ({ startCaffeinate: () => false, stopCaffeinate: vi.fn() }));
vi.mock('@/utils/detectCLI', () => ({ detectCLIAvailability: () => ({}) }));
vi.mock('@/utils/spawnHappyCLI', () => ({ spawnHappyCLI: mocks.spawn }));
vi.mock('@/utils/tmux', () => ({
  isTmuxAvailable: mocks.isTmuxAvailable,
  getTmuxUtilities: () => ({ spawnInTmux: mocks.spawnInTmux }),
  parseTmuxSessionIdentifier: vi.fn(),
  formatTmuxSessionIdentifier: vi.fn(),
}));
vi.mock('@/resume/localHappyAgentAuth', () => ({ detectResumeSupport: () => ({}), hasLocalHappyAgentAuth: () => false }));
vi.mock('./piInstalled', () => ({
  isPiHappyInstalled: mocks.isPiHappyInstalled,
  PI_HAPPY_INSTALL_COMMAND: 'pi install git:github.com/Ansarac/pi-happy',
}));
vi.mock('./piConsole', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./piConsole')>()),
  piRunsInConsole: mocks.piRunsInConsole,
  startPiConsole: mocks.startPiConsole,
}));
vi.mock('./happyTerminalBoot', () => ({ startHappyTerminalDaemon: vi.fn() }));
vi.mock('@/persistence', () => ({
  readPersistedSessions: () => ({}),
  readSettings: mocks.readSettings,
  persistSession: vi.fn(), removePersistedSession: vi.fn(), markSessionStopped: vi.fn(), writeDaemonState: vi.fn(), readDaemonState: vi.fn(),
  acquireDaemonLock: async () => ({}), releaseDaemonLock: vi.fn(),
}));
vi.mock('./controlClient', () => ({
  isDaemonRunningCurrentlyInstalledHappyVersion: async () => false,
  stopDaemon: vi.fn(), cleanupDaemonState: vi.fn(),
}));
vi.mock('./controlServer', () => ({ startDaemonControlServer: async (options: any) => {
  mocks.webhook = options.onHappySessionWebhook;
  mocks.children = options.getChildren;
  return { port: 0, stop: vi.fn() };
} }));
vi.mock('@/api/api', () => ({ ApiClient: { create: async () => ({
  getOrCreateMachine: async () => ({ id: 'machine-1' }),
  machineSyncClient: () => ({
    setRPCHandlers: (handlers: any) => { mocks.handlers = handlers; },
    // Stop boot after capturing the real spawn closure, before heartbeat timers.
    connect: () => { throw new Error('test boot complete'); },
  }),
}) } }));

import { startDaemon } from './run';

const EXTENSION = '/opt/pi-happy/extensions/index.ts';
const piMetadata = { path: '/project', machineId: 'machine-1', flavor: 'pi', hostPid: 777 };

describe('daemon pi spawn', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.access.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.isTmuxAvailable.mockResolvedValue(true);
    mocks.piRunsInConsole.mockReturnValue(false);
    mocks.startPiConsole.mockResolvedValue({ success: true });
    mocks.isPiHappyInstalled.mockResolvedValue(true);
    mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true, piExtensionPath: EXTENSION });
    mocks.spawnInTmux.mockResolvedValue({ success: true, sessionId: 'work:happy-1-pi', pid: 777 });
    // Never register real process handlers or exit.
    vi.spyOn(process, 'on').mockReturnValue(process);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('test exit'); });
    await expect(startDaemon()).rejects.toThrow('test exit');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const spawnPi = (extra: Record<string, unknown> = {}) =>
    mocks.handlers.spawnSession({ directory: '/project', agent: 'pi', ...extra });

  it('errors without spawning when tmux is missing, even with TMUX_SESSION_NAME set', async () => {
    mocks.isTmuxAvailable.mockResolvedValue(false);
    expect(await spawnPi({ environmentVariables: { TMUX_SESSION_NAME: 'work' } })).toEqual({
      type: 'error',
      errorMessage: 'pi sessions run in tmux, and tmux was not found on this machine. Install tmux and try again.',
    });
    expect(mocks.spawnInTmux).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  describe('without piExtensionPath, pi-happy must come from `pi install`', () => {
    const INSTALL = 'pi install git:github.com/Ansarac/pi-happy';
    const withoutOverride = (piExtensionPath?: string) =>
      mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true, piExtensionPath });

    it.each([undefined, '', '   '])('errors with the install command when `pi list` lacks pi-happy (piExtensionPath %j)', async (piExtensionPath) => {
      withoutOverride(piExtensionPath);
      mocks.isPiHappyInstalled.mockResolvedValue(false);
      expect(await spawnPi()).toMatchObject({
        type: 'error',
        errorMessage: expect.stringContaining(INSTALL),
      });
      expect(mocks.spawnInTmux).not.toHaveBeenCalled();
    });

    it.each([true, undefined])('starts `pi --happy` with no -e when pi-happy is installed or cannot be told (%s)', async (installed) => {
      withoutOverride();
      mocks.isPiHappyInstalled.mockResolvedValue(installed);
      const pending = spawnPi({ modelMode: 'gpt-5', effortLevel: 'low' });
      await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));
      const command: string = mocks.spawnInTmux.mock.calls[0][0][0];
      expect(command).toMatch(/exec pi --happy --model 'gpt-5' --thinking 'low'$/);
      expect(command).not.toContain(' -e ');
      expect(mocks.access).not.toHaveBeenCalledWith(expect.stringContaining('index.ts'));
      mocks.webhook('pi-session-1', piMetadata);
      expect(await pending).toEqual({ type: 'success', sessionId: 'pi-session-1' });
    });

    it('does not run `pi list` when piExtensionPath is set', async () => {
      mocks.isPiHappyInstalled.mockResolvedValue(false);
      const pending = spawnPi();
      await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));
      expect(mocks.isPiHappyInstalled).not.toHaveBeenCalled();
      mocks.webhook('pi-session-1', piMetadata);
      await pending;
    });

    it('names the install command when pi never reports in', async () => {
      withoutOverride();
      vi.useFakeTimers();
      const pending = spawnPi();
      await vi.advanceTimersByTimeAsync(15_001);
      expect(await pending).toMatchObject({ type: 'error', errorMessage: expect.stringContaining(INSTALL) });
    });
  });

  it.each(['index.ts', './extensions/index.ts', '../pi-happy/index.ts', '~user/index.ts'])('errors when piExtensionPath %j is not absolute', async (piExtensionPath) => {
    mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true, piExtensionPath });
    const result = await spawnPi();
    expect(result).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('absolute') });
    expect((result as any).errorMessage).toContain(piExtensionPath);
    expect(mocks.spawnInTmux).not.toHaveBeenCalled();
  });

  describe('pre-checks run before the directory is created', () => {
    const missingDirectory = () => mocks.access.mockImplementation(async (path: string) => {
      if (path === '/new/project') throw new Error('ENOENT');
    });
    const spawnInNewDirectory = () => spawnPi({ directory: '/new/project' });

    it('leaves no directory when tmux is missing', async () => {
      missingDirectory();
      mocks.isTmuxAvailable.mockResolvedValue(false);
      expect(await spawnInNewDirectory()).toMatchObject({ type: 'error' });
      expect(mocks.mkdir).not.toHaveBeenCalled();
    });

    it('leaves no directory when pi-happy is not installed', async () => {
      missingDirectory();
      mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true });
      mocks.isPiHappyInstalled.mockResolvedValue(false);
      expect(await spawnInNewDirectory()).toMatchObject({ type: 'error' });
      expect(mocks.mkdir).not.toHaveBeenCalled();
    });

    it('leaves no directory when piExtensionPath is relative', async () => {
      missingDirectory();
      const piExtensionPath = 'relative/index.ts';
      mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true, piExtensionPath });
      expect(await spawnInNewDirectory()).toMatchObject({ type: 'error' });
      expect(mocks.mkdir).not.toHaveBeenCalled();
    });

    it('leaves no directory when the extension file does not exist', async () => {
      mocks.access.mockImplementation(async (path: string) => {
        if (path === '/new/project' || path === EXTENSION) throw new Error('ENOENT');
      });
      expect(await spawnInNewDirectory()).toMatchObject({ type: 'error' });
      expect(mocks.mkdir).not.toHaveBeenCalled();
    });

    it('still creates the directory once the checks pass', async () => {
      missingDirectory();
      const pending = spawnInNewDirectory();
      await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));
      expect(mocks.mkdir).toHaveBeenCalledWith('/new/project', { recursive: true });
      mocks.webhook('pi-session-1', piMetadata);
      expect(await pending).toEqual({ type: 'success', sessionId: 'pi-session-1' });
    });
  });

  it('errors when the extension file does not exist', async () => {
    mocks.access.mockImplementation(async (path: string) => {
      if (path === EXTENSION) throw new Error('ENOENT');
    });
    const result = await spawnPi();
    expect(result).toMatchObject({ type: 'error', errorMessage: expect.stringContaining(EXTENSION) });
    expect((result as any).errorMessage).toContain('piExtensionPath');
    expect(mocks.spawnInTmux).not.toHaveBeenCalled();
  });

  it('starts pi in tmux with the extension and daemon env, and resolves on the first webhook', async () => {
    const pending = spawnPi({ environmentVariables: { TMUX_SESSION_NAME: 'work', FOO: 'bar' } });
    await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));

    const [commands, tmuxOptions, env] = mocks.spawnInTmux.mock.calls[0];
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatch(/exec pi --happy -e '\/opt\/pi-happy\/extensions\/index\.ts'$/);
    expect(tmuxOptions).toMatchObject({ sessionName: 'work', cwd: '/project', windowName: expect.stringMatching(/-pi$/) });
    expect(env).toMatchObject({
      HAPPY_STARTED_BY: 'daemon',
      HAPPY_HOME_DIR: '/test-home',
      HAPPY_SERVER_URL: 'http://test.invalid',
      FOO: 'bar',
    });
    expect(mocks.spawn).not.toHaveBeenCalled();

    // Tracked by the pane pid, not resolved before pi reports in.
    expect(mocks.children().map((child: any) => child.pid)).toEqual([777]);
    // Set by the daemon, which is what later allows /new to replace the id.
    expect(mocks.children()[0].spawnedAgent).toBe('pi');
    mocks.webhook('pi-session-1', piMetadata);
    expect(await pending).toEqual({ type: 'success', sessionId: 'pi-session-1' });

    // /new in the same pane replaces the tracked session.
    mocks.webhook('pi-session-2', piMetadata);
    expect(mocks.children()).toHaveLength(1);
    expect(mocks.children()[0]).toMatchObject({ startedBy: 'daemon', happySessionId: 'pi-session-2' });
  });

  it('expands ~ in the extension path', async () => {
    mocks.readSettings.mockResolvedValue({ schemaVersion: 2, onboardingCompleted: true, piExtensionPath: "~/it's/index.ts" });
    const pending = spawnPi();
    await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));

    expect(mocks.access).toHaveBeenCalledWith("/home/person/it's/index.ts");
    const [commands, tmuxOptions] = mocks.spawnInTmux.mock.calls[0];
    expect(commands[0]).toContain(`exec pi --happy -e '/home/person/it'\\''s/index.ts'`);
    expect(tmuxOptions.sessionName).toBe('happy');
    mocks.webhook('pi-session-1', piMetadata);
    expect(await pending).toEqual({ type: 'success', sessionId: 'pi-session-1' });
  });

  it.each([
    [{}, 'happy'],
    [{ environmentVariables: { TMUX_SESSION_NAME: '' } }, 'happy'],
    [{ environmentVariables: { TMUX_SESSION_NAME: '  ' } }, 'happy'],
    [{ environmentVariables: { TMUX_SESSION_NAME: 'work' } }, 'work'],
  ])('picks the tmux session for %j: %s', async (extra, expected) => {
    const pending = spawnPi(extra);
    await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));
    expect(mocks.spawnInTmux.mock.calls[0][1].sessionName).toBe(expected);
    mocks.webhook('pi-session-1', piMetadata);
    await pending;
  });

  describe('defaults from the app', () => {
    const launch = async (extra: Record<string, unknown>) => {
      const pending = spawnPi(extra);
      await vi.waitFor(() => expect(mocks.spawnInTmux).toHaveBeenCalledTimes(1));
      const command: string = mocks.spawnInTmux.mock.calls[0][0][0];
      mocks.webhook('pi-session-1', piMetadata);
      await pending;
      return command;
    };

    it('passes --model and --thinking', async () => {
      const command = await launch({ modelMode: 'anthropic/claude-sonnet-4-5', effortLevel: 'high', permissionMode: 'yolo' });
      expect(command).toContain(`exec pi --happy -e '${EXTENSION}' --model 'anthropic/claude-sonnet-4-5' --thinking 'high'`);
      expect(command).not.toContain('yolo');
    });

    it('passes only the one that is given', async () => {
      expect(await launch({ effortLevel: 'xhigh' })).toMatch(/exec pi --happy -e '[^']+' --thinking 'xhigh'/);
      vi.clearAllMocks();
      expect(await launch({ modelMode: 'gpt-5:high' })).toMatch(/exec pi --happy -e '[^']+' --model 'gpt-5:high'/);
    });

    it('omits both when absent', async () => {
      const command = await launch({});
      expect(command).not.toContain('--model');
      expect(command).not.toContain('--thinking');
    });

    it.each(['', 'ultra', 'HIGH', 'high; id'])('ignores effortLevel %j', async (effortLevel) => {
      expect(await launch({ effortLevel })).not.toContain('--thinking');
    });

    it.each(["x'; touch /tmp/pwn; '", 'a b', '$(id)', '`id`', 'a\nb', 'x'.repeat(201)])('ignores modelMode %j', async (modelMode) => {
      expect(await launch({ modelMode })).not.toContain('--model');
    });

    it('quotes each value as one shell word', async () => {
      const { buildPiDefaultArgs } = await import('./run');
      expect(buildPiDefaultArgs({ modelMode: 'm', effortLevel: 'low' })).toEqual(['--model', "'m'", '--thinking', "'low'"]);
    });
  });

  it('returns the tmux error without falling back to a regular spawn', async () => {
    mocks.spawnInTmux.mockResolvedValue({ success: false, error: 'no server running' });
    const result = await spawnPi({ environmentVariables: { TMUX_SESSION_NAME: 'work' } });
    expect(result).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('no server running') });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.children()).toHaveLength(0);
  });

  it('times out when pi never reports in', async () => {
    vi.useFakeTimers();
    const pending = spawnPi();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(await pending).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('timeout') });
  });

  describe('on Windows (no tmux: a console window)', () => {
    const winMetadata = { path: 'c:/Work/Project', machineId: 'machine-1', flavor: 'pi', startedBy: 'daemon', hostPid: 4242 };
    const spawnWin = (extra: Record<string, unknown> = {}) =>
      mocks.handlers.spawnSession({ directory: String.raw`C:\work\project`, agent: 'pi', ...extra });

    beforeEach(() => {
      mocks.piRunsInConsole.mockReturnValue(true);
      mocks.isTmuxAvailable.mockResolvedValue(false);
    });

    it('opens pi in a console window with the daemon env, and adopts the pid of the first matching webhook', async () => {
      const pending = spawnWin({ modelMode: 'openai/gpt-5', effortLevel: 'high', environmentVariables: { FOO: 'bar' } });
      await vi.waitFor(() => expect(mocks.startPiConsole).toHaveBeenCalledTimes(1));

      const [directory, piArgs, env] = mocks.startPiConsole.mock.calls[0];
      expect(directory).toBe(String.raw`C:\work\project`);
      expect(piArgs).toEqual(['--happy', '-e', EXTENSION, '--model', 'openai/gpt-5', '--thinking', 'high']);
      expect(env).toMatchObject({ HAPPY_STARTED_BY: 'daemon', HAPPY_HOME_DIR: '/test-home', HAPPY_SERVER_URL: 'http://test.invalid', FOO: 'bar' });
      expect(mocks.spawnInTmux).not.toHaveBeenCalled();
      expect(mocks.children()).toHaveLength(0);

      // Another pi in the same folder started from a terminal is not the spawn.
      mocks.webhook('terminal-pi', { ...winMetadata, startedBy: 'terminal', hostPid: 1111 });
      // A daemon-started pi elsewhere is not either.
      mocks.webhook('other-dir', { ...winMetadata, path: String.raw`C:\elsewhere`, hostPid: 2222 });

      mocks.webhook('pi-session-1', winMetadata);
      expect(await pending).toEqual({ type: 'success', sessionId: 'pi-session-1' });
      const tracked = mocks.children().find((child: any) => child.pid === 4242);
      expect(tracked).toMatchObject({ startedBy: 'daemon', spawnedAgent: 'pi', happySessionId: 'pi-session-1' });

      // /new keeps the pid and replaces the tracked session.
      mocks.webhook('pi-session-2', winMetadata);
      expect(mocks.children().find((child: any) => child.pid === 4242)).toMatchObject({ happySessionId: 'pi-session-2' });
    });

    it('returns the start error', async () => {
      mocks.startPiConsole.mockResolvedValue({ success: false, error: 'start exited with code 1' });
      expect(await spawnWin()).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('start exited with code 1') });
      mocks.webhook('late', winMetadata);
      expect(mocks.children().find((child: any) => child.pid === 4242)?.startedBy).not.toBe('daemon');
    });

    it('times out when pi never reports in', async () => {
      vi.useFakeTimers();
      const pending = spawnWin();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await pending).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('never reported') });
    });
  });
});
