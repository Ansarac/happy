import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxConfigSchema } from '@/persistence';
import { effectiveDenyRead } from './config';
import { mandatoryDenyPaths } from './mandatoryDeny';
import {
    GH_ENV_EXTRAS,
    MAX_SECRET_FILE_BYTES,
    SecretEnvError,
    checkSecretEnvConfig,
    injectSecretEnv,
    loadSecretEnv,
    readSecretFile,
    secretEnvAddedNames,
    secretEnvDenyPaths,
    secretFilePath,
} from './secretEnv';

describe('secretEnvFiles in the settings schema', () => {
    it('defaults to {} so settings written before it existed still parse', () => {
        expect(SandboxConfigSchema.parse({ enabled: true }).secretEnvFiles).toEqual({});
    });

    it('accepts absolute and ~/ paths', () => {
        const parsed = SandboxConfigSchema.parse({ secretEnvFiles: { GH_TOKEN: '~/.config/happy-sandbox/gh-token', _X1: '/etc/x' } });
        expect(parsed.secretEnvFiles).toEqual({ GH_TOKEN: '~/.config/happy-sandbox/gh-token', _X1: '/etc/x' });
    });

    it.each(['gh_token', '1TOKEN', 'GH-TOKEN', 'GH TOKEN', ''])('rejects the name %j', (name) => {
        expect(() => SandboxConfigSchema.parse({ secretEnvFiles: { [name]: '/x' } })).toThrow();
    });

    it.each(['relative/path', '', '~other/x', './x'])('rejects the path %j', (path) => {
        expect(() => SandboxConfigSchema.parse({ secretEnvFiles: { GH_TOKEN: path } })).toThrow();
    });
});

describe('readSecretFile / loadSecretEnv', () => {
    let dir: string;
    const uid = process.getuid?.();
    const make = (name: string, content: string, mode = 0o600): string => {
        const path = join(dir, name);
        writeFileSync(path, content, { mode });
        chmodSync(path, mode); // umask
        return path;
    };
    const reasonOf = (fn: () => unknown): string => {
        try {
            fn();
        } catch (error) {
            expect(error).toBeInstanceOf(SecretEnvError);
            return (error as Error).message;
        }
        throw new Error('expected SecretEnvError');
    };

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'happy-secret-env-'));
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('returns the trimmed content of a 0600 file', () => {
        expect(readSecretFile('GH_TOKEN', make('ok', '  github_pat_dummy\n'))).toBe('github_pat_dummy');
        expect(readSecretFile('GH_TOKEN', make('ok400', 'tok', 0o400))).toBe('tok');
    });

    it.each([0o640, 0o604, 0o644, 0o660, 0o666, 0o601])('refuses mode %s, names the file and says chmod 600', (mode) => {
        const path = make(`mode-${mode.toString(8)}`, 'tok', mode);
        const reason = reasonOf(() => readSecretFile('GH_TOKEN', path));
        expect(reason).toContain(path);
        expect(reason).toContain('GH_TOKEN');
        expect(reason).toContain(`chmod 600 ${path}`);
        expect(reason).not.toContain('tok\n');
    });

    it('refuses a file that does not exist', () => {
        const path = join(dir, 'missing');
        expect(reasonOf(() => readSecretFile('GH_TOKEN', path))).toBe(`secretEnvFiles GH_TOKEN: ${path} does not exist (create it with mode 600)`);
    });

    it('refuses a symbolic link, a directory and an empty file', () => {
        const real = make('real', 'tok');
        const link = join(dir, 'link');
        symlinkSync(real, link);
        expect(reasonOf(() => readSecretFile('A', link))).toContain('symbolic link');
        const sub = join(dir, 'subdir');
        mkdirSync(sub, { mode: 0o600 });
        expect(reasonOf(() => readSecretFile('A', sub))).toContain('not a regular file');
        expect(reasonOf(() => readSecretFile('A', make('empty', '')))).toContain('is empty');
        expect(reasonOf(() => readSecretFile('A', make('blank', ' \n\t\n')))).toContain('is empty');
    });

    it('refuses a file owned by someone else', () => {
        const path = make('owner', 'tok');
        expect(reasonOf(() => readSecretFile('A', path, (uid ?? 0) + 1))).toContain('not owned by the current user');
    });

    it('accepts exactly 16 KiB and refuses one byte more', () => {
        expect(readSecretFile('A', make('max', 'x'.repeat(MAX_SECRET_FILE_BYTES))).length).toBe(MAX_SECRET_FILE_BYTES);
        expect(reasonOf(() => readSecretFile('A', make('big', 'x'.repeat(MAX_SECRET_FILE_BYTES + 1))))).toContain('larger than 16384 bytes');
    });

    it('expands ~ to the home directory', () => {
        expect(secretFilePath('~/.config/x', '/home/u')).toBe('/home/u/.config/x');
        expect(secretFilePath('/abs/x', '/home/u')).toBe('/abs/x');
    });

    it('loadSecretEnv reads every file, and fails the whole set when one is bad', () => {
        const a = make('a', 'va');
        const b = make('b', 'vb\n');
        expect(loadSecretEnv({ secretEnvFiles: { A_TOKEN: a, B_TOKEN: b } })).toEqual({ A_TOKEN: 'va', B_TOKEN: 'vb' });
        expect(loadSecretEnv({ secretEnvFiles: {} })).toEqual({});
        const bad = make('bad', 'x', 0o644);
        expect(reasonOf(() => loadSecretEnv({ secretEnvFiles: { A_TOKEN: a, B_TOKEN: bad } }))).toContain(bad);
    });

    it('refuses a name that denyEnv also lists (exact or prefix) as a config error', () => {
        const a = make('deny', 'v');
        expect(reasonOf(() => loadSecretEnv({ secretEnvFiles: { GH_TOKEN: a }, denyEnv: ['GH_TOKEN'] }))).toContain('GH_TOKEN is also in denyEnv');
        expect(reasonOf(() => loadSecretEnv({ secretEnvFiles: { GH_TOKEN: a }, denyEnv: ['GH_*'] }))).toContain('denyEnv');
        expect(() => checkSecretEnvConfig({ secretEnvFiles: { GH_TOKEN: a }, denyEnv: ['OTHER'] })).not.toThrow();
        expect(() => checkSecretEnvConfig({ secretEnvFiles: { 'bad name': a } })).toThrow(SecretEnvError);
    });
});

describe('injectSecretEnv', () => {
    it('adds the secret after the allowlist, overriding what is already there', () => {
        expect(injectSecretEnv({ PATH: '/bin', MY_TOKEN: 'from-explicit' }, { MY_TOKEN: 'secret' })).toEqual({ PATH: '/bin', MY_TOKEN: 'secret' });
    });

    it.each(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'])('%s also sets the gh extras', (name) => {
        expect(injectSecretEnv({ PATH: '/bin' }, { [name]: 's' })).toEqual({ PATH: '/bin', [name]: 's', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
        expect(secretEnvAddedNames({ secretEnvFiles: { [name]: '/x' } })).toEqual([name, ...Object.keys(GH_ENV_EXTRAS)]);
    });

    it('sets no gh extras for other names, and changes nothing without secrets', () => {
        expect(injectSecretEnv({ PATH: '/bin' }, { NPM_TOKEN: 's' })).toEqual({ PATH: '/bin', NPM_TOKEN: 's' });
        const env = { PATH: '/bin' };
        expect(injectSecretEnv(env, {})).toBe(env);
    });
});

describe('deny entries for secret files', () => {
    const mandatoryDeps = { env: {}, home: '/home/test', uid: 1000, procVersion: 'Linux', readdir: () => [] };

    it('adds ~/.config/happy-sandbox to the mandatory deny list', () => {
        expect(mandatoryDenyPaths(mandatoryDeps)).toContain('/home/test/.config/happy-sandbox');
    });

    it('always read-denies the files themselves as literal entries, once', () => {
        const config = SandboxConfigSchema.parse({ secretEnvFiles: { GH_TOKEN: '/data/gh token*', B: '/data/gh token*' }, denyReadPaths: [] });
        expect(secretEnvDenyPaths(config)).toEqual(['/data/gh token*']);
        const denyRead = effectiveDenyRead(config, '/work', mandatoryDeps);
        expect(denyRead.filter((entry) => typeof entry !== 'string' && entry.path === '/data/gh token*')).toEqual([{ path: '/data/gh token*', literal: true }]);
        expect(denyRead).toContainEqual({ path: '/home/test/.config/happy-sandbox', literal: true });
    });

    it('does not let settings drop them', () => {
        const config = SandboxConfigSchema.parse({ secretEnvFiles: { GH_TOKEN: '/data/tok' }, denyReadPaths: ['/data/tok'] });
        const denyRead = effectiveDenyRead(config, '/work', mandatoryDeps);
        expect(denyRead.filter((entry) => (typeof entry === 'string' ? entry : entry.path) === '/data/tok')).toEqual([{ path: '/data/tok', literal: true }]);
    });
});
