import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SandboxConfig } from '@/persistence';

const {
    mockInitializeWithConfig,
    mockIsInitialized,
    mockGlobWarnings,
    mockCleanup,
    mockWrapCommand,
    mockLitter,
} = vi.hoisted(() => ({
    mockLitter: {
        noteBridge: vi.fn(),
        noteWrapped: vi.fn(),
        withGitEnv: vi.fn((env: Record<string, string>) => ({ ...env, GIT_CONFIG_COUNT: '1' })),
        finish: vi.fn(),
    },
    mockInitializeWithConfig: vi.fn(),
    mockIsInitialized: vi.fn(),
    mockGlobWarnings: vi.fn(),
    mockCleanup: vi.fn(),
    mockWrapCommand: vi.fn(),
}));

vi.mock('@anthropic-ai/sandbox-runtime', () => ({
    SandboxManager: { checkDependencies: vi.fn(() => ({ errors: [], warnings: [] })) },
    getWslVersion: vi.fn(() => undefined),
}));

// The tracker touches the Happy home and /tmp; it has its own tests (mountLitter.test.ts).
vi.mock('./mountLitter', () => ({
    MOUNT_POINT_STATE_DIR_NAME: 'sandbox-mount-points',
    startMountLitterTracker: vi.fn(() => mockLitter),
}));

vi.mock('./manager', () => ({
    initializeSandboxWithConfig: mockInitializeWithConfig,
    isSandboxInitialized: mockIsInitialized,
    getLinuxBridgeSockets: () => ['/tmp/bridge.sock'],
    getLinuxGlobPatternWarnings: mockGlobWarnings,
    wrapCommand: mockWrapCommand,
}));

import {
    SandboxUnavailableError,
    checkSessionSandbox,
    resetSessionSandboxStateForTests,
    startSessionSandbox,
    type SandboxCheckDeps,
} from './session';

// startSessionSandbox checks with the real host deps: keep the host's own ~/.pi out of these tests.
const realPiAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
    process.env.PI_CODING_AGENT_DIR = '/nonexistent/happy-test-pi-agent';
});
afterEach(() => {
    if (realPiAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
    } else {
        process.env.PI_CODING_AGENT_DIR = realPiAgentDir;
    }
});

function config(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return {
        enabled: true,
        sessionIsolation: 'strict',
        customWritePaths: [],
        denyReadPaths: [],
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
        allowEnv: [],
        ...overrides,
    };
}

function deps(overrides: Partial<SandboxCheckDeps> = {}): SandboxCheckDeps {
    return {
        platform: 'linux',
        wslVersion: () => undefined,
        checkDependencies: () => ({ errors: [], warnings: [] }),
        readFile: (path) => (path === '/proc/sys/kernel/yama/ptrace_scope' ? '1\n' : undefined),
        ...overrides,
    };
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(SandboxUnavailableError);
        return (error as SandboxUnavailableError).reason;
    }
    throw new Error('expected SandboxUnavailableError');
}

describe('checkSessionSandbox', () => {
    it('is a no-op when disabled or unconfigured, even if the host is broken', async () => {
        const broken = deps({ platform: 'win32' });
        await expect(checkSessionSandbox(undefined, 'pi', broken)).resolves.toBeUndefined();
        await expect(checkSessionSandbox(config({ enabled: false }), 'gemini', broken)).resolves.toBeUndefined();
    });

    it('refuses an invalid config (fail closed) with its reason', async () => {
        const reason = await reasonOf(checkSessionSandbox(config({ invalidReason: 'sandboxConfig in settings.json is invalid: bad' }), 'pi', deps()));
        expect(reason).toContain('settings.json is invalid');
        expect(reason).toContain('happy sandbox disable');
    });

    it('passes on a healthy linux host', async () => {
        await expect(checkSessionSandbox(config(), 'pi', deps())).resolves.toBeUndefined();
    });

    describe('pi model credentials', () => {
        const AGENT_DIR = '/home/u/.pi/agent';
        const files = (map: Record<string, string>) => (path: string): string | undefined =>
            path === '/proc/sys/kernel/yama/ptrace_scope' ? '1\n' : map[path];
        const piDeps = (map: Record<string, string>, env: Record<string, string | undefined> = {}) =>
            deps({ readFile: files(map), env: { PI_CODING_AGENT_DIR: AGENT_DIR, ...env } });
        const piFiles = {
            [`${AGENT_DIR}/models.json`]: JSON.stringify({
                providers: {
                    pool: { apiKey: '$POOL_API_KEY', models: [{ id: 'm1' }] },
                    other: { apiKey: '${OTHER_KEY}', models: [{ id: 'm2' }] },
                    local: { apiKey: 'ollama', models: [{ id: 'm3' }] },
                },
            }),
            [`${AGENT_DIR}/settings.json`]: JSON.stringify({ defaultProvider: 'pool' }),
        };

        it('refuses pi when the default provider needs a variable that does not reach the sandbox', async () => {
            const reason = await reasonOf(checkSessionSandbox(config(), 'pi', piDeps(piFiles, { POOL_API_KEY: 'v' })));
            expect(reason).toContain("pi's provider 'pool' needs POOL_API_KEY");
            expect(reason).toContain('secretEnvFile');
            expect(reason).toContain('allowEnv');
            expect(reason).not.toContain('OTHER_KEY');
        });

        it('passes with allowEnv plus the variable present, or with the variable in secretEnvFile', async () => {
            await expect(
                checkSessionSandbox(config({ allowEnv: ['POOL_API_KEY'] }), 'pi', piDeps(piFiles, { POOL_API_KEY: 'v' })),
            ).resolves.toBeUndefined();

            const secretDir = mkdtempSync(join(tmpdir(), 'happy-pi-secret-'));
            try {
                const secretFile = join(secretDir, 'secrets');
                writeFileSync(secretFile, 'POOL_API_KEY=dummy-value\n');
                chmodSync(secretFile, 0o600);
                await expect(
                    checkSessionSandbox(config({ secretEnvFile: secretFile }), 'pi', piDeps(piFiles)),
                ).resolves.toBeUndefined();
            } finally {
                rmSync(secretDir, { recursive: true, force: true });
            }
        });

        it('refuses allowEnv without the variable in the launching environment, and says so', async () => {
            const reason = await reasonOf(checkSessionSandbox(config({ allowEnv: ['POOL_API_KEY'] }), 'pi', piDeps(piFiles)));
            expect(reason).toContain('allowed but not set');
        });

        it('lets stored auth.json cover the provider', async () => {
            const withAuth = { ...piFiles, [`${AGENT_DIR}/auth.json`]: JSON.stringify({ pool: { type: 'api_key', key: 'x' } }) };
            await expect(checkSessionSandbox(config(), 'pi', piDeps(withAuth))).resolves.toBeUndefined();
        });

        it('checks the provider of the model chosen at spawn, not the default', async () => {
            const ok = { allowEnv: ['POOL_API_KEY'] };
            const env = { POOL_API_KEY: 'v' };
            const reason = await reasonOf(checkSessionSandbox(config(ok), 'pi', piDeps(piFiles, env), { piModel: 'other/m2' }));
            expect(reason).toContain("provider 'other' needs OTHER_KEY");
            await expect(checkSessionSandbox(config(), 'pi', piDeps(piFiles), { piModel: 'local/m3' })).resolves.toBeUndefined();
            await expect(checkSessionSandbox(config(), 'pi', piDeps(piFiles), { piModel: 'm3' })).resolves.toBeUndefined();
        });

        it('does not refuse when the provider cannot be determined, files are missing or malformed', async () => {
            const noDefault = { [`${AGENT_DIR}/models.json`]: piFiles[`${AGENT_DIR}/models.json`]! };
            await expect(checkSessionSandbox(config(), 'pi', piDeps(noDefault))).resolves.toBeUndefined();
            await expect(checkSessionSandbox(config(), 'pi', piDeps({}))).resolves.toBeUndefined();
            await expect(
                checkSessionSandbox(config(), 'pi', piDeps({ [`${AGENT_DIR}/models.json`]: '{ broken', [`${AGENT_DIR}/settings.json`]: '{"defaultProvider":"pool"}' })),
            ).resolves.toBeUndefined();
        });

        it('only applies to pi', async () => {
            await expect(checkSessionSandbox(config(), 'codex', piDeps(piFiles))).resolves.toBeUndefined();
            await expect(checkSessionSandbox(config(), 'exec', piDeps(piFiles))).resolves.toBeUndefined();
        });

        it('does not turn a command-based apiKey into a refusal', async () => {
            const cmd = {
                [`${AGENT_DIR}/models.json`]: JSON.stringify({ providers: { pool: { apiKey: '!pass show pool' } } }),
                [`${AGENT_DIR}/settings.json`]: JSON.stringify({ defaultProvider: 'pool' }),
            };
            await expect(checkSessionSandbox(config(), 'pi', piDeps(cmd))).resolves.toBeUndefined();
        });
    });

    it('refuses agents that cannot be wrapped', async () => {
        expect(await reasonOf(checkSessionSandbox(config(), 'gemini', deps()))).toContain('gemini');
    });

    it.each([['blocked'], ['custom']] as const)("refuses pi when networkMode is '%s' (no route to the daemon loopback or the model provider)", async (networkMode) => {
        const reason = await reasonOf(checkSessionSandbox(config({ networkMode }), 'pi', deps()));
        expect(reason).toBe(`pi needs networkMode 'allowed' (it reaches the Happy daemon on 127.0.0.1 and its model provider); networkMode is '${networkMode}'`);
    });

    it("accepts pi with networkMode 'allowed' and other agents with any networkMode", async () => {
        await expect(checkSessionSandbox(config({ networkMode: 'allowed' }), 'pi', deps())).resolves.toBeUndefined();
        for (const networkMode of ['blocked', 'custom'] as const) {
            await expect(checkSessionSandbox(config({ networkMode }), 'exec', deps())).resolves.toBeUndefined();
            await expect(checkSessionSandbox(config({ networkMode }), 'codex', deps())).resolves.toBeUndefined();
        }
    });

    it('refuses to start a pi sandbox with networkMode blocked, before initializing the runtime', async () => {
        expect(await reasonOf(startSessionSandbox(config({ networkMode: 'blocked' }), '/work', 'pi'))).toContain("networkMode 'allowed'");
        expect(mockInitializeWithConfig).not.toHaveBeenCalled();
    });

    it('refuses unsupported platforms', async () => {
        expect(await reasonOf(checkSessionSandbox(config(), 'pi', deps({ platform: 'win32' })))).toContain('win32');
    });

    it('refuses WSL1', async () => {
        expect(await reasonOf(checkSessionSandbox(config(), 'pi', deps({ wslVersion: () => '1' })))).toContain('WSL1');
    });

    it('turns missing dependencies into actionable reasons', async () => {
        const reason = await reasonOf(checkSessionSandbox(config(), 'pi', deps({
            checkDependencies: () => ({ errors: ['socat not installed', 'ripgrep (rg) not found'], warnings: [] }),
        })));
        expect(reason).toContain('socat not installed: sudo apt install socat');
        expect(reason).toContain('sudo apt install ripgrep');
    });

    it('refuses when seccomp is unavailable (unix sockets would not be blocked)', async () => {
        const reason = await reasonOf(checkSessionSandbox(config(), 'pi', deps({
            checkDependencies: () => ({ errors: [], warnings: ['seccomp not available - unix socket access not restricted'] }),
        })));
        expect(reason).toContain('seccomp');
        expect(reason).toContain('AF_UNIX');
    });

    it('refuses bubblewrap older than 0.5', async () => {
        const reason = await reasonOf(checkSessionSandbox(config(), 'pi', deps({
            checkDependencies: () => ({ errors: [], warnings: ['bubblewrap 0.4.1 at /usr/bin/bwrap is older than 0.5.0: ...'] }),
        })));
        expect(reason).toContain('bubblewrap is too old');
    });

    it('ignores unrelated dependency warnings', async () => {
        await expect(checkSessionSandbox(config(), 'pi', deps({
            checkDependencies: () => ({ errors: [], warnings: ['something harmless'] }),
        }))).resolves.toBeUndefined();
    });

    it.each([['0'], [undefined]])('refuses when ptrace_scope is %s', async (value) => {
        const reason = await reasonOf(checkSessionSandbox(config(), 'pi', deps({
            readFile: () => value,
        })));
        expect(reason).toContain('ptrace_scope');
        expect(reason).toContain('sysctl');
    });

    it.each([['1'], ['2'], ['3']])('accepts ptrace_scope %s', async (value) => {
        await expect(checkSessionSandbox(config(), 'pi', deps({ readFile: () => value }))).resolves.toBeUndefined();
    });

    it('does not require ptrace_scope on macOS', async () => {
        await expect(checkSessionSandbox(config(), 'pi', deps({ platform: 'darwin', readFile: () => undefined }))).resolves.toBeUndefined();
    });

    it('refuses glob characters in write paths on linux', async () => {
        const reason = await reasonOf(checkSessionSandbox(config({ extraWritePaths: ['/tmp', '/data/*/out'] }), 'pi', deps()));
        expect(reason).toContain('/data/*/out');
    });

    it('allows a trailing /** write entry', async () => {
        await expect(checkSessionSandbox(config({ extraWritePaths: ['/data/**'] }), 'pi', deps())).resolves.toBeUndefined();
    });
});

describe('startSessionSandbox', () => {
    const runtimeConfig = {
        filesystem: {
            denyRead: [{ path: '/home/u/.ssh', literal: true }, '/x/*.pem'],
            allowWrite: ['/work', '/tmp'],
            denyWrite: [],
        },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        resetSessionSandboxStateForTests();
        mockIsInitialized.mockReturnValue(false);
        mockGlobWarnings.mockReturnValue([]);
        mockCleanup.mockResolvedValue(undefined);
        mockInitializeWithConfig.mockResolvedValue({ runtimeConfig, cleanup: mockCleanup });
    });

    afterEach(() => {
        resetSessionSandboxStateForTests();
    });

    // Real host checks run here (SandboxManager is mocked, so dependencies pass); skip hosts where the preflight itself refuses.
    const hostOk = process.platform === 'darwin' || (process.platform === 'linux' && (() => {
        try {
            return !['0', ''].includes(readFileSync('/proc/sys/kernel/yama/ptrace_scope', 'utf8').trim());
        } catch {
            return false;
        }
    })());

    it('returns null when disabled', async () => {
        expect(await startSessionSandbox(config({ enabled: false }), '/work', 'pi')).toBeNull();
        expect(mockInitializeWithConfig).not.toHaveBeenCalled();
    });

    it.skipIf(!hostOk)('reports the effective deny/allow lists and builds the env from the allowlist', async () => {
        const sandbox = await startSessionSandbox(config({ denyEnv: ['MY_SECRET'], allowEnv: ['MY_TOOL_*', 'MY_SECRET'] }), '/work', 'pi');

        const awareness = { HAPPY_SANDBOX: '1', HAPPY_SANDBOX_INFO: expect.any(String) };
        expect(sandbox?.enforced.denyRead).toEqual(['/home/u/.ssh', '/x/*.pem']);
        expect(sandbox?.enforced.allowWrite).toEqual(['/work', '/tmp']);
        expect(sandbox?.enforced.allowEnv).toEqual(expect.arrayContaining(['PATH', 'COPILOT_TOKEN', 'HAPPY_SESSION_TICKET', 'LC_*', 'MY_TOOL_*']));
        expect(sandbox?.enforced.allowEnv).not.toContain('GITHUB_TOKEN');
        expect(sandbox?.env({
            PATH: '/bin', COPILOT_TOKEN: 'c', HAPPY_SESSION_TICKET: 't', LC_ALL: 'C', MY_TOOL_X: '1',
            GITHUB_TOKEN: 'x', DATABRICKS_TOKEN: 'd', PI_VOICE_TOKEN: 'v', MY_SECRET: 'y',
        })).toEqual({ PATH: '/bin', COPILOT_TOKEN: 'c', HAPPY_SESSION_TICKET: 't', LC_ALL: 'C', MY_TOOL_X: '1', GIT_CONFIG_COUNT: '1', ...awareness });
        // explicit variables bypass the allowlist but not denyEnv
        expect(sandbox?.env({ PATH: '/bin' }, { CHOSEN: '1', MY_SECRET: 'z' })).toEqual({ PATH: '/bin', CHOSEN: '1', GIT_CONFIG_COUNT: '1', ...awareness });
        await sandbox?.cleanup();
        expect(mockCleanup).toHaveBeenCalledTimes(1);
    });

    describe('secretEnvFile', () => {
        let dir: string;
        const secretFile = (name: string, content: string, mode = 0o600): string => {
            const path = join(dir, name);
            writeFileSync(path, content);
            chmodSync(path, mode);
            return path;
        };
        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), 'happy-session-secret-'));
        });
        afterEach(() => {
            rmSync(dir, { recursive: true, force: true });
        });

        it.skipIf(!hostOk)('injects the values after the allowlist and the explicit env, with the gh extras, and reports sorted names only', async () => {
            const path = secretFile('env', 'NPM_TOKEN=npm_dummy\n# comment\nGH_TOKEN=github_pat_dummy\n');
            const sandbox = await startSessionSandbox(config({ secretEnvFile: path }), '/work', 'pi');

            expect(sandbox?.enforced.secretEnv).toEqual(['GH_TOKEN', 'NPM_TOKEN']);
            expect(JSON.stringify(sandbox?.enforced)).not.toContain('github_pat_dummy');
            expect(JSON.stringify(sandbox?.info)).not.toContain('github_pat_dummy');
            expect(sandbox?.info.secretEnv).toEqual(['GH_TOKEN', 'NPM_TOKEN']);
            expect(sandbox?.env({ PATH: '/bin', GH_TOKEN: 'host-value', GITHUB_TOKEN: 'x' }, { GH_TOKEN: 'explicit-value' })).toEqual({
                PATH: '/bin',
                GH_TOKEN: 'github_pat_dummy',
                NPM_TOKEN: 'npm_dummy',
                GH_PROMPT_DISABLED: '1',
                GH_NO_UPDATE_NOTIFIER: '1',
                GIT_CONFIG_COUNT: '1',
                HAPPY_SANDBOX: '1',
                HAPPY_SANDBOX_INFO: expect.any(String),
            });
            // re-read per call: an edited file (rotated value, added variable) is picked up without a restart; the startup names stay
            writeFileSync(path, 'GH_TOKEN=github_pat_rotated\nNEW_KEY=n\n');
            expect(sandbox?.env({})).toMatchObject({ GH_TOKEN: 'github_pat_rotated', NEW_KEY: 'n' });
            expect(sandbox?.enforced.secretEnv).toEqual(['GH_TOKEN', 'NPM_TOKEN']);
            await sandbox?.cleanup();
        });

        it.skipIf(!hostOk)('adds no gh extras for another name', async () => {
            const sandbox = await startSessionSandbox(config({ secretEnvFile: secretFile('npm', 'NPM_TOKEN=npm_dummy') }), '/work', 'pi');
            expect(sandbox?.env({ PATH: '/bin' })).toEqual({ PATH: '/bin', NPM_TOKEN: 'npm_dummy', GIT_CONFIG_COUNT: '1', HAPPY_SANDBOX: '1', HAPPY_SANDBOX_INFO: expect.any(String) });
            await sandbox?.cleanup();
        });

        it.skipIf(!hostOk)('has an empty secretEnv without secretEnvFile, and reads nothing by default', async () => {
            const sandbox = await startSessionSandbox(config(), '/work', 'pi');
            expect(sandbox?.enforced.secretEnv).toEqual([]);
            await sandbox?.cleanup();
        });

        it('refuses to start when the file is group-readable, naming it and chmod 600, before initializing the runtime', async () => {
            const path = secretFile('open', 'GH_TOKEN=tok', 0o644);
            const reason = await reasonOf(startSessionSandbox(config({ secretEnvFile: path }), '/work', 'pi'));
            expect(reason).toContain(path);
            expect(reason).toContain(`chmod 600 ${path}`);
            expect(mockInitializeWithConfig).not.toHaveBeenCalled();
        });

        it('refuses to start when the file is missing, malformed (line number only) or defines a denyEnv name', async () => {
            const missing = join(dir, 'missing');
            expect(await reasonOf(startSessionSandbox(config({ secretEnvFile: missing }), '/work', 'pi'))).toContain(`${missing} does not exist`);
            const bad = secretFile('bad', 'GH_TOKEN=a\nsupersecretpasted\n');
            const badReason = await reasonOf(startSessionSandbox(config({ secretEnvFile: bad }), '/work', 'pi'));
            expect(badReason).toContain('line 2');
            expect(badReason).not.toContain('supersecretpasted');
            const path = secretFile('ok', 'GH_TOKEN=tok');
            const denied = await reasonOf(startSessionSandbox(config({ secretEnvFile: path, denyEnv: ['GH_TOKEN'] }), '/work', 'pi'));
            expect(denied).toContain('GH_TOKEN is also in denyEnv');
            expect(denied).not.toContain('=tok');
            expect(mockInitializeWithConfig).not.toHaveBeenCalled();
        });

        it('the daemon preflight (checkSessionSandbox) refuses too', async () => {
            const path = secretFile('open2', 'GH_TOKEN=tok', 0o640);
            expect(await reasonOf(checkSessionSandbox(config({ secretEnvFile: path }), 'pi', deps()))).toContain('chmod 600');
            expect(await reasonOf(checkSessionSandbox(config({ secretEnvFile: join(dir, 'nope') }), 'pi', deps()))).toContain('does not exist');
            await expect(checkSessionSandbox(config({ secretEnvFile: secretFile('fine', 'GH_TOKEN=tok') }), 'pi', deps())).resolves.toBeUndefined();
        });
    });

    it.skipIf(!hostOk)('puts HAPPY_SANDBOX and a matching HAPPY_SANDBOX_INFO in every child environment, whatever the caller passes', async () => {
        const sandbox = await startSessionSandbox(config(), '/work', 'pi');

        expect(sandbox?.info).toMatchObject({
            v: 1, networkMode: 'allowed', writable: ['/work', '/tmp'], deniedRead: ['/home/u/.ssh', '/x/*.pem'],
            unixSocketsBlocked: process.platform === 'linux', sessionIsolation: 'strict', workspaceRoot: '/work',
        });
        const env = sandbox!.env({ PATH: '/bin', HAPPY_SANDBOX: '0', HAPPY_SANDBOX_INFO: 'stale' }, { HAPPY_SANDBOX: 'x', HAPPY_SANDBOX_INFO: 'y' });
        expect(env.HAPPY_SANDBOX).toBe('1');
        expect(JSON.parse(env.HAPPY_SANDBOX_INFO)).toEqual(sandbox!.info);
        // the default environment path (undefined base) too
        expect(sandbox!.env().HAPPY_SANDBOX).toBe('1');
    });

    it.skipIf(!hostOk)('tells the mount point tracker about every wrapped command and finishes it after the runtime cleaned up', async () => {
        mockWrapCommand.mockResolvedValue('bwrap ... -- cmd');
        const order: string[] = [];
        mockCleanup.mockImplementation(async () => { order.push('runtime-cleanup'); });
        mockLitter.finish.mockImplementation(() => { order.push('litter-finish'); });
        const sandbox = await startSessionSandbox(config(), '/work', 'pi');

        expect(await sandbox?.wrap('cmd')).toBe('bwrap ... -- cmd');
        expect(mockLitter.noteBridge).toHaveBeenCalledWith(['/tmp/bridge.sock']);
        expect(mockLitter.noteWrapped).toHaveBeenCalledWith('bwrap ... -- cmd');
        await sandbox?.cleanup();
        expect(order).toEqual(['runtime-cleanup', 'litter-finish']);
    });

    it.skipIf(!hostOk)('maps initialize failures to SandboxUnavailableError', async () => {
        mockInitializeWithConfig.mockRejectedValueOnce(new Error('boom'));

        expect(await reasonOf(startSessionSandbox(config(), '/work', 'pi'))).toBe('boom');
        // the failure must not leave a stale session behind
        mockInitializeWithConfig.mockResolvedValueOnce({ runtimeConfig, cleanup: mockCleanup });
        await expect(startSessionSandbox(config(), '/other', 'pi')).resolves.not.toBeNull();
    });

    it.skipIf(!hostOk)('refuses a different session in the same process', async () => {
        const first = await startSessionSandbox(config(), '/work/a', 'pi');

        const reason = await reasonOf(startSessionSandbox(config(), '/work/b', 'pi'));
        expect(reason).toContain('/work/a');
        expect(mockInitializeWithConfig).toHaveBeenCalledTimes(1);

        await first?.cleanup();
        await expect(startSessionSandbox(config(), '/work/b', 'pi')).resolves.not.toBeNull();
    });

    it.skipIf(!hostOk)('refuses the same path with a different config', async () => {
        await startSessionSandbox(config(), '/work/a', 'pi');
        await reasonOf(startSessionSandbox(config({ networkMode: 'blocked' }), '/work/a', 'exec'));
    });

    it.skipIf(!hostOk)('shares an identical session and cleans up on the last release', async () => {
        const first = await startSessionSandbox(config(), '/work/a', 'pi');
        const second = await startSessionSandbox(config(), '/work/a', 'exec');
        expect(mockInitializeWithConfig).toHaveBeenCalledTimes(1);

        await first?.cleanup();
        await first?.cleanup(); // idempotent
        expect(mockCleanup).not.toHaveBeenCalled();
        await second?.cleanup();
        expect(mockCleanup).toHaveBeenCalledTimes(1);
    });

    it.skipIf(!hostOk)('refuses when the runtime was initialized outside a session', async () => {
        mockIsInitialized.mockReturnValue(true);

        expect(await reasonOf(startSessionSandbox(config(), '/work', 'pi'))).toContain('already initialized');
        expect(mockInitializeWithConfig).not.toHaveBeenCalled();
    });

    it.skipIf(!hostOk || process.platform !== 'linux')('refuses and cleans up when the runtime reports unenforceable globs', async () => {
        mockGlobWarnings.mockReturnValue(['/a/*']);

        expect(await reasonOf(startSessionSandbox(config(), '/work', 'pi'))).toContain('/a/*');
        expect(mockCleanup).toHaveBeenCalledTimes(1);
    });
});
