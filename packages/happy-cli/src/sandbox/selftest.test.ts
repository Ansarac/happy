import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filterSandboxEnv } from './envAllowlist';
import { injectSecretEnv, loadSecretEnv } from './secretEnv';
import { defaultSelftestConfig, formatSelftestTable, runSandboxSelftest, type SelftestResult } from './selftest';

const { mockStart } = vi.hoisted(() => ({ mockStart: vi.fn() }));

vi.mock('./session', async () => {
    const actual = await vi.importActual<typeof import('./session')>('./session');
    return { ...actual, startSessionSandbox: mockStart };
});

import { SandboxUnavailableError } from './session';

describe('runSandboxSelftest', () => {
    const realHome = process.env.HOME;
    let fakeHome: string;

    beforeEach(() => {
        vi.clearAllMocks();
        // The unconfined probe really writes to $HOME; point it at a scratch dir.
        fakeHome = mkdtempSync(join(tmpdir(), 'happy-selftest-home-'));
        process.env.HOME = fakeHome;
    });

    afterEach(() => {
        process.env.HOME = realHome;
        rmSync(fakeHome, { recursive: true, force: true });
    });

    it('reports unavailable (not ok) when the sandbox cannot start', async () => {
        mockStart.mockRejectedValue(new SandboxUnavailableError('socat not installed: sudo apt install socat', 'exec'));

        const result = await runSandboxSelftest();

        expect(result.ok).toBe(false);
        expect(result.available).toBe(false);
        expect(result.reason).toContain('socat not installed');
        expect(result.probes).toEqual([]);
        expect(formatSelftestTable(result)).toContain('SANDBOX UNAVAILABLE');
    });

    it('forces enabled and merges the given config over strict defaults', async () => {
        mockStart.mockRejectedValue(new SandboxUnavailableError('x'));

        await runSandboxSelftest({ config: { networkMode: 'blocked', enabled: false } });

        const config = mockStart.mock.calls[0]?.[0];
        expect(config).toMatchObject({ enabled: true, networkMode: 'blocked', sessionIsolation: 'strict' });
        expect(mockStart.mock.calls[0]?.[2]).toBe('exec');
    });

    it('fails the probes when the "sandbox" does not actually confine anything', async () => {
        // An identity wrapper: the command runs unconfined with the raw environment.
        mockStart.mockResolvedValue({
            enforced: { enforced: true, platform: 'linux', networkMode: 'allowed', denyRead: [], allowWrite: [], unixSocketsBlocked: true },
            wrap: async (command: string) => command,
            env: (base: Record<string, string>) => ({ ...base }),
            cleanup: vi.fn(async () => {}),
        });

        const result = await runSandboxSelftest({ timeoutMs: 10_000 });

        expect(result.available).toBe(true);
        expect(result.ok).toBe(false);
        const failed = result.probes.filter((probe) => probe.status === 'fail').map((probe) => probe.id);
        // names only: the detail never carries a value
        expect(result.probes.find((probe) => probe.id === 'env-allowlist')?.detail).toMatch(/^not in allowlist: [A-Z0-9_, ]+/);
        expect(failed).toContain('unix-connect-blocked:host-socket');
        expect(failed).toContain('write-denied:home');
        expect(failed).toContain('env-allowlist');
        // writing the workspace is allowed everywhere, so that one passes
        expect(result.probes.find((probe) => probe.id === 'write-allowed:workspace')?.status).toBe('pass');
    }, 60_000);

    it('passes the env probes when the wrapper really applies the allowlist', async () => {
        mockStart.mockResolvedValue({
            enforced: { enforced: true, platform: 'linux', networkMode: 'allowed', denyRead: [], allowWrite: [], unixSocketsBlocked: true },
            wrap: async (command: string) => command,
            // the real allowlist, an identity wrapper: only the env probes are expected to pass
            env: (base: Record<string, string>) => filterSandboxEnv(base, defaultSelftestConfig()),
            cleanup: vi.fn(async () => {}),
        });

        const result = await runSandboxSelftest({ timeoutMs: 10_000 });

        expect(result.probes.find((probe) => probe.id === 'env-allowlist')?.status).toBe('pass');
        expect(result.probes.find((probe) => probe.id === 'env-essentials')?.status).toBe('pass');
    }, 60_000);

    it('treats injected secret names as allowed, and probes that the secret file is unreadable inside', async () => {
        const tokenFile = join(fakeHome, 'gh-token');
        writeFileSync(tokenFile, 'GH_TOKEN=github_pat_dummy\nOTHER_KEY=other_dummy\n');
        chmodSync(tokenFile, 0o600);
        const secretConfig = defaultSelftestConfig({ secretEnvFile: tokenFile });
        // an identity wrapper that injects like the real sandbox: the file stays readable, so only that probe fails
        mockStart.mockResolvedValue({
            enforced: { enforced: true, platform: 'linux', networkMode: 'allowed', denyRead: [], allowWrite: [], unixSocketsBlocked: true, secretEnv: ['GH_TOKEN', 'OTHER_KEY'] },
            wrap: async (command: string) => command,
            env: (base: Record<string, string>) => injectSecretEnv(filterSandboxEnv(base, secretConfig), loadSecretEnv(secretConfig)),
            cleanup: vi.fn(async () => {}),
        });

        const result = await runSandboxSelftest({ timeoutMs: 10_000, config: { secretEnvFile: tokenFile } });

        expect(result.probes.find((probe) => probe.id === 'env-allowlist')?.status).toBe('pass');
        const filed = result.probes.find((probe) => probe.id === `secret-file-denied:${tokenFile}`);
        expect(filed?.status).toBe('fail');
        expect(filed?.detail).toContain('LEAK');
        expect(JSON.stringify(result)).not.toContain('github_pat_dummy');
        expect(JSON.stringify(result)).not.toContain('other_dummy');
    }, 60_000);

    it('formats a table with a summary line', () => {
        const result: SelftestResult = {
            ok: false,
            available: true,
            probes: [
                { id: 'a', description: 'cannot read ~/.ssh', status: 'pass', detail: 'DENIED' },
                { id: 'b', description: 'no env', status: 'fail', detail: 'present: GITHUB_TOKEN' },
                { id: 'c', description: 'skipped one', status: 'skip', detail: 'not present' },
            ],
        };

        const table = formatSelftestTable(result);

        expect(table).toContain('PASS');
        expect(table).toContain('FAIL');
        expect(table).toContain('FAILED: 1 passed, 1 failed, 1 skipped');
    });
});
