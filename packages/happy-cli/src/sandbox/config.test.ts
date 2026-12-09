import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSandboxRuntimeConfig } from './config';
import type { SandboxConfig } from '@/persistence';
import { mandatoryDenyPaths, type MandatoryDenyDeps } from './mandatoryDeny';

const sessionPath = '/tmp/happy-session';

function resolveLikeRuntime(pathValue: string): string {
    const expandedHome = pathValue.replace(/^~(?=\/|$)/, homedir());
    if (isAbsolute(expandedHome)) {
        return expandedHome;
    }
    return resolve(sessionPath, expandedHome);
}

/** allowWrite as built: the given leading paths, then /tmp and the shared agent state (codex, claude, pi), deduplicated. */
function expectedAllowWrite(...leading: string[]): string[] {
    const codexHome = process.env.CODEX_HOME || '~/.codex';
    const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || '~/.claude';
    const piAgentDir = process.env.PI_CODING_AGENT_DIR;
    return [...new Set([
        ...leading,
        '/tmp',
        resolveLikeRuntime(codexHome),
        resolveLikeRuntime(claudeConfigDir),
        resolveLikeRuntime('~/.pi'),
        ...(piAgentDir ? [resolveLikeRuntime(piAgentDir)] : []),
    ])];
}

const mandatoryDeps: MandatoryDenyDeps = {
    env: {},
    home: '/home/test',
    uid: 1000,
    procVersion: 'Linux',
    readdir: () => [],
};

function createConfig(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return {
        enabled: true,
        workspaceRoot: '~/projects',
        sessionIsolation: 'workspace',
        customWritePaths: [],
        denyReadPaths: ['~/.ssh', '~/.aws'],
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
        ...overrides,
    };
}

function literalMandatory(): { path: string; literal: true }[] {
    return mandatoryDenyPaths().map((path) => ({ path, literal: true }));
}

describe('buildSandboxRuntimeConfig', () => {
    it('builds strict filesystem isolation', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({ sessionIsolation: 'strict' }),
            sessionPath,
        );

        expect(runtimeConfig.allowPty).toBe(true);
        expect(runtimeConfig.filesystem?.allowWrite).toEqual(expectedAllowWrite(resolve(sessionPath)));
    });

    it('builds workspace isolation using workspaceRoot fallback to sessionPath', () => {
        const withWorkspaceRoot = buildSandboxRuntimeConfig(createConfig(), sessionPath);
        expect(withWorkspaceRoot.filesystem?.allowWrite).toEqual(expectedAllowWrite(`${homedir()}/projects`, resolve(sessionPath)));

        const withoutWorkspaceRoot = buildSandboxRuntimeConfig(
            createConfig({ workspaceRoot: undefined }),
            sessionPath,
        );
        expect(withoutWorkspaceRoot.filesystem?.allowWrite).toEqual(expectedAllowWrite(resolve(sessionPath)));
    });

    it('builds custom isolation from explicit custom paths', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({
                sessionIsolation: 'custom',
                customWritePaths: ['~/sandbox', 'relative/write'],
                extraWritePaths: ['/tmp', '../scratch'],
            }),
            sessionPath,
        );

        expect(runtimeConfig.filesystem?.allowWrite).toEqual(expectedAllowWrite(
            `${homedir()}/sandbox`,
            resolve(sessionPath, 'relative/write'),
            '/tmp',
            resolve(sessionPath, '../scratch'),
        ));
    });

    it('maps blocked and allowed network modes', () => {
        const blocked = buildSandboxRuntimeConfig(
            createConfig({ networkMode: 'blocked', allowLocalBinding: false }),
            sessionPath,
        );
        expect(blocked.network?.allowedDomains).toEqual([]);
        expect(blocked.network?.deniedDomains).toEqual([]);
        expect(blocked.network?.allowLocalBinding).toBe(false);
        expect(blocked.enableWeakerNetworkIsolation).toBeUndefined();

        const allowed = buildSandboxRuntimeConfig(
            createConfig({ networkMode: 'allowed' }),
            sessionPath,
        );
        expect(allowed.network?.allowedDomains).toBeUndefined();
        expect(allowed.network?.deniedDomains).toEqual([]);
        expect(allowed.enableWeakerNetworkIsolation).toBe(true);
    });

    it('maps custom network mode from user lists', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({
                networkMode: 'custom',
                allowedDomains: ['*.github.com', 'api.openai.com'],
                deniedDomains: ['tracking.example.com'],
            }),
            sessionPath,
        );

        expect(runtimeConfig.network?.allowedDomains).toEqual(['*.github.com', 'api.openai.com']);
        expect(runtimeConfig.network?.deniedDomains).toEqual(['tracking.example.com']);
    });

    it('resolves tilde and relative paths across all filesystem path fields', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({
                sessionIsolation: 'custom',
                customWritePaths: ['~/custom', 'relative/custom'],
                extraWritePaths: ['~/extra', './extra'],
                denyReadPaths: ['~/.ssh', 'relative/read'],
                denyWritePaths: ['.env', 'relative/write-deny'],
            }),
            sessionPath,
        );

        expect(runtimeConfig.filesystem?.allowWrite).toEqual(expectedAllowWrite(
            `${homedir()}/custom`,
            resolve(sessionPath, 'relative/custom'),
            `${homedir()}/extra`,
            resolve(sessionPath, './extra'),
        ));
        expect(runtimeConfig.filesystem?.denyRead).toEqual([
            resolve(sessionPath, 'relative/read'),
            ...literalMandatory(),
        ]);
        expect(runtimeConfig.filesystem?.denyWrite).toEqual([
            resolve(sessionPath, '.env'),
            resolve(sessionPath, 'relative/write-deny'),
        ]);
    });

    it('includes overridden CODEX_HOME and CLAUDE_CONFIG_DIR in allowWrite', () => {
        const originalCodexHome = process.env.CODEX_HOME;
        const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

        try {
            process.env.CODEX_HOME = '~/custom-codex-home';
            process.env.CLAUDE_CONFIG_DIR = './custom-claude-config';

            const runtimeConfig = buildSandboxRuntimeConfig(createConfig(), sessionPath);

            expect(runtimeConfig.filesystem?.allowWrite).toContain(`${homedir()}/custom-codex-home`);
            expect(runtimeConfig.filesystem?.allowWrite).toContain(resolve(sessionPath, './custom-claude-config'));
        } finally {
            if (originalCodexHome === undefined) {
                delete process.env.CODEX_HOME;
            } else {
                process.env.CODEX_HOME = originalCodexHome;
            }

            if (originalClaudeConfigDir === undefined) {
                delete process.env.CLAUDE_CONFIG_DIR;
            } else {
                process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
            }
        }
    });

    it('always read-denies mandatory credential stores as literal entries, even with empty user settings', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({ denyReadPaths: [] }),
            sessionPath,
            mandatoryDeps,
        );

        const denyRead = runtimeConfig.filesystem?.denyRead ?? [];
        expect(denyRead).toContainEqual({ path: '/home/test/.ssh', literal: true });
        expect(denyRead).toContainEqual({ path: '/home/test/.happy', literal: true });
        expect(denyRead).toContainEqual({ path: '/tmp/krb5cc_1000', literal: true });
        expect(denyRead).toContainEqual({ path: '/var/run/docker.sock', literal: true });
        expect(denyRead.every((entry) => typeof entry !== 'string')).toBe(true);
    });

    it('keeps user deny patterns as strings and does not duplicate mandatory paths', () => {
        const runtimeConfig = buildSandboxRuntimeConfig(
            createConfig({ denyReadPaths: ['/home/test/.ssh', '/data/**/*.pem'] }),
            sessionPath,
            mandatoryDeps,
        );

        const denyRead = runtimeConfig.filesystem?.denyRead ?? [];
        expect(denyRead[0]).toBe('/data/**/*.pem');
        expect(denyRead.filter((entry) => (typeof entry === 'string' ? entry : entry.path) === '/home/test/.ssh')).toHaveLength(1);
    });

    it('never allows unix sockets', () => {
        for (const networkMode of ['blocked', 'allowed', 'custom'] as const) {
            const runtimeConfig = buildSandboxRuntimeConfig(createConfig({ networkMode }), sessionPath, mandatoryDeps);
            expect(runtimeConfig.network?.allowAllUnixSockets).toBeUndefined();
            expect(runtimeConfig.network?.allowUnixSockets).toEqual([]);
        }
    });

    it('denies secret env vars by default and adds user denyEnv', () => {
        const defaults = buildSandboxRuntimeConfig(createConfig(), sessionPath, mandatoryDeps);
        const names = (defaults.credentials?.envVars ?? []).map((entry) => entry.name);
        expect(names).toContain('GITHUB_TOKEN');
        expect(names).toContain('SSH_AUTH_SOCK');
        expect(names).not.toContain('HAPPY_SESSION_TICKET');
        expect(names).not.toContain('HAPPY_DAEMON_PORT');
        expect((defaults.credentials?.envVars ?? []).every((entry) => entry.mode === 'deny')).toBe(true);

        const extra = buildSandboxRuntimeConfig(createConfig({ denyEnv: ['MY_SECRET'] }), sessionPath, mandatoryDeps);
        expect((extra.credentials?.envVars ?? []).map((entry) => entry.name)).toContain('MY_SECRET');
        expect((extra.credentials?.envVars ?? []).map((entry) => entry.name)).toContain('GITHUB_TOKEN');
    });

    it('allows writing pi state and PI_CODING_AGENT_DIR', () => {
        const original = process.env.PI_CODING_AGENT_DIR;
        try {
            process.env.PI_CODING_AGENT_DIR = '/opt/pi-agent';
            const runtimeConfig = buildSandboxRuntimeConfig(createConfig(), sessionPath, mandatoryDeps);
            expect(runtimeConfig.filesystem?.allowWrite).toContain(`${homedir()}/.pi`);
            expect(runtimeConfig.filesystem?.allowWrite).toContain('/opt/pi-agent');
        } finally {
            if (original === undefined) {
                delete process.env.PI_CODING_AGENT_DIR;
            } else {
                process.env.PI_CODING_AGENT_DIR = original;
            }
        }
    });
});
