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
    injectSecretEnv,
    loadSecretEnv,
    parseSecretEnv,
    readSecretEnvFile,
    secretEnvAddedNames,
    secretEnvDenyPaths,
    secretEnvNames,
    secretFilePath,
} from './secretEnv';

const reasonOf = (fn: () => unknown): string => {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(SecretEnvError);
        return (error as Error).message;
    }
    throw new Error('expected SecretEnvError');
};

describe('secretEnvFile in the settings schema', () => {
    it('is unset by default so settings written before it existed still parse', () => {
        expect(SandboxConfigSchema.parse({ enabled: true }).secretEnvFile).toBeUndefined();
    });

    it('accepts absolute and ~/ paths', () => {
        expect(SandboxConfigSchema.parse({ secretEnvFile: '~/.config/happy-sandbox/env' }).secretEnvFile).toBe('~/.config/happy-sandbox/env');
        expect(SandboxConfigSchema.parse({ secretEnvFile: '/etc/x' }).secretEnvFile).toBe('/etc/x');
    });

    it.each(['relative/path', '', '~other/x', './x'])('rejects the path %j', (path) => {
        expect(() => SandboxConfigSchema.parse({ secretEnvFile: path })).toThrow();
    });

    it('drops the unreleased secretEnvFiles key without error', () => {
        const parsed = SandboxConfigSchema.parse({ enabled: true, secretEnvFiles: { GH_TOKEN: '/x' } });
        expect(parsed).not.toHaveProperty('secretEnvFiles');
    });
});

describe('parseSecretEnv', () => {
    const parse = (text: string) => parseSecretEnv(text, '/f/env');

    it('reads NAME=VALUE lines, ignoring blank lines and # comments (also indented)', () => {
        expect(parse('# tokens\n\nGH_TOKEN=github_pat_x\n   # indented comment\n  NPM_TOKEN=npm_y  \n_UNDER9=z\n')).toEqual({
            GH_TOKEN: 'github_pat_x',
            NPM_TOKEN: 'npm_y',
            _UNDER9: 'z',
        });
    });

    it('takes the value verbatim after the first = (no expansion, no escapes, no comment stripping)', () => {
        expect(parse('A=b=c==\nB=$HOME/${X}\nC=a\\nb\nD=pa ss#word\nE=`id`')).toEqual({ A: 'b=c==', B: '$HOME/${X}', C: 'a\\nb', D: 'pa ss#word', E: '`id`' });
    });

    it('strips one pair of matching quotes only', () => {
        expect(parse(`A="x y"\nB='p q'\nC="'in'"\nD="mismatch'\nE='\nF=" spaced "`)).toEqual({ A: 'x y', B: 'p q', C: "'in'", D: `"mismatch'`, E: "'", F: ' spaced ' });
    });

    it('handles CRLF line endings and a BOM', () => {
        expect(parse('\uFEFF# c\r\nA=1\r\nB="2"\r\n\r\n')).toEqual({ A: '1', B: '2' });
    });

    it('accepts a file without variables', () => {
        expect(parse('')).toEqual({});
        expect(parse('# nothing yet\n')).toEqual({});
    });

    it('refuses `export NAME=...` with a clear message and the line number', () => {
        const reason = reasonOf(() => parse('A=1\nexport B=secretvalue\n'));
        expect(reason).toBe('secretEnvFile /f/env: line 2 starts with "export"; write NAME=VALUE without it');
    });

    it('refuses a duplicate name, naming both lines', () => {
        expect(reasonOf(() => parse('A=1\n\nB=2\nA=3\n'))).toBe('secretEnvFile /f/env: line 4: A is already defined on line 1');
    });

    it.each(['A=', 'A=   ', 'A=""', "A=''", 'A=\r'])('refuses the empty value %j', (line) => {
        expect(reasonOf(() => parse(`X=1\n${line}\n`))).toBe('secretEnvFile /f/env: line 2: A has an empty value');
    });

    it.each(['gh_token=x', '1TOKEN=x', 'GH-TOKEN=x', 'GH TOKEN=x', '=x', 'A B=x', 'GH_TOKEN =x'])('refuses the bad name in %j', (line) => {
        expect(reasonOf(() => parse(`\n${line}`))).toBe('secretEnvFile /f/env: line 2 has an invalid variable name (use A-Z, 0-9 and _, not starting with a digit)');
    });

    it('refuses a line without = (a pasted bare token)', () => {
        expect(reasonOf(() => parse('# c\nghp_barepastedtoken'))).toBe('secretEnvFile /f/env: line 2 is not NAME=VALUE');
    });

    it('refuses a NUL in a value', () => {
        expect(reasonOf(() => parse('A=x\0y'))).toContain('line 1: A contains a NUL');
    });

    it('never echoes line content or values in any error', () => {
        const samples = [
            'ghp_zzqpastedtoken',
            'export TOKEN=zzqexportvalue',
            'bad name=zzqbadname',
            'lower=zzqlowervalue',
            'A=zzqdup\nA=zzqdup2',
            'A=zzqnul\0',
        ];
        for (const sample of samples) {
            expect(reasonOf(() => parse(sample))).not.toMatch(/zzq/);
        }
    });
});

describe('readSecretEnvFile / loadSecretEnv', () => {
    let dir: string;
    const uid = process.getuid?.();
    const make = (name: string, content: string | Buffer, mode = 0o600): string => {
        const path = join(dir, name);
        writeFileSync(path, content, { mode });
        chmodSync(path, mode); // umask
        return path;
    };

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'happy-secret-env-'));
    });
    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('returns the variables of a 0600 or 0400 file', () => {
        expect(readSecretEnvFile(make('ok', '# c\nGH_TOKEN=github_pat_dummy\nB="two"\n'))).toEqual({ GH_TOKEN: 'github_pat_dummy', B: 'two' });
        expect(readSecretEnvFile(make('ok400', 'A=tok', 0o400))).toEqual({ A: 'tok' });
    });

    it.each([0o640, 0o604, 0o644, 0o660, 0o666, 0o601])('refuses mode %s, names the file and says chmod 600', (mode) => {
        const path = make(`mode-${mode.toString(8)}`, 'GH_TOKEN=tok', mode);
        const reason = reasonOf(() => readSecretEnvFile(path));
        expect(reason).toContain(path);
        expect(reason).toContain(`chmod 600 ${path}`);
        expect(reason).not.toContain('tok\n');
    });

    it('refuses a file that does not exist', () => {
        const path = join(dir, 'missing');
        expect(reasonOf(() => readSecretEnvFile(path))).toBe(`secretEnvFile ${path} does not exist (create it with mode 600)`);
    });

    it('refuses a symbolic link and a directory', () => {
        const real = make('real', 'A=tok');
        const link = join(dir, 'link');
        symlinkSync(real, link);
        expect(reasonOf(() => readSecretEnvFile(link))).toContain('symbolic link');
        const sub = join(dir, 'subdir');
        mkdirSync(sub, { mode: 0o600 });
        expect(reasonOf(() => readSecretEnvFile(sub))).toContain('not a regular file');
    });

    it('refuses a file owned by someone else', () => {
        const path = make('owner', 'A=tok');
        expect(reasonOf(() => readSecretEnvFile(path, (uid ?? 0) + 1))).toContain('not owned by the current user');
    });

    it('refuses invalid UTF-8', () => {
        expect(reasonOf(() => readSecretEnvFile(make('latin1', Buffer.from([0x41, 0x3d, 0xff, 0xfe, 0x0a]))))).toContain('not valid UTF-8');
    });

    it('accepts exactly 64 KiB and refuses one byte more', () => {
        expect(MAX_SECRET_FILE_BYTES).toBe(64 * 1024);
        const fill = (bytes: number): string => `A=${'x'.repeat(bytes - 2)}`;
        expect(readSecretEnvFile(make('max', fill(MAX_SECRET_FILE_BYTES))).A.length).toBe(MAX_SECRET_FILE_BYTES - 2);
        expect(reasonOf(() => readSecretEnvFile(make('big', fill(MAX_SECRET_FILE_BYTES + 1))))).toContain('larger than 65536 bytes');
    });

    it('reports the line number of a malformed line in the file, with the file path', () => {
        const path = make('bad', 'A=1\n\nB=2\noops\n');
        const reason = reasonOf(() => readSecretEnvFile(path));
        expect(reason).toBe(`secretEnvFile ${path}: line 4 is not NAME=VALUE`);
    });

    it('expands ~ to the home directory', () => {
        expect(secretFilePath('~/.config/x', '/home/u')).toBe('/home/u/.config/x');
        expect(secretFilePath('/abs/x', '/home/u')).toBe('/abs/x');
    });

    it('loadSecretEnv reads the file now (every call), and {} when no file is configured', () => {
        const path = make('load', 'A_TOKEN=va\nB_TOKEN=vb\n');
        expect(loadSecretEnv({ secretEnvFile: path })).toEqual({ A_TOKEN: 'va', B_TOKEN: 'vb' });
        writeFileSync(path, 'A_TOKEN=rotated\nC_TOKEN=new\n');
        expect(loadSecretEnv({ secretEnvFile: path })).toEqual({ A_TOKEN: 'rotated', C_TOKEN: 'new' });
        expect(loadSecretEnv({})).toEqual({});
        expect(secretEnvNames({})).toEqual([]);
    });

    it('secretEnvNames returns the names sorted', () => {
        expect(secretEnvNames({ secretEnvFile: make('names', 'Z_ONE=1\nA_TWO=2\nM_THREE=3\n') })).toEqual(['A_TWO', 'M_THREE', 'Z_ONE']);
    });

    it('refuses a name that denyEnv also lists (exact or prefix), naming the variable and not the value', () => {
        const path = make('deny', 'GH_TOKEN=thevalue\n');
        const exact = reasonOf(() => loadSecretEnv({ secretEnvFile: path, denyEnv: ['GH_TOKEN'] }));
        expect(exact).toContain('GH_TOKEN is also in denyEnv');
        expect(exact).not.toContain('thevalue');
        expect(reasonOf(() => loadSecretEnv({ secretEnvFile: path, denyEnv: ['GH_*'] }))).toContain('GH_TOKEN is also in denyEnv');
        expect(loadSecretEnv({ secretEnvFile: path, denyEnv: ['OTHER'] })).toEqual({ GH_TOKEN: 'thevalue' });
    });
});

describe('injectSecretEnv', () => {
    it('adds the secret after the allowlist, overriding what is already there', () => {
        expect(injectSecretEnv({ PATH: '/bin', MY_TOKEN: 'from-explicit' }, { MY_TOKEN: 'secret' })).toEqual({ PATH: '/bin', MY_TOKEN: 'secret' });
    });

    it.each(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'])('%s also sets the gh extras', (name) => {
        expect(injectSecretEnv({ PATH: '/bin' }, { [name]: 's' })).toEqual({ PATH: '/bin', [name]: 's', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
        expect(secretEnvAddedNames([name])).toEqual([name, ...Object.keys(GH_ENV_EXTRAS)]);
    });

    it('sets no gh extras for other names, and changes nothing without secrets', () => {
        expect(injectSecretEnv({ PATH: '/bin' }, { NPM_TOKEN: 's' })).toEqual({ PATH: '/bin', NPM_TOKEN: 's' });
        expect(secretEnvAddedNames(['NPM_TOKEN'])).toEqual(['NPM_TOKEN']);
        const env = { PATH: '/bin' };
        expect(injectSecretEnv(env, {})).toBe(env);
    });
});

describe('deny entries for the secret file', () => {
    const mandatoryDeps = { env: {}, home: '/home/test', uid: 1000, procVersion: 'Linux', readdir: () => [] };

    it('adds ~/.config/happy-sandbox to the mandatory deny list', () => {
        expect(mandatoryDenyPaths(mandatoryDeps)).toContain('/home/test/.config/happy-sandbox');
    });

    it('denies nothing extra when no file is set', () => {
        expect(secretEnvDenyPaths(SandboxConfigSchema.parse({}))).toEqual([]);
    });

    it('always read-denies the file itself as a literal entry, once', () => {
        const config = SandboxConfigSchema.parse({ secretEnvFile: '/data/gh token*', denyReadPaths: ['/data/gh token*'] });
        expect(secretEnvDenyPaths(config)).toEqual(['/data/gh token*']);
        const denyRead = effectiveDenyRead(config, '/work', mandatoryDeps);
        expect(denyRead.filter((entry) => (typeof entry === 'string' ? entry : entry.path) === '/data/gh token*')).toEqual([{ path: '/data/gh token*', literal: true }]);
        expect(denyRead).toContainEqual({ path: '/home/test/.config/happy-sandbox', literal: true });
    });
});
