/**
 * Does pi's model credential reach the sandbox?
 *
 * pi reads its provider setup from the agent directory (PI_CODING_AGENT_DIR or ~/.pi/agent):
 * models.json (`apiKey` and header values may be `$NAME` / `${NAME}` references, `$$` is a literal `$`,
 * a leading `!` is a shell command run at request time), settings.json (defaultProvider/defaultModel)
 * and auth.json (stored credentials; readable inside the sandbox). The variables a models.json value
 * names normally come from the user's shell profile, which the sandbox's env allowlist drops, so a
 * sandboxed pi comes up with "No API key found for the selected model".
 *
 * Everything here is pure (file reads are injected) and never prints or keeps a value: only variable
 * names. Malformed files are skipped, never thrown on.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SandboxConfig } from '@/persistence';
import { isEnvNameAllowed, isEnvNameDenied } from './envAllowlist';

type EnvLike = Readonly<Record<string, string | undefined>>;

/**
 * Providers pi knows built in, with the variables that authenticate them (any one of the names does)
 * when models.json gives the provider no `apiKey`. From pi's docs/providers.md; providers that need
 * more than a key (azure, bedrock, vertex, cloudflare, ...) are left out: nothing is claimed for them.
 */
export const PI_BUILTIN_PROVIDER_ENV: Readonly<Record<string, readonly string[]>> = {
    'anthropic': ['ANTHROPIC_API_KEY', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'],
    'ant-ling': ['ANT_LING_API_KEY'],
    'openai': ['OPENAI_API_KEY'],
    'deepseek': ['DEEPSEEK_API_KEY'],
    'nvidia': ['NVIDIA_API_KEY'],
    'google': ['GEMINI_API_KEY'],
    'github-copilot': ['COPILOT_GITHUB_TOKEN'],
    'mistral': ['MISTRAL_API_KEY'],
    'groq': ['GROQ_API_KEY'],
    'cerebras': ['CEREBRAS_API_KEY'],
    'xai': ['XAI_API_KEY'],
    'openrouter': ['OPENROUTER_API_KEY'],
    'vercel-ai-gateway': ['AI_GATEWAY_API_KEY'],
    'zai': ['ZAI_API_KEY'],
    'zai-coding-cn': ['ZAI_CODING_CN_API_KEY'],
    'opencode': ['OPENCODE_API_KEY'],
    'opencode-go': ['OPENCODE_API_KEY'],
    'typesafe': ['TYPESAFE_API_KEY'],
    'huggingface': ['HF_TOKEN'],
    'fireworks': ['FIREWORKS_API_KEY'],
    'together': ['TOGETHER_API_KEY'],
    'baseten': ['BASETEN_API_KEY'],
    'kimi-coding': ['KIMI_API_KEY'],
    'meta': ['META_API_KEY'],
    'minimax': ['MINIMAX_API_KEY'],
    'minimax-cn': ['MINIMAX_CN_API_KEY'],
    'moonshotai': ['MOONSHOT_API_KEY'],
    'moonshotai-cn': ['MOONSHOT_API_KEY'],
    'qwen-token-plan': ['QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'],
    'qwen-token-plan-cn': ['QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
    'qwen-token-plan-individual': ['QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY'],
    'qwen-token-plan-individual-cn': ['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY'],
    'xiaomi': ['XIAOMI_API_KEY'],
    'xiaomi-token-plan-cn': ['XIAOMI_TOKEN_PLAN_CN_API_KEY'],
    'xiaomi-token-plan-ams': ['XIAOMI_TOKEN_PLAN_AMS_API_KEY'],
    'xiaomi-token-plan-sgp': ['XIAOMI_TOKEN_PLAN_SGP_API_KEY'],
};

/** Where a variable name was found. */
export type PiCredentialSource = 'models.json apiKey' | 'models.json headers' | 'built-in provider';

export interface PiCredentialRequirement {
    /** Any one of these variables satisfies the requirement (several only for built-in providers). */
    names: string[];
    source: PiCredentialSource;
}

export interface PiProviderCredentials {
    provider: string;
    /** Variables the provider's credentials need. */
    requirements: PiCredentialRequirement[];
    /** Values that are `!command`s (apiKey / headers): they run inside the sandbox at request time and may fail there. */
    commands: Array<'apiKey' | 'headers'>;
    /** auth.json has an entry for the provider (readable inside the sandbox). */
    storedAuth: boolean;
}

export interface PiModelSetup {
    agentDir: string;
    /** Every provider named in models.json, auth.json or the built-in table, by id. */
    providers: Record<string, PiProviderCredentials>;
    defaultProvider?: string;
    defaultModel?: string;
    /** provider -> model ids (models.json), to resolve a bare model id to a provider. */
    modelIds: Record<string, string[]>;
}

/** Same as pi: `//` comments and trailing commas (string literals untouched), after a BOM. */
function stripJsonComments(input: string): string {
    return input
        .replace(/^\uFEFF/, '')
        .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ''))
        .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail?: string) => tail ?? (match[0] === '"' ? match : ''));
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | undefined {
    if (text === undefined) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(stripJsonComments(text));
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/**
 * The environment variable names a models.json value interpolates, in order, deduped; `command: true`
 * for a `!command`. Mirrors pi's parser: `$$` and `$!` are literals, `${NAME}` needs a valid name
 * and a closing brace, `$NAME` takes the longest name prefix.
 */
export function configValueRefs(value: string): { names: string[]; command: boolean } {
    if (value.startsWith('!')) {
        return { names: [], command: true };
    }
    const names: string[] = [];
    let index = 0;
    while (index < value.length) {
        const dollar = value.indexOf('$', index);
        if (dollar < 0) {
            break;
        }
        const next = value[dollar + 1];
        if (next === '$' || next === '!') {
            index = dollar + 2;
        } else if (next === '{') {
            const end = value.indexOf('}', dollar + 2);
            if (end < 0) {
                index = dollar + 1;
                continue;
            }
            const name = value.slice(dollar + 2, end);
            if (ENV_NAME.test(name) && !names.includes(name)) {
                names.push(name);
            }
            index = end + 1;
        } else {
            const match = value.slice(dollar + 1).match(ENV_NAME_PREFIX);
            if (match) {
                if (!names.includes(match[0])) {
                    names.push(match[0]);
                }
                index = dollar + 1 + match[0].length;
            } else {
                index = dollar + 1;
            }
        }
    }
    return { names, command: false };
}

/** `~` expanded; PI_CODING_AGENT_DIR wins over ~/.pi/agent. */
export function piAgentDir(env: EnvLike, home: string = homedir()): string {
    const configured = env.PI_CODING_AGENT_DIR;
    if (configured && configured.length > 0) {
        return configured.replace(/^~(?=\/|$)/, home);
    }
    return join(home, '.pi', 'agent');
}

/**
 * Reads the pi agent directory. Returns undefined when it has none of models.json, settings.json,
 * auth.json (nothing to check). Malformed files count as absent.
 */
export function readPiModelSetup(
    agentDir: string,
    readFile: (path: string) => string | undefined,
): PiModelSetup | undefined {
    const modelsText = readFile(join(agentDir, 'models.json'));
    const settingsText = readFile(join(agentDir, 'settings.json'));
    const authText = readFile(join(agentDir, 'auth.json'));
    if (modelsText === undefined && settingsText === undefined && authText === undefined) {
        return undefined;
    }
    const models = parseJsonObject(modelsText);
    const settings = parseJsonObject(settingsText);
    const auth = parseJsonObject(authText);
    const authProviders = new Set(Object.keys(auth ?? {}));

    // Prototype-less: provider ids come from user files.
    const providers: Record<string, PiProviderCredentials> = Object.create(null);
    const modelIds: Record<string, string[]> = Object.create(null);
    const configured = asObject(models?.providers) ?? {};
    for (const [provider, rawProvider] of Object.entries(configured)) {
        const entry = asObject(rawProvider);
        if (!entry) {
            continue;
        }
        const requirements: PiCredentialRequirement[] = [];
        const commands = new Set<'apiKey' | 'headers'>();
        const take = (raw: unknown, field: 'apiKey' | 'headers'): void => {
            if (typeof raw !== 'string') {
                return;
            }
            const refs = configValueRefs(raw);
            if (refs.command) {
                commands.add(field);
            }
            for (const name of refs.names) {
                const source: PiCredentialSource = field === 'apiKey' ? 'models.json apiKey' : 'models.json headers';
                if (!requirements.some((existing) => existing.names.length === 1 && existing.names[0] === name)) {
                    requirements.push({ names: [name], source });
                }
            }
        };
        take(entry.apiKey, 'apiKey');
        for (const value of Object.values(asObject(entry.headers) ?? {})) {
            take(value, 'headers');
        }
        const modelList = Array.isArray(entry.models) ? entry.models : [];
        modelIds[provider] = [];
        for (const rawModel of modelList) {
            const model = asObject(rawModel);
            if (model && typeof model.id === 'string') {
                modelIds[provider].push(model.id);
            }
        }
        // No apiKey in models.json: pi falls back to the provider's built-in variables.
        if (typeof entry.apiKey !== 'string' && Object.hasOwn(PI_BUILTIN_PROVIDER_ENV, provider)) {
            requirements.push({ names: [...PI_BUILTIN_PROVIDER_ENV[provider]!], source: 'built-in provider' });
        }
        providers[provider] = { provider, requirements, commands: [...commands], storedAuth: authProviders.has(provider) };
    }
    for (const [provider, names] of Object.entries(PI_BUILTIN_PROVIDER_ENV)) {
        if (!providers[provider]) {
            providers[provider] = {
                provider,
                requirements: [{ names: [...names], source: 'built-in provider' }],
                commands: [],
                storedAuth: authProviders.has(provider),
            };
        }
    }
    for (const provider of authProviders) {
        providers[provider] ??= { provider, requirements: [], commands: [], storedAuth: true };
    }

    const defaultProvider = typeof settings?.defaultProvider === 'string' && settings.defaultProvider ? settings.defaultProvider : undefined;
    const defaultModel = typeof settings?.defaultModel === 'string' && settings.defaultModel ? settings.defaultModel : undefined;
    return { agentDir, providers, defaultProvider, defaultModel, modelIds };
}

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/;

/**
 * The provider pi will use: the model chosen at spawn (`provider/id`, or a bare id that exactly one
 * models.json provider lists), else settings' defaultProvider (or the provider of defaultModel).
 * Undefined when it cannot be told: callers must not refuse then.
 */
export function resolvePiProvider(setup: PiModelSetup, chosenModel?: string): string | undefined {
    const fromModel = (model: string): string | undefined => {
        const id = model.replace(THINKING_SUFFIX, '');
        const slash = id.indexOf('/');
        if (slash > 0) {
            const prefix = id.slice(0, slash);
            if (setup.providers[prefix]) {
                return prefix;
            }
        }
        const owners = Object.entries(setup.modelIds).filter(([, ids]) => ids.includes(id)).map(([provider]) => provider);
        return owners.length === 1 ? owners[0] : undefined;
    };
    if (chosenModel !== undefined && chosenModel !== '') {
        return fromModel(chosenModel);
    }
    if (setup.defaultProvider) {
        return setup.defaultProvider;
    }
    return setup.defaultModel ? fromModel(setup.defaultModel) : undefined;
}

export interface PiCredentialAvailability {
    config: Pick<SandboxConfig, 'allowEnv' | 'denyEnv'>;
    /** The environment of the process that launches the sandbox (names with a non-empty value count). */
    env: EnvLike;
    /** Names defined by secretEnvFile. */
    secretNames: readonly string[];
}

export type PiNameStatus = 'available' | 'denied' | 'not-allowed' | 'not-set';

/** Whether `name` is in the sandboxed child's environment: secretEnvFile, or allowlisted and set in the launching env. */
export function piEnvNameStatus(name: string, availability: PiCredentialAvailability): PiNameStatus {
    if (availability.secretNames.includes(name)) {
        return 'available';
    }
    if (isEnvNameDenied(name, availability.config)) {
        return 'denied';
    }
    if (!isEnvNameAllowed(name, availability.config)) {
        return 'not-allowed';
    }
    return availability.env[name] ? 'available' : 'not-set';
}

export interface PiMissingCredential {
    provider: string;
    /** Any one of these would do (one name unless a built-in provider has alternatives). */
    names: string[];
    source: PiCredentialSource;
    /** Why the (first) name does not reach the sandbox. */
    status: Exclude<PiNameStatus, 'available'>;
}

export interface PiProviderReport {
    provider: string;
    missing: PiMissingCredential[];
    /** `!command` values: run inside the sandbox, may fail if they read denied files. */
    commands: Array<'apiKey' | 'headers'>;
}

/** What is missing for one provider. Empty `missing` when stored auth covers it or nothing is required. */
export function reportPiProvider(
    setup: PiModelSetup,
    provider: string,
    availability: PiCredentialAvailability,
): PiProviderReport {
    const entry = setup.providers[provider];
    const report: PiProviderReport = { provider, missing: [], commands: entry?.commands ?? [] };
    if (!entry || entry.storedAuth) {
        return report;
    }
    for (const requirement of entry.requirements) {
        const statuses = requirement.names.map((name) => piEnvNameStatus(name, availability));
        if (statuses.includes('available')) {
            continue;
        }
        report.missing.push({
            provider,
            names: requirement.names,
            source: requirement.source,
            status: statuses[0] as PiMissingCredential['status'],
        });
    }
    return report;
}

/** Reports for every provider that has something missing or a command (used by the selftest). */
export function reportAllPiProviders(setup: PiModelSetup, availability: PiCredentialAvailability): PiProviderReport[] {
    return Object.keys(setup.providers)
        .map((provider) => reportPiProvider(setup, provider, availability))
        .filter((report) => report.missing.length > 0 || report.commands.length > 0);
}

const SECRET_FILE_HINT = 'put it in the secretEnvFile (~/.config/happy-sandbox/env) or add it to allowEnv (and make sure the daemon\'s environment has it)';

function describeMissing(entry: PiMissingCredential): string {
    const names = entry.names.join(', ');
    const subject = entry.names.length > 1 ? `one of ${names}` : names;
    const origin = entry.source === 'built-in provider' ? 'built-in provider' : entry.source;
    switch (entry.status) {
        case 'denied':
            return `${subject} (${origin}), which denyEnv blocks: remove it from denyEnv, or put it in the secretEnvFile`;
        case 'not-set':
            return `${subject} (${origin}), which is allowed but not set in the environment pi is launched from: set it there (for the daemon: its environment), or put it in the secretEnvFile`;
        default:
            return `${subject} (${origin}), which does not reach the sandbox: ${SECRET_FILE_HINT}`;
    }
}

/** The refusal reason for a provider with missing credentials; undefined when none are missing. */
export function piMissingCredentialsReason(report: PiProviderReport): string | undefined {
    if (report.missing.length === 0) {
        return undefined;
    }
    return `pi's provider '${report.provider}' needs ${report.missing.map(describeMissing).join('; and ')}`;
}

/** The warning for `!command` values (never a refusal): they run inside the sandbox. */
export function piCommandWarning(report: PiProviderReport): string | undefined {
    if (report.commands.length === 0) {
        return undefined;
    }
    return `pi's provider '${report.provider}' gets its ${report.commands.join(' and ')} from a !command that runs inside the sandbox at request time; it fails there if it reads files the sandbox denies`;
}
