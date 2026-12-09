import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '@/persistence';
import { EventEmitter } from 'node:events';
import {
    detectWorkspaceRootSuggestions,
    handleSandboxCommand,
    handleSandboxDisable,
    handleSandboxExec,
    handleSandboxStatus,
    parseExecArgs,
    piModelFromCommand,
    parseSelftestArgs,
    wantsHappySessionTicket,
} from './sandbox';

const { mockPrompt, mockReadSettings, mockUpdateSettings, mockStartSessionSandbox, mockSpawn, mockEnsureDaemon, mockIssueTicket } = vi.hoisted(() => ({
    mockEnsureDaemon: vi.fn(),
    mockIssueTicket: vi.fn(),
    mockPrompt: vi.fn(),
    mockReadSettings: vi.fn(),
    mockUpdateSettings: vi.fn(),
    mockStartSessionSandbox: vi.fn(),
    mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', async () => {
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    return { ...actual, spawn: mockSpawn };
});

vi.mock('@/sandbox/session', async () => {
    const actual = await vi.importActual<typeof import('@/sandbox/session')>('@/sandbox/session');
    return { ...actual, startSessionSandbox: mockStartSessionSandbox };
});

vi.mock('@/daemon/ensureDaemonRunning', () => ({ ensureDaemonRunning: mockEnsureDaemon }));
vi.mock('@/daemon/controlClient', () => ({ issueTerminalSessionTicket: mockIssueTicket }));
vi.mock('@/configuration', async () => {
    const actual = await vi.importActual<typeof import('@/configuration')>('@/configuration');
    return { ...actual, configuration: Object.assign(Object.create(actual.configuration), { serverUrl: 'http://srv.test', happyHomeDir: '/home/u/.happy' }) };
});

vi.mock('inquirer', () => ({
    default: {
        prompt: mockPrompt,
    },
}));

vi.mock('@/persistence', async () => {
    const actual = await vi.importActual<typeof import('@/persistence')>('@/persistence');
    return {
        ...actual,
        readSettings: mockReadSettings,
        updateSettings: mockUpdateSettings,
    };
});

describe('handleSandboxCommand', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('routes configure subcommand', async () => {
        mockPrompt
            .mockResolvedValueOnce({
                scopeMode: 'workspace',
                workspaceRoot: '~/Developer',
                networkMode: 'allowed',
                allowLocalBinding: true,
                allowEnv: [],
            })
            .mockResolvedValueOnce({ confirmSave: false });

        await handleSandboxCommand(['configure']);

        expect(mockPrompt).toHaveBeenCalled();
    });

    it('routes status subcommand', async () => {
        mockReadSettings.mockResolvedValue({ sandboxConfig: undefined });
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        await handleSandboxCommand(['status']);

        expect(mockReadSettings).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith('Sandbox is not configured. Run `happy sandbox configure`.');
    });

    it('routes disable subcommand', async () => {
        mockUpdateSettings.mockImplementation(async (updater: (value: any) => any) => {
            return updater({
                sandboxConfig: {
                    enabled: true,
                    workspaceRoot: '~/projects',
                    sessionIsolation: 'workspace',
                    customWritePaths: [],
                    denyReadPaths: ['~/.ssh'],
                    extraWritePaths: ['/tmp'],
                    denyWritePaths: ['.env'],
                    networkMode: 'allowed',
                    allowedDomains: [],
                    deniedDomains: [],
                    allowLocalBinding: true,
                    allowEnv: [],
                },
            });
        });

        await handleSandboxCommand(['disable']);

        expect(mockUpdateSettings).toHaveBeenCalledTimes(1);
    });
});

describe('handleSandboxStatus', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('prints not configured when sandbox is missing', async () => {
        mockReadSettings.mockResolvedValue({ sandboxConfig: undefined });
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        await handleSandboxStatus();

        expect(logSpy).toHaveBeenCalledWith('Sandbox is not configured. Run `happy sandbox configure`.');
    });

    it('prints formatted sandbox configuration when present', async () => {
        const config: SandboxConfig = {
            enabled: true,
            workspaceRoot: '~/projects',
            sessionIsolation: 'workspace',
            customWritePaths: [],
            denyReadPaths: ['~/.ssh'],
            extraWritePaths: ['/tmp'],
            denyWritePaths: ['.env'],
            networkMode: 'allowed',
            allowedDomains: [],
            deniedDomains: [],
            allowLocalBinding: true,
            allowEnv: [],
        };

        mockReadSettings.mockResolvedValue({ sandboxConfig: config });
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        await handleSandboxStatus();

        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Sandbox status'));
        expect(logSpy).toHaveBeenCalledWith('Enabled: yes');
        expect(logSpy).toHaveBeenCalledWith('Scope: workspace');
        expect(logSpy).toHaveBeenCalledWith('Network mode: allowed');
    });

    describe('secret env file', () => {
        let dir: string;
        const statusOutput = async (secretEnvFile: string): Promise<string> => {
            mockReadSettings.mockResolvedValue({ sandboxConfig: { enabled: true, sessionIsolation: 'strict', networkMode: 'allowed', allowLocalBinding: true, secretEnvFile } });
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
            await handleSandboxStatus();
            return logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
        };
        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), 'happy-status-'));
        });
        afterEach(() => {
            rmSync(dir, { recursive: true, force: true });
        });

        it('shows the file path and the variable names, never the values', async () => {
            const path = join(dir, 'env');
            writeFileSync(path, 'NPM_TOKEN=npm_dummy_value\nGH_TOKEN=github_pat_dummy_value\n', { mode: 0o600 });
            const output = await statusOutput(path);
            expect(output).toContain(path);
            expect(output).toContain('GH_TOKEN, NPM_TOKEN');
            expect(output).not.toContain('dummy_value');
        });

        it('shows the error instead of the names when the file is bad, without echoing line content', async () => {
            const path = join(dir, 'env');
            writeFileSync(path, 'GH_TOKEN=a\nghp_pastedsecret\n', { mode: 0o600 });
            const output = await statusOutput(path);
            expect(output).toContain('line 2');
            expect(output).not.toContain('pastedsecret');
            expect(await statusOutput(join(dir, 'missing'))).toContain('does not exist');
        });
    });
});

describe('handleSandboxDisable', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('sets sandboxConfig.enabled to false', async () => {
        const current = {
            sandboxConfig: {
                enabled: true,
                workspaceRoot: '~/projects',
                sessionIsolation: 'workspace',
                customWritePaths: [],
                denyReadPaths: ['~/.ssh'],
                extraWritePaths: ['/tmp'],
                denyWritePaths: ['.env'],
                networkMode: 'allowed',
                allowedDomains: [],
                deniedDomains: [],
                allowLocalBinding: true,
                allowEnv: [],
            },
        };

        let updated: any;
        mockUpdateSettings.mockImplementation(async (updater: (value: any) => any) => {
            updated = updater(current);
            return updated;
        });

        await handleSandboxDisable();

        expect(updated.sandboxConfig.enabled).toBe(false);
    });
});

describe('detectWorkspaceRootSuggestions', () => {
    it('returns existing roots in platform order', () => {
        const suggestions = detectWorkspaceRootSuggestions({
            platform: 'darwin',
            home: '/Users/test',
            pathExists: (path) => path === '/Users/test/Develop' || path === '/Users/test/Workspace',
        });

        expect(suggestions).toEqual(['~/Develop', '~/Workspace']);
    });

    it('returns first platform default when none exist', () => {
        const suggestions = detectWorkspaceRootSuggestions({
            platform: 'linux',
            home: '/home/test',
            pathExists: () => false,
        });

        expect(suggestions).toEqual(['~/Workspace']);
    });
});

describe('piModelFromCommand', () => {
    it('reads --model in both spellings, the last one wins', () => {
        expect(piModelFromCommand(['pi', '--happy'])).toBeUndefined();
        expect(piModelFromCommand(['pi', '--model', 'a/b', '--thinking', 'low'])).toBe('a/b');
        expect(piModelFromCommand(['pi', '--model=a/b'])).toBe('a/b');
        expect(piModelFromCommand(['pi', '--model', 'x', '--model=y'])).toBe('y');
        expect(piModelFromCommand(['pi', '--model'])).toBeUndefined();
    });
});

describe('parseExecArgs', () => {
    it('parses agent, cwd and the command after --', () => {
        expect(parseExecArgs(['--agent', 'pi', '--cwd', 'proj', '--', 'pi', '--happy', 'x y'], '/base')).toEqual({
            agent: 'pi',
            cwd: '/base/proj',
            command: ['pi', '--happy', 'x y'],
        });
    });

    it('defaults to agent exec and the current directory', () => {
        expect(parseExecArgs(['--', 'ls'], '/base')).toEqual({ agent: 'exec', cwd: '/base', command: ['ls'] });
    });

    it('keeps option-looking words after -- as command arguments', () => {
        expect(parseExecArgs(['--', 'git', '--cwd', 'x'], '/b').command).toEqual(['git', '--cwd', 'x']);
    });

    it.each([
        [['ls']],
        [['--']],
        [['--agent', 'nope', '--', 'ls']],
        [['--cwd']],
        [['--bogus', '--', 'ls']],
    ])('rejects %j', (args) => {
        expect(() => parseExecArgs(args as string[])).toThrow();
    });
});

describe('parseSelftestArgs', () => {
    it('parses --json and --config', () => {
        expect(parseSelftestArgs(['--json', '--config', '{"networkMode":"blocked"}'])).toEqual({
            json: true,
            useSettings: false,
            config: { networkMode: 'blocked' },
        });
    });

    it.each([[['--config']], [['--config', 'nope']], [['--config', '[]']], [['--config', '{"networkMode":"x"}']], [['--wat']]])('rejects %j', (args) => {
        expect(() => parseSelftestArgs(args as string[])).toThrow();
    });
});

describe('handleSandboxExec', () => {
    class ExitSignal extends Error {
        constructor(readonly code: number | undefined) {
            super(`exit ${code}`);
        }
    }

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new ExitSignal(code);
        }) as never);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process, 'chdir').mockImplementation(() => {});
    });

    it('exits 2 with "sandbox not enabled" when the sandbox is off', async () => {
        mockReadSettings.mockResolvedValue({ sandboxConfig: undefined });

        await expect(handleSandboxExec(['--', 'ls'])).rejects.toMatchObject({ code: 2 });
        expect(console.error).toHaveBeenCalledWith('sandbox not enabled');
        expect(mockStartSessionSandbox).not.toHaveBeenCalled();
    });

    it('exits 3 and prints the reason when the sandbox cannot be enforced', async () => {
        const { SandboxUnavailableError } = await import('@/sandbox/session');
        mockReadSettings.mockResolvedValue({ sandboxConfig: { enabled: true } });
        mockStartSessionSandbox.mockRejectedValue(new SandboxUnavailableError('socat not installed: sudo apt install socat', 'pi'));

        await expect(handleSandboxExec(['--agent', 'pi', '--', 'pi'])).rejects.toMatchObject({ code: 3 });
        expect(console.error).toHaveBeenCalledWith('socat not installed: sudo apt install socat');
        expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('runs the quoted wrapped command with the sanitized env and exits with the child code', async () => {
        const config = { enabled: true };
        mockReadSettings.mockResolvedValue({ sandboxConfig: config });
        const cleanup = vi.fn(async () => {});
        const wrap = vi.fn(async (command: string) => `WRAPPED ${command}`);
        mockStartSessionSandbox.mockResolvedValue({ wrap, cleanup, env: () => ({ CLEAN: '1' }), enforced: {} });
        const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
        child.kill = vi.fn();
        mockSpawn.mockImplementation(() => {
            queueMicrotask(() => child.emit('close', 7, null));
            return child;
        });

        await expect(handleSandboxExec(['--cwd', '/work', '--', 'echo', "it's"])).rejects.toMatchObject({ code: 7 });

        // the runtime derives its mandatory write-denies from process.cwd(): it must be the session directory
        expect(process.chdir).toHaveBeenCalledWith('/work');
        expect(mockStartSessionSandbox).toHaveBeenCalledWith(config, '/work', 'exec', {});
        expect(wrap).toHaveBeenCalledWith(`'echo' 'it'\\''s'`);
        expect(mockSpawn).toHaveBeenCalledWith('sh', ['-c', `WRAPPED 'echo' 'it'\\''s'`], expect.objectContaining({
            cwd: '/work',
            env: { CLEAN: '1' },
            stdio: 'inherit',
        }));
        expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('hands the pi model of the command line to the sandbox start', async () => {
        const config = { enabled: true };
        mockReadSettings.mockResolvedValue({ sandboxConfig: config });
        mockStartSessionSandbox.mockResolvedValue({ wrap: async (c: string) => c, cleanup: async () => {}, env: () => ({}), enforced: {} });
        const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
        child.kill = vi.fn();
        mockSpawn.mockImplementation(() => {
            queueMicrotask(() => child.emit('close', 0, null));
            return child;
        });

        await expect(handleSandboxExec(['--agent', 'pi', '--cwd', '/work', '--', 'pi', '--happy', '--model', 'pool/m1'])).rejects.toMatchObject({ code: 0 });

        expect(mockStartSessionSandbox).toHaveBeenCalledWith(config, '/work', 'pi', { piModel: 'pool/m1' });
    });

    it('forwards termination signals to the child', async () => {
        mockReadSettings.mockResolvedValue({ sandboxConfig: { enabled: true } });
        mockStartSessionSandbox.mockResolvedValue({ wrap: async (c: string) => c, cleanup: async () => {}, env: () => ({}), enforced: {} });
        const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
        child.kill = vi.fn();
        mockSpawn.mockImplementation(() => {
            queueMicrotask(() => {
                process.emit('SIGTERM');
                child.emit('close', null, 'SIGTERM');
            });
            return child;
        });

        await expect(handleSandboxExec(['--', 'sleep', '5'])).rejects.toMatchObject({ code: 143 });
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    });
});

describe('wantsHappySessionTicket', () => {
    it('is true only for pi with --happy (or PI_HAPPY=1) and without --no-happy', () => {
        expect(wantsHappySessionTicket(['pi', '--happy'], {})).toBe(true);
        expect(wantsHappySessionTicket(['/usr/bin/pi', '-e', 'x', '--happy'], {})).toBe(true);
        expect(wantsHappySessionTicket(['pi'], { PI_HAPPY: '1' })).toBe(true);
        expect(wantsHappySessionTicket(['pi'], {})).toBe(false);
        expect(wantsHappySessionTicket(['pi', '--happy', '--no-happy'], {})).toBe(false);
        expect(wantsHappySessionTicket(['bash', '--happy'], { PI_HAPPY: '1' })).toBe(false);
        expect(wantsHappySessionTicket(['echo', 'pi', '--happy'], {})).toBe(false);
    });
});

describe('handleSandboxExec with a terminal pi --happy', () => {
    class ExitSignal extends Error {
        constructor(readonly code: number | undefined) {
            super(`exit ${code}`);
        }
    }
    const TICKET = 'a'.repeat(64);
    const cleanup = vi.fn(async () => {});
    const env = vi.fn((_base?: unknown, explicit?: Record<string, string>) => ({ CLEAN: '1', ...(explicit ?? {}) }));

    beforeEach(() => {
        vi.clearAllMocks();
        delete process.env.HAPPY_SESSION_TICKET;
        vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new ExitSignal(code);
        }) as never);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(process, 'chdir').mockImplementation(() => {});
        mockReadSettings.mockResolvedValue({ sandboxConfig: { enabled: true } });
        mockStartSessionSandbox.mockResolvedValue({ wrap: async (c: string) => c, cleanup, env, enforced: {} });
        mockEnsureDaemon.mockResolvedValue(undefined);
        mockIssueTicket.mockResolvedValue({ ticket: TICKET, daemonPort: 4321 });
        const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
        child.kill = vi.fn();
        mockSpawn.mockImplementation(() => {
            queueMicrotask(() => child.emit('close', 0, null));
            return child;
        });
    });

    const logged = () => JSON.stringify([
        (console.error as unknown as { mock: { calls: unknown[] } }).mock.calls,
        (console.log as unknown as { mock: { calls: unknown[] } }).mock.calls,
    ]);

    it('ensures the daemon, asks for a ticket for this process, and passes it to the child env only', async () => {
        await expect(handleSandboxExec(['--agent', 'pi', '--cwd', '/work', '--', 'pi', '--happy'])).rejects.toMatchObject({ code: 0 });

        expect(mockEnsureDaemon).toHaveBeenCalledTimes(1);
        expect(mockIssueTicket).toHaveBeenCalledWith('/work', process.pid);
        const passed = {
            HAPPY_SESSION_TICKET: TICKET,
            HAPPY_DAEMON_PORT: '4321',
            HAPPY_SERVER_URL: 'http://srv.test',
            HAPPY_HOME_DIR: '/home/u/.happy',
            HAPPY_STARTED_BY: 'terminal',
        };
        expect(env).toHaveBeenCalledWith(process.env, passed);
        expect(mockSpawn).toHaveBeenCalledWith('sh', ['-c', `'pi' '--happy'`], expect.objectContaining({ env: { CLEAN: '1', ...passed } }));
        // Not on the command line, not in output.
        expect(JSON.stringify(mockSpawn.mock.calls[0].slice(0, 2))).not.toContain(TICKET);
        expect(logged()).not.toContain(TICKET);
    });

    it.each([
        ['a command that is not pi', ['echo', '--happy']],
        ['pi without --happy', ['pi', '-p', 'hi']],
        ['pi with --no-happy', ['pi', '--happy', '--no-happy']],
    ])('asks for no ticket for %s', async (_name, command) => {
        await expect(handleSandboxExec(['--agent', 'pi', '--', ...command])).rejects.toMatchObject({ code: 0 });
        expect(mockEnsureDaemon).not.toHaveBeenCalled();
        expect(mockIssueTicket).not.toHaveBeenCalled();
        expect(env).toHaveBeenCalledWith(process.env);
    });

    it('asks for no ticket when a daemon spawn already put one in the environment', async () => {
        process.env.HAPPY_SESSION_TICKET = 'from-daemon';
        try {
            await expect(handleSandboxExec(['--agent', 'pi', '--', 'pi', '--happy'])).rejects.toMatchObject({ code: 0 });
        } finally {
            delete process.env.HAPPY_SESSION_TICKET;
        }
        expect(mockIssueTicket).not.toHaveBeenCalled();
        expect(env).toHaveBeenCalledWith(process.env);
    });

    it('exits 3 with a clear message and starts nothing when the daemon cannot give a ticket', async () => {
        mockIssueTicket.mockResolvedValue({ error: 'No daemon running, no state file found' });

        await expect(handleSandboxExec(['--agent', 'pi', '--', 'pi', '--happy'])).rejects.toMatchObject({ code: 3 });

        expect(mockSpawn).not.toHaveBeenCalled();
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('cannot get a Happy session ticket'));
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No daemon running'));
    });

    it('exits 3 when ensuring the daemon throws', async () => {
        mockEnsureDaemon.mockRejectedValue(new Error('Cannot verify daemon lock'));
        await expect(handleSandboxExec(['--agent', 'pi', '--', 'pi', '--happy'])).rejects.toMatchObject({ code: 3 });
        expect(mockSpawn).not.toHaveBeenCalled();
    });
});
