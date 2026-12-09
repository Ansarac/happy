import { describe, expect, it } from 'vitest';
import {
    DEFAULT_ALLOWED_ENV,
    DEFAULT_ALLOWED_HAPPY_ENV,
    DEFAULT_ALLOWED_MODEL_CREDENTIALS,
    DEFAULT_ALLOWED_PI_ENV,
    effectiveAllowEnv,
    filterSandboxEnv,
    isEnvNameAllowed,
    isEnvNameDenied,
    runtimeDenyEnvNames,
} from './envAllowlist';

describe('filterSandboxEnv', () => {
    it('keeps allowlisted names and drops everything else, known secrets included', () => {
        const env = {
            PATH: '/usr/bin', HOME: '/home/a', LANG: 'C', LC_ALL: 'C', LC_TIME: 'C',
            HTTPS_PROXY: 'http://p', no_proxy: 'x', NODE_EXTRA_CA_CERTS: '/ca', NVM_DIR: '/nvm',
            HAPPY_SESSION_TICKET: 't', HAPPY_DAEMON_PORT: '1', PI_HAPPY: '1', PI_CODING_AGENT_DIR: '/pi',
            HAPPY_SANDBOX: '1', HAPPY_SANDBOX_INFO: '{}',
            CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x',
            COPILOT_TOKEN: 'c', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o',
            DATABRICKS_TOKEN: 'd', PI_VOICE_TOKEN: 'v', GITHUB_TOKEN: 'g', SSH_AUTH_SOCK: '/s', KRB5CCNAME: '/k',
            AWS_SECRET_ACCESS_KEY: 'k', RANDOM_THING: '1', LCX: 'not a LC_ prefix',
        };
        expect(Object.keys(filterSandboxEnv(env)).sort()).toEqual([
            'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_TOKEN', 'HAPPY_DAEMON_PORT',
            'HAPPY_SANDBOX', 'HAPPY_SANDBOX_INFO', 'HAPPY_SESSION_TICKET', 'HOME', 'HTTPS_PROXY', 'LANG', 'LC_ALL', 'LC_TIME', 'NODE_EXTRA_CA_CERTS',
            'NVM_DIR', 'OPENAI_API_KEY', 'PATH', 'PI_CODING_AGENT_DIR', 'PI_HAPPY', 'no_proxy',
        ]);
    });

    it('has no PI_* wildcard', () => {
        expect(filterSandboxEnv({ PI_VOICE_TOKEN: 'v', PI_ANYTHING: '1', PI_MODEL: 'm' })).toEqual({ PI_MODEL: 'm' });
    });

    it('adds allowEnv exact names and trailing-* prefixes', () => {
        const env = { MY_TOOL: '1', MY_PREFIX_A: '2', MY_PREFIX_B: '3', OTHER: '4' };
        expect(filterSandboxEnv(env, { allowEnv: ['MY_TOOL', 'MY_PREFIX_*'] })).toEqual({ MY_TOOL: '1', MY_PREFIX_A: '2', MY_PREFIX_B: '3' });
    });

    it('ignores empty and bare * entries instead of allowing everything', () => {
        expect(filterSandboxEnv({ OTHER: '1' }, { allowEnv: ['', '*'] })).toEqual({});
    });

    it('denyEnv wins over built-in and user allow entries, exact and prefix', () => {
        const env = { COPILOT_TOKEN: 'c', MY_TOOL: '1', LC_ALL: 'C', PATH: '/bin' };
        expect(filterSandboxEnv(env, { allowEnv: ['MY_TOOL'], denyEnv: ['COPILOT_TOKEN', 'MY_TOOL', 'LC_*'] })).toEqual({ PATH: '/bin' });
    });

    it('passes explicit variables through except denied ones, and drops undefined values', () => {
        expect(filterSandboxEnv({ PATH: '/bin', HOME: undefined }, { denyEnv: ['NO'] }, { CHOSEN: '1', NO: '2', NONE: undefined }))
            .toEqual({ PATH: '/bin', CHOSEN: '1' });
    });
});

describe('effective allowlist', () => {
    it('lists the model credentials separately and deliberately', () => {
        expect([...DEFAULT_ALLOWED_MODEL_CREDENTIALS]).toEqual(['COPILOT_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
        for (const name of DEFAULT_ALLOWED_MODEL_CREDENTIALS) {
            expect(DEFAULT_ALLOWED_ENV).not.toContain(name);
        }
        expect(effectiveAllowEnv()).toEqual(expect.arrayContaining(DEFAULT_ALLOWED_MODEL_CREDENTIALS as string[]));
    });

    it('contains the happy and pi plumbing and no wildcard beyond LC_*', () => {
        const names = effectiveAllowEnv({ allowEnv: ['X_*'] });
        expect(names).toEqual(expect.arrayContaining([...DEFAULT_ALLOWED_HAPPY_ENV, ...DEFAULT_ALLOWED_PI_ENV]));
        expect(names.filter((name) => name.endsWith('*')).sort()).toEqual(['LC_*', 'X_*']);
        expect(new Set(names).size).toBe(names.length);
    });

    it('isEnvNameAllowed agrees with the filter', () => {
        expect(isEnvNameAllowed('LC_MESSAGES')).toBe(true);
        expect(isEnvNameAllowed('GITHUB_TOKEN')).toBe(false);
        expect(isEnvNameAllowed('GITHUB_TOKEN', { allowEnv: ['GITHUB_TOKEN'] })).toBe(true);
        expect(isEnvNameAllowed('GITHUB_TOKEN', { allowEnv: ['GITHUB_TOKEN'], denyEnv: ['GITHUB_*'] })).toBe(false);
    });

    it('hands the runtime exact deny names only', () => {
        expect(runtimeDenyEnvNames({ denyEnv: ['A', 'B_*', ''] })).toEqual(['A']);
    });
});

describe('isEnvNameDenied', () => {
    it('matches denyEnv names and prefixes only', () => {
        expect(isEnvNameDenied('GH_TOKEN', { denyEnv: ['GH_TOKEN'] })).toBe(true);
        expect(isEnvNameDenied('GH_TOKEN', { denyEnv: ['GH_*'] })).toBe(true);
        expect(isEnvNameDenied('GH_TOKEN', { denyEnv: ['GITHUB_TOKEN'] })).toBe(false);
        expect(isEnvNameDenied('GH_TOKEN', {})).toBe(false);
    });
});
