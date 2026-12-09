import { describe, expect, it } from 'vitest';
import type { SandboxConfig } from '@/persistence';
import type { EnforcedSandbox } from '@/sandbox/session';
import { sessionSandboxMetadata } from './sandboxMetadata';

const config: SandboxConfig = {
    enabled: true,
    workspaceRoot: '~/Developer',
    sessionIsolation: 'strict',
    customWritePaths: [],
    denyReadPaths: ['~/.ssh'],
    extraWritePaths: ['/tmp'],
    denyWritePaths: ['.env'],
    networkMode: 'blocked',
    allowedDomains: [],
    deniedDomains: [],
    allowLocalBinding: true,
    allowEnv: [],
    secretEnvFiles: {},
};

const enforced: EnforcedSandbox = {
    enforced: true,
    platform: 'linux',
    networkMode: 'blocked',
    denyRead: ['~/.ssh'],
    allowWrite: ['/work'],
    unixSocketsBlocked: true,
    secretEnv: ['GH_TOKEN'],
};

describe('sessionSandboxMetadata', () => {
    it('keeps the fields the app readers use and marks the sandbox as enforced', () => {
        expect(sessionSandboxMetadata(enforced, config, '/work')).toEqual({
            ...enforced,
            enabled: true,
            sessionIsolation: 'strict',
            workspaceRoot: '~/Developer',
        });
    });

    it('falls back to the session path as workspace root', () => {
        const meta = sessionSandboxMetadata(enforced, { ...config, workspaceRoot: undefined }, '/work');
        expect(meta.workspaceRoot).toBe('/work');
        expect(meta.enforced).toBe(true);
    });
});
