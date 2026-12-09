import { describe, expect, it } from 'vitest';
import {
    configValueRefs,
    piAgentDir,
    piCommandWarning,
    piEnvNameStatus,
    piMissingCredentialsReason,
    readPiModelSetup,
    reportAllPiProviders,
    reportPiProvider,
    resolvePiProvider,
} from './piModelCredentials';

const DIR = '/home/u/.pi/agent';

function files(map: Record<string, string>): (path: string) => string | undefined {
    return (path) => map[path.replace(`${DIR}/`, '')];
}

function setupOf(map: Record<string, string>) {
    const setup = readPiModelSetup(DIR, files(map));
    if (!setup) {
        throw new Error('no setup');
    }
    return setup;
}

const MODELS = JSON.stringify({
    providers: {
        pool: { apiKey: '$POOL_API_KEY', models: [{ id: 'claude-opus-5-5' }, { id: 'shared' }] },
        db: {
            apiKey: '${DATABRICKS_TOKEN}',
            headers: { 'x-a': 'literal', 'x-b': 'Bearer $EXTRA_HEADER_KEY', 'x-c': '$$NOT_A_VAR' },
            models: [{ id: 'shared' }],
        },
        local: { apiKey: 'ollama', models: [{ id: 'qwen' }] },
        cmd: { apiKey: '!pass show pool', headers: { h: '!echo hi' } },
        anthropic: { baseUrl: 'https://proxy.example.com/v1' },
    },
});

const avail = (overrides: Partial<Parameters<typeof piEnvNameStatus>[1]> = {}) => ({
    config: { allowEnv: [] as string[], denyEnv: [] as string[] },
    env: {} as Record<string, string | undefined>,
    secretNames: [] as string[],
    ...overrides,
});

describe('configValueRefs', () => {
    it('finds $NAME and ${NAME}, deduped, in order', () => {
        expect(configValueRefs('$A')).toEqual({ names: ['A'], command: false });
        expect(configValueRefs('${A}')).toEqual({ names: ['A'], command: false });
        expect(configValueRefs('Bearer $A-${B}:$A')).toEqual({ names: ['A', 'B'], command: false });
        expect(configValueRefs('$A_b9.x')).toEqual({ names: ['A_b9'], command: false });
    });

    it('treats $$ and $! as literals, and ignores literal values', () => {
        expect(configValueRefs('$$A')).toEqual({ names: [], command: false });
        expect(configValueRefs('$!A')).toEqual({ names: [], command: false });
        expect(configValueRefs('$$$A')).toEqual({ names: ['A'], command: false });
        expect(configValueRefs('sk-literal')).toEqual({ names: [], command: false });
        expect(configValueRefs('cost $5 ${not valid} ${unclosed $B')).toEqual({ names: ['B'], command: false });
    });

    it('marks a leading ! as a command and never scans it', () => {
        expect(configValueRefs('!pass show $X')).toEqual({ names: [], command: true });
    });
});

describe('piAgentDir', () => {
    it('prefers PI_CODING_AGENT_DIR (with ~), else ~/.pi/agent', () => {
        expect(piAgentDir({}, '/h')).toBe('/h/.pi/agent');
        expect(piAgentDir({ PI_CODING_AGENT_DIR: '~/x' }, '/h')).toBe('/h/x');
        expect(piAgentDir({ PI_CODING_AGENT_DIR: '/abs' }, '/h')).toBe('/abs');
    });
});

describe('readPiModelSetup', () => {
    it('returns undefined when the directory has no pi files', () => {
        expect(readPiModelSetup(DIR, () => undefined)).toBeUndefined();
    });

    it('collects names from apiKey and header values, commands, defaults', () => {
        const setup = setupOf({
            'models.json': MODELS,
            'settings.json': JSON.stringify({ defaultProvider: 'pool', defaultModel: 'claude-opus-5-5' }),
        });
        expect(setup.defaultProvider).toBe('pool');
        expect(setup.providers.pool!.requirements).toEqual([{ names: ['POOL_API_KEY'], source: 'models.json apiKey' }]);
        expect(setup.providers.db!.requirements).toEqual([
            { names: ['DATABRICKS_TOKEN'], source: 'models.json apiKey' },
            { names: ['EXTRA_HEADER_KEY'], source: 'models.json headers' },
        ]);
        expect(setup.providers.local!.requirements).toEqual([]);
        expect(setup.providers.cmd!.requirements).toEqual([]);
        expect(setup.providers.cmd!.commands).toEqual(['apiKey', 'headers']);
        // proxy-only override of a built-in provider keeps the built-in variables
        expect(setup.providers.anthropic!.requirements[0]!.names).toContain('ANTHROPIC_API_KEY');
    });

    it('is tolerant: comments, trailing commas, BOM; skips malformed files', () => {
        const jsonc = '\uFEFF{\n // c\n "providers": { "p": { "apiKey": "$K", // x\n "models": [{"id":"m",},], }, },\n}\n';
        expect(setupOf({ 'models.json': jsonc }).providers.p!.requirements[0]!.names).toEqual(['K']);

        const broken = setupOf({ 'models.json': '{ nope', 'settings.json': '[1]' });
        expect(broken.defaultProvider).toBeUndefined();
        expect(broken.providers.p).toBeUndefined();
        expect(() => setupOf({ 'models.json': '{"providers": 5}' })).not.toThrow();
        expect(() => setupOf({ 'models.json': '{"providers": {"p": 3, "q": {"models": "x", "headers": []}}}' })).not.toThrow();
    });

    it('survives hostile provider ids', () => {
        const setup = setupOf({ 'models.json': '{"providers": {"__proto__": {"apiKey": "$K"}, "constructor": {}}}' });
        expect(resolvePiProvider(setup, 'toString/x')).toBeUndefined();
    });

    it('marks providers with an auth.json entry (names only)', () => {
        const setup = setupOf({ 'models.json': MODELS, 'auth.json': JSON.stringify({ pool: { type: 'api_key', key: 'x' }, openai: { type: 'oauth' } }) });
        expect(setup.providers.pool!.storedAuth).toBe(true);
        expect(setup.providers.openai!.storedAuth).toBe(true);
        expect(setup.providers.db!.storedAuth).toBe(false);
    });
});

describe('resolvePiProvider', () => {
    const setup = setupOf({
        'models.json': MODELS,
        'settings.json': JSON.stringify({ defaultProvider: 'pool' }),
    });

    it('uses the spawn model over the default', () => {
        expect(resolvePiProvider(setup)).toBe('pool');
        expect(resolvePiProvider(setup, 'db/shared')).toBe('db');
        expect(resolvePiProvider(setup, 'db/shared:high')).toBe('db');
        expect(resolvePiProvider(setup, 'openrouter/anthropic/claude')).toBe('openrouter');
    });

    it('resolves a bare id only when exactly one provider lists it', () => {
        expect(resolvePiProvider(setup, 'qwen')).toBe('local');
        expect(resolvePiProvider(setup, 'shared')).toBeUndefined();
        expect(resolvePiProvider(setup, 'unknown-model')).toBeUndefined();
        expect(resolvePiProvider(setup, 'mystery/model')).toBeUndefined();
    });

    it('falls back to the provider of defaultModel, else undefined', () => {
        expect(resolvePiProvider(setupOf({ 'models.json': MODELS, 'settings.json': '{"defaultModel":"qwen"}' }))).toBe('local');
        expect(resolvePiProvider(setupOf({ 'models.json': MODELS }))).toBeUndefined();
    });
});

describe('availability', () => {
    it('is available when allowlisted and set in the launching env', () => {
        const a = avail({ config: { allowEnv: ['POOL_API_KEY'], denyEnv: [] }, env: { POOL_API_KEY: 'v' } });
        expect(piEnvNameStatus('POOL_API_KEY', a)).toBe('available');
    });

    it('distinguishes not allowlisted, allowed but unset/empty, and denied', () => {
        expect(piEnvNameStatus('POOL_API_KEY', avail({ env: { POOL_API_KEY: 'v' } }))).toBe('not-allowed');
        expect(piEnvNameStatus('POOL_API_KEY', avail({ config: { allowEnv: ['POOL_*'], denyEnv: [] } }))).toBe('not-set');
        expect(piEnvNameStatus('POOL_API_KEY', avail({ config: { allowEnv: ['POOL_*'], denyEnv: [] }, env: { POOL_API_KEY: '' } }))).toBe('not-set');
        expect(piEnvNameStatus('POOL_API_KEY', avail({ config: { allowEnv: ['POOL_API_KEY'], denyEnv: ['POOL_API_KEY'] }, env: { POOL_API_KEY: 'v' } }))).toBe('denied');
    });

    it('counts secretEnvFile names even when the env lacks them', () => {
        expect(piEnvNameStatus('POOL_API_KEY', avail({ secretNames: ['POOL_API_KEY'] }))).toBe('available');
    });

    it('treats the default allowlist as allowed (ANTHROPIC_API_KEY set)', () => {
        expect(piEnvNameStatus('ANTHROPIC_API_KEY', avail({ env: { ANTHROPIC_API_KEY: 'v' } }))).toBe('available');
    });
});

describe('reports', () => {
    const setup = setupOf({
        'models.json': MODELS,
        'settings.json': JSON.stringify({ defaultProvider: 'pool' }),
        'auth.json': JSON.stringify({ openai: { type: 'api_key', key: 'x' } }),
    });

    it('lists the missing names and builds the refusal reason (names only)', () => {
        const report = reportPiProvider(setup, 'pool', avail({ env: { POOL_API_KEY: 'topsecret' } }));
        expect(report.missing).toEqual([{ provider: 'pool', names: ['POOL_API_KEY'], source: 'models.json apiKey', status: 'not-allowed' }]);
        const reason = piMissingCredentialsReason(report)!;
        expect(reason).toContain("pi's provider 'pool' needs POOL_API_KEY (models.json apiKey)");
        expect(reason).toContain('secretEnvFile');
        expect(reason).toContain('allowEnv');
        expect(reason).not.toContain('topsecret');
    });

    it('is empty when everything reaches the sandbox, or stored auth exists', () => {
        expect(reportPiProvider(setup, 'pool', avail({ secretNames: ['POOL_API_KEY'] })).missing).toEqual([]);
        expect(reportPiProvider(setup, 'openai', avail()).missing).toEqual([]);
        expect(reportPiProvider(setup, 'local', avail()).missing).toEqual([]);
        expect(piMissingCredentialsReason(reportPiProvider(setup, 'local', avail()))).toBeUndefined();
    });

    it('built-in providers need one of their variables unless stored auth exists', () => {
        const report = reportPiProvider(setup, 'anthropic', avail());
        expect(report.missing[0]!.names).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']);
        expect(piMissingCredentialsReason(report)).toContain('one of ANTHROPIC_API_KEY');
        expect(reportPiProvider(setup, 'anthropic', avail({ env: { ANTHROPIC_API_KEY: 'v' } })).missing).toEqual([]);
        expect(reportPiProvider(setup, 'groq', avail()).missing[0]!.names).toEqual(['GROQ_API_KEY']);
    });

    it('explains denyEnv and allowed-but-unset differently', () => {
        const denied = reportPiProvider(setup, 'pool', avail({ config: { allowEnv: ['POOL_API_KEY'], denyEnv: ['POOL_API_KEY'] } }));
        expect(piMissingCredentialsReason(denied)).toContain('denyEnv blocks');
        const unset = reportPiProvider(setup, 'pool', avail({ config: { allowEnv: ['POOL_API_KEY'], denyEnv: [] } }));
        expect(piMissingCredentialsReason(unset)).toContain('allowed but not set');
    });

    it('warns about !command values without missing names', () => {
        const report = reportPiProvider(setup, 'cmd', avail());
        expect(report.missing).toEqual([]);
        expect(piCommandWarning(report)).toContain("'cmd'");
        expect(piCommandWarning(report)).toContain('inside the sandbox');
        expect(piCommandWarning(reportPiProvider(setup, 'pool', avail()))).toBeUndefined();
    });

    it('reportAllPiProviders returns only providers with something to say', () => {
        const ids = reportAllPiProviders(setup, avail()).map((report) => report.provider);
        expect(ids).toContain('pool');
        expect(ids).toContain('db');
        expect(ids).toContain('cmd');
        expect(ids).not.toContain('local');
        expect(ids).not.toContain('openai');
    });
});
