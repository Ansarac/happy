import { describe, it, expect, vi, beforeEach } from 'vitest';
import { claudeLocal } from './claudeLocal';

// Use vi.hoisted to ensure mock functions are available when vi.mock factory runs
const {
    mockSpawn,
    mockClaudeFindLastSession,
    mockStartSessionSandbox,
    mockWrapCommand,
    mockSandboxCleanup,
    mockSandboxEnv,
} = vi.hoisted(() => ({
    mockSpawn: vi.fn(),
    mockClaudeFindLastSession: vi.fn(),
    mockStartSessionSandbox: vi.fn(),
    mockWrapCommand: vi.fn(),
    mockSandboxCleanup: vi.fn(),
    mockSandboxEnv: vi.fn(),
}));

vi.mock('cross-spawn', () => ({
    spawn: mockSpawn
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
    }
}));

vi.mock('./utils/claudeFindLastSession', () => ({
    claudeFindLastSession: mockClaudeFindLastSession
}));

vi.mock('./utils/path', () => ({
    getProjectPath: vi.fn((path: string) => path)
}));

vi.mock('./utils/systemPrompt', () => ({
    systemPrompt: 'test-system-prompt'
}));

vi.mock('node:fs', () => ({
    mkdirSync: vi.fn(),
    existsSync: vi.fn(() => true)
}));

vi.mock('./utils/claudeCheckSession', () => ({
    claudeCheckSession: vi.fn(() => true) // Always return true (session exists)
}));

vi.mock('@/sandbox/session', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/sandbox/session')>()),
    startSessionSandbox: mockStartSessionSandbox,
}));

const enforcedSandbox = {
    enforced: true as const,
    platform: 'linux' as const,
    networkMode: 'allowed' as const,
    denyRead: ['~/.ssh'],
    allowWrite: [],
    unixSocketsBlocked: true,
};

const sandboxInfo = {
    v: 1 as const,
    platform: 'linux' as const,
    networkMode: 'allowed' as const,
    writable: ['/tmp/workspace', '/tmp'],
    deniedRead: ['~/.ssh'],
    unixSocketsBlocked: true,
    workspaceRoot: '/tmp/workspace',
};

const sandboxConfig = {
    enabled: true,
    workspaceRoot: '~/projects',
    sessionIsolation: 'workspace' as const,
    customWritePaths: [],
    denyReadPaths: ['~/.ssh'],
    extraWritePaths: ['/tmp'],
    denyWritePaths: ['.env'],
    networkMode: 'allowed' as const,
    allowedDomains: [],
    deniedDomains: [],
    allowLocalBinding: true,
    allowEnv: [],
    secretEnvFiles: {},
};

describe('claudeLocal --continue handling', () => {
    let onSessionFound: any;

    beforeEach(() => {
        // Mock spawn to resolve immediately
        mockSpawn.mockReturnValue({
            stdio: [null, null, null, null],
            on: vi.fn((event, callback) => {
                // Immediately call the 'exit' callback
                if (event === 'exit') {
                    process.nextTick(() => callback(0));
                }
            }),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            kill: vi.fn(),
            stdout: { on: vi.fn() },
            stderr: { on: vi.fn() },
            stdin: {
                on: vi.fn(),
                end: vi.fn()
            }
        });

        onSessionFound = vi.fn();

        // Reset mocks
        vi.clearAllMocks();
        mockWrapCommand.mockResolvedValue('wrapped claude command');
        mockSandboxCleanup.mockResolvedValue(undefined);
        mockSandboxEnv.mockImplementation((_base: unknown, explicit?: Record<string, string>) => ({ FILTERED: '1', ...explicit }));
        mockStartSessionSandbox.mockImplementation(async (config?: { enabled?: boolean }) => (
            config?.enabled
                ? { enforced: enforcedSandbox, info: sandboxInfo, wrap: mockWrapCommand, env: mockSandboxEnv, cleanup: mockSandboxCleanup }
                : null
        ));
    });

    it('should convert --continue to --resume with last session ID', async () => {
        // Mock claudeFindLastSession to return a session ID
        mockClaudeFindLastSession.mockReturnValue('123e4567-e89b-12d3-a456-426614174000');

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: ['--continue'] // User wants to continue last session
        });

        // Verify spawn was called
        expect(mockSpawn).toHaveBeenCalled();

        // Get the args passed to spawn (second argument is the array)
        const spawnArgs = mockSpawn.mock.calls[0][1];

        // Should NOT contain --continue (converted to --resume)
        expect(spawnArgs).not.toContain('--continue');

        // Should NOT contain --session-id (no conflict)
        expect(spawnArgs).not.toContain('--session-id');

        // Should contain --resume with the found session ID
        expect(spawnArgs).toContain('--resume');
        expect(spawnArgs).toContain('123e4567-e89b-12d3-a456-426614174000');

        // Should notify about the session
        expect(onSessionFound).toHaveBeenCalledWith('123e4567-e89b-12d3-a456-426614174000');
    });

    it('should create new session when --continue but no sessions exist', async () => {
        // Mock claudeFindLastSession to return null (no sessions)
        mockClaudeFindLastSession.mockReturnValue(null);

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: ['--continue']
        });

        const spawnArgs = mockSpawn.mock.calls[0][1];

        // Should contain --session-id for new session
        expect(spawnArgs).toContain('--session-id');

        // Should not contain --resume or --continue
        expect(spawnArgs).not.toContain('--resume');
        expect(spawnArgs).not.toContain('--continue');
    });

    it('should add --session-id for normal new sessions without --continue', async () => {
        mockClaudeFindLastSession.mockReturnValue(null);

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: [] // No session flags - new session
        });

        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).toContain('--session-id');
        expect(spawnArgs).not.toContain('--continue');
        expect(spawnArgs).not.toContain('--resume');
    });

    it('should handle --resume with specific session ID without conflict', async () => {
        mockClaudeFindLastSession.mockReturnValue(null);

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: 'existing-session-123',
            path: '/tmp',
            onSessionFound,
            claudeArgs: [] // No --continue
        });

        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).toContain('--resume');
        expect(spawnArgs).toContain('existing-session-123');
        expect(spawnArgs).not.toContain('--session-id');
    });

    it('should remove --continue from claudeArgs after conversion', async () => {
        mockClaudeFindLastSession.mockReturnValue('session-456');

        const claudeArgs = ['--continue', '--other-flag'];

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs
        });

        // Verify spawn was called without --continue (it gets converted to --resume)
        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).not.toContain('--continue');
        expect(spawnArgs).toContain('--other-flag');
    });

    it('should pass --resume to Claude when no session ID provided', async () => {
        const claudeArgs = ['--resume'];

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs
        });

        // --resume should still be in spawn args (NOT extracted)
        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).toContain('--resume');
        // Should NOT have auto-found session ID
        expect(spawnArgs).not.toContain('--session-id');
    });

    it('should extract and use --resume <id> when session ID is provided', async () => {
        mockClaudeFindLastSession.mockReturnValue(null);
        const claudeArgs = ['--resume', 'abc-123-def'];

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs
        });

        // Should use provided ID in spawn args
        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).toContain('--resume');
        expect(spawnArgs).toContain('abc-123-def');
        // Should NOT add --session-id (resume takes precedence)
        expect(spawnArgs).not.toContain('--session-id');
        // Should notify about the session being resumed
        expect(onSessionFound).toHaveBeenCalledWith('abc-123-def');
    });

    it('should handle -r short flag same as --resume', async () => {
        const claudeArgs = ['-r'];

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs
        });

        const spawnArgs = mockSpawn.mock.calls[0][1];
        expect(spawnArgs).toContain('-r');
    });

    it('should start the sandbox, wrap command, and cleanup on exit', async () => {
        const onSandboxEnforced = vi.fn();
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp/workspace',
            onSessionFound,
            claudeArgs: [],
            sandboxConfig,
            onSandboxEnforced,
            claudeEnvVars: { CHOSEN_BY_USER: '1' },
        });

        expect(mockStartSessionSandbox).toHaveBeenCalledWith(sandboxConfig, '/tmp/workspace', 'claude-local');
        // Claude gets the sandbox-filtered env (plus --claude-env), never process.env wholesale.
        expect(mockSandboxEnv).toHaveBeenCalledWith(expect.objectContaining({ CHOSEN_BY_USER: '1' }), { CHOSEN_BY_USER: '1' });
        expect(mockWrapCommand).toHaveBeenCalledWith(expect.stringContaining('--dangerously-skip-permissions'));
        expect(onSandboxEnforced).toHaveBeenCalledWith(enforcedSandbox);
        expect(mockSpawn).toHaveBeenCalledWith(
            'wrapped claude command',
            [],
            expect.objectContaining({ shell: true, cwd: '/tmp/workspace', env: { FILTERED: '1', CHOSEN_BY_USER: '1' } }),
        );
        expect(mockSandboxCleanup).toHaveBeenCalledTimes(1);
    });

    it('appends the sandbox note to the system prompt Happy passes, only when sandboxed', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp/workspace',
            onSessionFound,
            claudeArgs: [],
            sandboxConfig,
        });
        const wrapped = mockWrapCommand.mock.calls[0][0] as string;
        expect(wrapped).toContain('Happy sandbox');
        expect(wrapped).toContain('do not try to work around the sandbox');
        // one --append-system-prompt, carrying both
        expect(wrapped.match(/--append-system-prompt/g)).toHaveLength(1);

        mockSpawn.mockClear();
        await claudeLocal({ abort: new AbortController().signal, sessionId: null, path: '/tmp', onSessionFound, claudeArgs: [] });
        expect(mockSpawn.mock.calls[0][1].join('\n')).not.toContain('Happy sandbox');
    });

    it('refuses to run Claude when the sandbox cannot be enforced', async () => {
        const { SandboxUnavailableError } = await import('@/sandbox/session');
        mockStartSessionSandbox.mockRejectedValue(new SandboxUnavailableError('socat not installed', 'claude-local'));
        const onSandboxEnforced = vi.fn();

        await expect(claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: [],
            sandboxConfig,
            onSandboxEnforced,
        })).rejects.toBeInstanceOf(SandboxUnavailableError);

        // Never falls back to an unsandboxed Claude.
        expect(mockSpawn).not.toHaveBeenCalled();
        expect(mockWrapCommand).not.toHaveBeenCalled();
        expect(onSandboxEnforced).not.toHaveBeenCalled();
    });

    it('refuses and cleans up when wrapping the command fails', async () => {
        const { SandboxUnavailableError } = await import('@/sandbox/session');
        mockWrapCommand.mockRejectedValue(new Error('wrap failed'));

        await expect(claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: [],
            sandboxConfig,
        })).rejects.toBeInstanceOf(SandboxUnavailableError);

        expect(mockSpawn).not.toHaveBeenCalled();
        expect(mockSandboxCleanup).toHaveBeenCalledTimes(1);
    });

    it('does not add --dangerously-skip-permissions without an enforced sandbox', async () => {
        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            claudeArgs: [],
            sandboxConfig: { ...sandboxConfig, enabled: false },
        });

        expect(mockSpawn).toHaveBeenCalledWith('node', expect.any(Array), expect.objectContaining({ shell: false }));
        expect(mockSpawn.mock.calls[0][1]).not.toContain('--dangerously-skip-permissions');
    });
    it('passes happy --model on to the interactive Claude', async () => {
        mockClaudeFindLastSession.mockReturnValue(null);

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            model: 'claude-sonnet-5-5',
        });

        const spawnArgs: string[] = mockSpawn.mock.calls[0][1];
        expect(spawnArgs.slice(spawnArgs.indexOf('--model'), spawnArgs.indexOf('--model') + 2)).toEqual(['--model', 'claude-sonnet-5-5']);
    });

    it('leaves a --model already in the Claude arguments alone', async () => {
        mockClaudeFindLastSession.mockReturnValue(null);

        await claudeLocal({
            abort: new AbortController().signal,
            sessionId: null,
            path: '/tmp',
            onSessionFound,
            model: 'claude-sonnet-5-5',
            claudeArgs: ['--model', 'claude-haiku-5-5'],
        });

        const spawnArgs: string[] = mockSpawn.mock.calls[0][1];
        expect(spawnArgs.filter(arg => arg === '--model')).toHaveLength(1);
        expect(spawnArgs).toContain('claude-haiku-5-5');
        expect(spawnArgs).not.toContain('claude-sonnet-5-5');
    });
});
