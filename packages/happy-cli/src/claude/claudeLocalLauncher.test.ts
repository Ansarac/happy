import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockClaudeLocal,
    mockCreateSessionScanner,
} = vi.hoisted(() => ({
    mockClaudeLocal: vi.fn(),
    mockCreateSessionScanner: vi.fn(),
}));

vi.mock('./claudeLocal', () => ({
    claudeLocal: mockClaudeLocal,
    ExitCodeError: class ExitCodeError extends Error {
        exitCode: number;

        constructor(exitCode: number) {
            super(`Process exited with code: ${exitCode}`);
            this.exitCode = exitCode;
        }
    },
}));

vi.mock('./utils/sessionScanner', () => ({
    createSessionScanner: mockCreateSessionScanner,
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
    },
}));

import { claudeLocalLauncher } from './claudeLocalLauncher';

type QueueHandler = (message: string, mode: { permissionMode: 'default' }) => void;
type ScannerOptions = {
    sessionId: string | null;
    workingDirectory: string;
    env?: NodeJS.ProcessEnv;
    onMessage: (message: any) => void;
};

function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('claudeLocalLauncher', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockCreateSessionScanner.mockResolvedValue({
            onNewSession: vi.fn(),
            cleanup: vi.fn(async () => {}),
        });
    });

    it('aborts local Claude Code when an app message requests remote control', async () => {
        const localRun = createDeferred<void>();
        const observed: {
            queueHandler?: QueueHandler;
            localAbortSignal?: AbortSignal;
        } = {};
        let queuedMessages = 0;

        mockClaudeLocal.mockImplementation(async (opts: { abort: AbortSignal }) => {
            observed.localAbortSignal = opts.abort;
            await localRun.promise;
        });

        const session = {
            sessionId: 'claude-session-1',
            path: '/tmp/project',
            client: {
                sendClaudeSessionMessage: vi.fn(),
                sendClaudeSessionMessageFromLocalTranscript: vi.fn(async () => {}),
                closeClaudeSessionTurn: vi.fn(),
                rpcHandlerManager: {
                    registerHandler: vi.fn(),
                },
            },
            queue: {
                reset: vi.fn(() => {
                    queuedMessages = 0;
                }),
                setOnMessage: vi.fn((handler: QueueHandler | null) => {
                    observed.queueHandler = handler ?? undefined;
                }),
                size: vi.fn(() => queuedMessages),
            },
            addSessionFoundCallback: vi.fn(),
            removeSessionFoundCallback: vi.fn(),
            onAbort: vi.fn(),
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            consumeOneTimeFlags: vi.fn(),
            claudeEnvVars: undefined,
            claudeArgs: undefined,
            mcpServers: {},
            allowedTools: [],
            hookSettingsPath: '/tmp/hook-settings.json',
            sandboxConfig: undefined,
        };

        const launcher = claudeLocalLauncher(session as any);

        await vi.waitFor(() => {
            expect(observed.localAbortSignal).toBeDefined();
            expect(observed.queueHandler).toBeDefined();
        });

        queuedMessages = 1;
        const handler = observed.queueHandler;
        const signal = observed.localAbortSignal;
        if (!handler || !signal) {
            throw new Error('local launcher did not start');
        }
        handler('from app', { permissionMode: 'default' });

        await vi.waitFor(() => {
            expect(signal.aborted).toBe(true);
        });
        expect(session.client.closeClaudeSessionTurn).not.toHaveBeenCalledWith('cancelled');

        localRun.resolve();

        await expect(launcher).resolves.toEqual({ type: 'switch' });
        expect(session.client.closeClaudeSessionTurn).toHaveBeenCalledWith('completed');
    });

    it('routes scanner messages through local transcript replay so attachments can be uploaded', async () => {
        const localRun = createDeferred<void>();
        let scannerOptions: ScannerOptions | undefined;

        mockCreateSessionScanner.mockImplementation(async (opts: ScannerOptions) => {
            scannerOptions = opts;
            return {
                onNewSession: vi.fn(),
                cleanup: vi.fn(async () => {}),
            };
        });
        mockClaudeLocal.mockImplementation(async () => {
            await localRun.promise;
        });

        const session = {
            sessionId: 'claude-session-1',
            path: '/tmp/project',
            client: {
                sendClaudeSessionMessage: vi.fn(),
                sendClaudeSessionMessageFromLocalTranscript: vi.fn(async () => {}),
                closeClaudeSessionTurn: vi.fn(),
                rpcHandlerManager: {
                    registerHandler: vi.fn(),
                },
            },
            queue: {
                reset: vi.fn(),
                setOnMessage: vi.fn(),
                size: vi.fn(() => 0),
            },
            addSessionFoundCallback: vi.fn(),
            removeSessionFoundCallback: vi.fn(),
            onAbort: vi.fn(),
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            consumeOneTimeFlags: vi.fn(),
            claudeEnvVars: undefined,
            claudeArgs: undefined,
            mcpServers: {},
            allowedTools: [],
            hookSettingsPath: '/tmp/hook-settings.json',
            sandboxConfig: undefined,
        };

        const launcher = claudeLocalLauncher(session as any);

        await vi.waitFor(() => {
            expect(scannerOptions).toBeDefined();
        });

        scannerOptions!.onMessage({
            type: 'user',
            uuid: 'u-image-1',
            message: {
                content: [
                    { type: 'text', text: 'look' },
                    {
                        type: 'image',
                        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
                    },
                ],
            },
        });

        await vi.waitFor(() => {
            expect(session.client.sendClaudeSessionMessageFromLocalTranscript).toHaveBeenCalledWith(
                expect.objectContaining({ uuid: 'u-image-1' }),
            );
        });
        expect(session.client.sendClaudeSessionMessage).not.toHaveBeenCalled();

        localRun.resolve();
        await launcher;
    });

    async function startWithMetadata(initial: Record<string, unknown>, claudeEnvVars?: Record<string, string>) {
        const localRun = createDeferred<void>();
        let scannerOptions: ScannerOptions | undefined;
        const state = { metadata: initial };

        mockCreateSessionScanner.mockImplementation(async (opts: ScannerOptions) => {
            scannerOptions = opts;
            return {
                onNewSession: vi.fn(),
                cleanup: vi.fn(async () => {}),
            };
        });
        mockClaudeLocal.mockImplementation(async () => {
            await localRun.promise;
        });

        const updateMetadata = vi.fn((handler: (m: Record<string, unknown>) => Record<string, unknown>) => {
            state.metadata = handler(state.metadata);
        });
        const session = {
            sessionId: 'claude-session-1',
            path: '/tmp/project',
            client: {
                sendClaudeSessionMessage: vi.fn(),
                sendClaudeSessionMessageFromLocalTranscript: vi.fn(async () => {}),
                closeClaudeSessionTurn: vi.fn(),
                updateMetadata,
                rpcHandlerManager: {
                    registerHandler: vi.fn(),
                },
            },
            queue: {
                reset: vi.fn(),
                setOnMessage: vi.fn(),
                size: vi.fn(() => 0),
            },
            addSessionFoundCallback: vi.fn(),
            removeSessionFoundCallback: vi.fn(),
            onAbort: vi.fn(),
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            consumeOneTimeFlags: vi.fn(),
            claudeEnvVars,
            claudeArgs: undefined,
            mcpServers: {},
            allowedTools: [],
            hookSettingsPath: '/tmp/hook-settings.json',
            sandboxConfig: undefined,
        };

        const launcher = claudeLocalLauncher(session as any);
        await vi.waitFor(() => {
            expect(scannerOptions).toBeDefined();
        });
        return {
            state,
            scannerOptions: scannerOptions!,
            forwarded: session.client.sendClaudeSessionMessageFromLocalTranscript,
            updateMetadata,
            send: (message: Record<string, unknown>) => scannerOptions!.onMessage(message),
            assistant: (uuid: string, model: string, extra: Record<string, unknown> = {}) =>
                scannerOptions!.onMessage({
                    type: 'assistant',
                    uuid,
                    timestamp: new Date().toISOString(),
                    message: { model, content: [] },
                    ...extra,
                }),
            finish: async () => {
                localRun.resolve();
                await launcher;
            },
        };
    }

    it('publishes the model local turns run, so a terminal /model switch reaches the app', async () => {
        // Started as `happy --model claude-sonnet-5-5`.
        const run = await startWithMetadata({ currentModelCode: 'claude-sonnet-5-5' });

        run.assistant('a1', 'claude-sonnet-5-5');
        expect(run.state.metadata.currentModelCode).toBe('claude-sonnet-5-5');

        // `/model opus` in the terminal: the next turn runs Opus, and the app must see it.
        run.assistant('a2', 'claude-opus-5-5');
        expect(run.state.metadata.currentModelCode).toBe('claude-opus-5-5');

        // Subagents, API error placeholders and user turns don't name the session's model.
        run.assistant('a3', 'claude-haiku-4-5', { isSidechain: true });
        run.assistant('a4', '<synthetic>');
        run.send({ type: 'user', uuid: 'u1', message: { content: 'hi' } });
        expect(run.state.metadata.currentModelCode).toBe('claude-opus-5-5');

        // Repeats of the published model don't rewrite metadata.
        const writes = run.updateMetadata.mock.calls.length;
        run.assistant('a5', 'claude-opus-5-5');
        expect(run.updateMetadata.mock.calls.length).toBe(writes);

        await run.finish();
    });

    it('keeps a published [1m] model while local turns run its base model', async () => {
        // Transcripts name the base model; the 1M context variant must survive.
        const run = await startWithMetadata({ currentModelCode: 'claude-opus-5-5[1m]' });

        run.assistant('a1', 'claude-opus-5-5');
        expect(run.state.metadata.currentModelCode).toBe('claude-opus-5-5[1m]');

        run.assistant('a2', 'claude-sonnet-5-5');
        expect(run.state.metadata.currentModelCode).toBe('claude-sonnet-5-5');

        await run.finish();
    });

    it('keeps replayed history out of the published model but still forwards it', async () => {
        // `happy --continue --model claude-opus-5-5` on a transcript whose earlier turns ran Sonnet.
        const run = await startWithMetadata({ currentModelCode: 'claude-opus-5-5' });

        run.assistant('old', 'claude-sonnet-5-5', { timestamp: new Date(Date.now() - 60_000).toISOString() });
        run.assistant('untimed', 'claude-sonnet-5-5', { timestamp: undefined });
        expect(run.state.metadata.currentModelCode).toBe('claude-opus-5-5');
        expect(run.updateMetadata).not.toHaveBeenCalled();
        await vi.waitFor(() => {
            expect(run.forwarded).toHaveBeenCalledWith(expect.objectContaining({ uuid: 'old' }));
        });

        run.assistant('live', 'claude-opus-5-5');
        run.assistant('switched', 'claude-haiku-5-5');
        expect(run.state.metadata.currentModelCode).toBe('claude-haiku-5-5');

        await run.finish();
    });

    it('scans transcripts under the CLAUDE_CONFIG_DIR Claude is given', async () => {
        const run = await startWithMetadata({}, { CLAUDE_CONFIG_DIR: '/other/claude' });
        expect(run.scannerOptions.env?.CLAUDE_CONFIG_DIR).toBe('/other/claude');
        await run.finish();
    });

    it('reports the underlying error when a launch throws, instead of a bare notice', async () => {
        // The SDK surfaces an unresolvable native binary as a plain Error; the
        // launcher used to drop it and report only "Process exited unexpectedly".
        const sdkFailure = new Error(
            'Native CLI binary for darwin-arm64 not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.'
        );
        mockClaudeLocal
            .mockRejectedValueOnce(sdkFailure)
            .mockResolvedValueOnce(undefined);

        const session = {
            sessionId: 'claude-session-3',
            path: '/tmp/project',
            client: {
                sendClaudeSessionMessage: vi.fn(),
                sendClaudeSessionMessageFromLocalTranscript: vi.fn(async () => {}),
                closeClaudeSessionTurn: vi.fn(),
                sendSessionEvent: vi.fn(),
                rpcHandlerManager: {
                    registerHandler: vi.fn(),
                },
            },
            queue: {
                reset: vi.fn(),
                setOnMessage: vi.fn(),
                size: vi.fn(() => 0),
            },
            addSessionFoundCallback: vi.fn(),
            removeSessionFoundCallback: vi.fn(),
            onAbort: vi.fn(),
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            consumeOneTimeFlags: vi.fn(),
            claudeEnvVars: undefined,
            claudeArgs: undefined,
            mcpServers: {},
            allowedTools: [],
            hookSettingsPath: '/tmp/hook-settings.json',
            sandboxConfig: undefined,
        };

        // The failed launch retries, so the second attempt settles the launcher.
        await expect(claudeLocalLauncher(session as any)).resolves.toEqual({ type: 'exit', code: 0 });

        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: `Process exited unexpectedly: ${sdkFailure.message}`,
        });
    });
});

describe('claudeLocalLauncher with the sandbox enabled', () => {
    const sandboxConfig = {
        enabled: true,
        sessionIsolation: 'workspace',
        customWritePaths: [],
        denyReadPaths: [],
        extraWritePaths: [],
        denyWritePaths: [],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
    };

    function createSandboxedSession() {
        const observed: { queueHandler?: QueueHandler; handlers: Record<string, () => Promise<void>> } = { handlers: {} };
        let queuedMessages = 0;
        const session = {
            sessionId: 'claude-session-1',
            path: '/tmp/project',
            client: {
                sendClaudeSessionMessageFromLocalTranscript: vi.fn(async () => {}),
                closeClaudeSessionTurn: vi.fn(),
                sendSessionEvent: vi.fn(),
                updateMetadata: vi.fn(),
                rpcHandlerManager: {
                    registerHandler: vi.fn((name: string, handler: () => Promise<void>) => {
                        observed.handlers[name] = handler;
                    }),
                },
            },
            queue: {
                reset: vi.fn(() => { queuedMessages = 0; }),
                setOnMessage: vi.fn((handler: QueueHandler | null) => {
                    observed.queueHandler = handler ?? undefined;
                }),
                size: vi.fn(() => queuedMessages),
            },
            addSessionFoundCallback: vi.fn(),
            removeSessionFoundCallback: vi.fn(),
            onAbort: vi.fn(),
            onSessionFound: vi.fn(),
            onThinkingChange: vi.fn(),
            consumeOneTimeFlags: vi.fn(),
            claudeEnvVars: undefined,
            claudeArgs: undefined,
            mcpServers: {},
            allowedTools: [],
            hookSettingsPath: '/tmp/hook-settings.json',
            sandboxConfig,
        };
        return { session, observed, queue: (n: number) => { queuedMessages = n; } };
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mockCreateSessionScanner.mockResolvedValue({
            onNewSession: vi.fn(),
            cleanup: vi.fn(async () => {}),
        });
    });

    it('ends the session with the reason, once, when the sandbox cannot be enforced', async () => {
        const { SandboxUnavailableError } = await import('@/sandbox/session');
        const error = new SandboxUnavailableError('socat not installed', 'claude-local');
        mockClaudeLocal.mockRejectedValue(error);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { session } = createSandboxedSession();

        await expect(claudeLocalLauncher(session as any)).resolves.toEqual({ type: 'exit', code: 1 });

        // No retry loop: the launch is attempted once and never falls back.
        expect(mockClaudeLocal).toHaveBeenCalledTimes(1);
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: error.message });
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('socat not installed'));
        consoleError.mockRestore();
    });

    it('publishes what is enforced to the session metadata once the sandbox runs', async () => {
        const enforced = {
            enforced: true, platform: 'linux', networkMode: 'allowed',
            denyRead: [], allowWrite: [], unixSocketsBlocked: true,
        };
        mockClaudeLocal.mockImplementation(async (opts: { onSandboxEnforced: (e: unknown) => void }) => {
            opts.onSandboxEnforced(enforced);
        });
        const { session } = createSandboxedSession();

        await claudeLocalLauncher(session as any);

        const update = session.client.updateMetadata.mock.calls[0][0] as (m: object) => { sandbox: unknown };
        expect(update({ path: '/tmp/project' }).sandbox).toMatchObject({
            ...enforced,
            enabled: true,
            sessionIsolation: 'workspace',
            workspaceRoot: '/tmp/project',
        });
    });

    it('refuses remote mode: an app message does not stop the sandboxed Claude and is reported', async () => {
        const localRun = createDeferred<void>();
        let signal: AbortSignal | undefined;
        mockClaudeLocal.mockImplementation(async (opts: { abort: AbortSignal }) => {
            signal = opts.abort;
            await localRun.promise;
        });
        const { session, observed, queue } = createSandboxedSession();

        const launcher = claudeLocalLauncher(session as any);
        await vi.waitFor(() => expect(observed.queueHandler).toBeDefined());

        queue(1);
        observed.queueHandler!('from app', { permissionMode: 'default' });

        expect(signal?.aborted).toBe(false);
        expect(session.queue.reset).toHaveBeenCalled();
        expect(session.client.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Claude remote mode cannot be sandboxed yet'),
        });

        localRun.resolve();
        // Normal exit, not a switch to remote.
        await expect(launcher).resolves.toEqual({ type: 'exit', code: 0 });
    });

    it('refuses the switch and abort RPCs instead of leaving local mode', async () => {
        const localRun = createDeferred<void>();
        let signal: AbortSignal | undefined;
        mockClaudeLocal.mockImplementation(async (opts: { abort: AbortSignal }) => {
            signal = opts.abort;
            await localRun.promise;
        });
        const { session, observed } = createSandboxedSession();

        const launcher = claudeLocalLauncher(session as any);
        await vi.waitFor(() => expect(observed.handlers.switch).toBeDefined());

        await expect(observed.handlers.switch()).rejects.toThrow('Claude remote mode cannot be sandboxed yet');
        await expect(observed.handlers.abort()).rejects.toThrow('Claude remote mode cannot be sandboxed yet');
        expect(signal?.aborted).toBe(false);

        localRun.resolve();
        await expect(launcher).resolves.toEqual({ type: 'exit', code: 0 });
    });

    it('drops messages that were queued before local mode started instead of switching', async () => {
        mockClaudeLocal.mockResolvedValue(undefined);
        const { session, queue } = createSandboxedSession();
        queue(2);

        await expect(claudeLocalLauncher(session as any)).resolves.toEqual({ type: 'exit', code: 0 });
        expect(session.queue.reset).toHaveBeenCalled();
        expect(mockClaudeLocal).toHaveBeenCalledTimes(1);
    });
});
