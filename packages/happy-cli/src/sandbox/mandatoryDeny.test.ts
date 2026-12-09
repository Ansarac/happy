import { describe, expect, it } from 'vitest';
import {
    DEFAULT_DENY_ENV,
    denyEnvNames,
    isWsl,
    krb5CacheFile,
    mandatoryDenyPaths,
    sanitizeSandboxEnv,
    type MandatoryDenyDeps,
} from './mandatoryDeny';

function deps(overrides: Partial<MandatoryDenyDeps> = {}): MandatoryDenyDeps {
    return {
        env: {},
        home: '/home/alice',
        uid: 1000,
        procVersion: 'Linux version 6.8.0-generic',
        readdir: () => [],
        ...overrides,
    };
}

describe('mandatoryDenyPaths', () => {
    it('contains the home credential stores, krb5 cache and docker sockets', () => {
        const paths = mandatoryDenyPaths(deps());
        for (const relative of ['.ssh', '.aws', '.gnupg', '.config/gh', '.netrc', '.docker', '.happy', '.kube', '.git-credentials', '.config/git/credentials']) {
            expect(paths).toContain(`/home/alice/${relative}`);
        }
        expect(paths).toContain('/tmp/krb5cc_1000');
        expect(paths).toContain('/var/run/docker.sock');
        expect(paths).toContain('/run/docker.sock');
    });

    it('does not deny directories agents need', () => {
        const paths = mandatoryDenyPaths(deps());
        for (const needed of ['.pi', '.claude', '.codex']) {
            expect(paths.some((path) => path === `/home/alice/${needed}` || path.startsWith(`/home/alice/${needed}/`))).toBe(false);
        }
    });

    it('adds the KRB5CCNAME file for FILE: and plain path forms', () => {
        expect(mandatoryDenyPaths(deps({ env: { KRB5CCNAME: 'FILE:/var/tmp/cc_abc' } }))).toContain('/var/tmp/cc_abc');
        expect(mandatoryDenyPaths(deps({ env: { KRB5CCNAME: '/var/tmp/cc_plain' } }))).toContain('/var/tmp/cc_plain');
    });

    it('ignores KRB5CCNAME forms that are not a file', () => {
        for (const value of ['KEYRING:persistent:1000', 'KCM:', 'DIR:/run/krb', 'MEMORY:x', 'relative/cc']) {
            const paths = mandatoryDenyPaths(deps({ env: { KRB5CCNAME: value } }));
            expect(paths.some((path) => path.includes('KEYRING') || path.includes('relative'))).toBe(false);
            expect(paths).not.toContain('/run/krb');
        }
    });

    it('skips the uid-specific krb5 path when the uid is unknown', () => {
        expect(mandatoryDenyPaths(deps({ uid: undefined })).some((path) => path.startsWith('/tmp/krb5cc_'))).toBe(false);
    });

    it('denies HAPPY_HOME_DIR when it is set to an absolute path', () => {
        expect(mandatoryDenyPaths(deps({ env: { HAPPY_HOME_DIR: '/data/happy-dev' } }))).toContain('/data/happy-dev');
    });

    it('does not touch /mnt/c outside WSL', () => {
        const paths = mandatoryDenyPaths(deps({ readdir: () => ['Bob'] }));
        expect(paths.some((path) => path.startsWith('/mnt/c'))).toBe(false);
    });

    it('adds Windows user credential stores on WSL, skipping system profiles', () => {
        const paths = mandatoryDenyPaths(deps({
            procVersion: 'Linux version 5.15.0-microsoft-standard-WSL2',
            readdir: (path) => (path === '/mnt/c/Users'
                ? ['Bob', 'Public', 'Default', 'All Users', 'Default User', 'desktop.ini']
                : []),
        }));

        for (const relative of ['.ssh', '.docker', '.aws', '.kube', '.config/gh', '.git-credentials', 'AppData/Roaming/GitHub CLI']) {
            expect(paths).toContain(`/mnt/c/Users/Bob/${relative}`);
        }
        expect(paths.some((path) => /\/mnt\/c\/Users\/(Public|Default|All Users|Default User)\//.test(path))).toBe(false);
    });

    it('detects WSL from WSL_DISTRO_NAME as well', () => {
        expect(isWsl({ env: { WSL_DISTRO_NAME: 'Ubuntu' }, procVersion: undefined })).toBe(true);
        expect(isWsl({ env: {}, procVersion: 'Linux 6.8' })).toBe(false);
    });

    it('has no duplicates', () => {
        const paths = mandatoryDenyPaths(deps({ env: { KRB5CCNAME: '/tmp/krb5cc_1000' } }));
        expect(new Set(paths).size).toBe(paths.length);
    });
});

describe('krb5CacheFile', () => {
    it('handles undefined and empty values', () => {
        expect(krb5CacheFile(undefined)).toBeUndefined();
        expect(krb5CacheFile('')).toBeUndefined();
    });
});

describe('sanitizeSandboxEnv', () => {
    it('removes every default secret name and keeps the rest', () => {
        const env: Record<string, string> = { PATH: '/usr/bin', HOME: '/home/alice' };
        for (const name of DEFAULT_DENY_ENV) {
            env[name] = 'secret';
        }

        expect(sanitizeSandboxEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/home/alice' });
    });

    it('keeps the pi-happy handshake variables', () => {
        const env = { HAPPY_SESSION_TICKET: 't', HAPPY_DAEMON_PORT: '1234', GITHUB_TOKEN: 'x' };
        expect(sanitizeSandboxEnv(env)).toEqual({ HAPPY_SESSION_TICKET: 't', HAPPY_DAEMON_PORT: '1234' });
    });

    it('removes user-configured extra names and drops undefined values', () => {
        expect(sanitizeSandboxEnv({ A: '1', MY_SECRET: 's', B: undefined }, ['MY_SECRET'])).toEqual({ A: '1' });
    });

    it('denyEnvNames merges and dedupes extras', () => {
        const names = denyEnvNames(['GITHUB_TOKEN', 'X', '']);
        expect(names.filter((name) => name === 'GITHUB_TOKEN')).toHaveLength(1);
        expect(names).toContain('X');
        expect(names).not.toContain('');
    });
});
