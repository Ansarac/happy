/**
 * Environment allowlist for sandboxed commands: only variables approved here
 * (plus the user's `allowEnv`) reach a wrapped agent. Everything else, known
 * secret or not, is dropped before the command is wrapped.
 *
 * Entries are exact names, or prefixes written with a trailing `*`.
 * `denyEnv` from settings always wins over every allow entry.
 * Pure functions so they can be unit tested.
 */

/** Terminal, locale, toolchain and network plumbing every command needs. */
export const DEFAULT_ALLOWED_ENV: readonly string[] = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD',
    'TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION',
    'LANG', 'LANGUAGE', 'TZ', 'TMPDIR',
    'EDITOR', 'VISUAL', 'PAGER', 'LESS', 'NO_COLOR', 'FORCE_COLOR', 'CI',
    'LC_*',
    'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
    'NVM_DIR', 'NVM_BIN', 'NVM_INC',
    // Corporate proxy. The sandbox runtime overrides these itself when it routes the network through its own proxy.
    'http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'all_proxy',
];

/** Happy and pi-happy plumbing: ticket exchange, daemon loopback, logging. */
export const DEFAULT_ALLOWED_HAPPY_ENV: readonly string[] = [
    'HAPPY_SESSION_TICKET', 'HAPPY_DAEMON_PORT', 'HAPPY_SERVER_URL', 'HAPPY_HOME_DIR', 'HAPPY_STARTED_BY',
    'PI_HAPPY', 'PI_HAPPY_DEBUG', 'HAPPY_PI_LOG_DIR',
    // The Claude local launcher uses it to find the claude binary; it is a path.
    'HAPPY_CLAUDE_PATH',
    // Sandbox awareness (names and paths, no secrets): see awareness.ts.
    'HAPPY_SANDBOX', 'HAPPY_SANDBOX_INFO',
];

/** pi's documented non-secret configuration variables (deliberately no PI_* wildcard: PI_VOICE_TOKEN must not pass). */
export const DEFAULT_ALLOWED_PI_ENV: readonly string[] = [
    'PI_CODING_AGENT', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_PACKAGE_DIR',
    'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK', 'PI_MODEL', 'PI_PROVIDER', 'PI_REASONING_LEVEL', 'PI_CACHE_RETENTION',
    'PI_TRUE_COLOR', 'PI_HARDWARE_CURSOR', 'PI_HYPERLINKS', 'PI_IMAGE_PROTOCOL', 'PI_CLIPBOARD_OSC52',
    'PI_CLEAR_ON_SHRINK', 'PI_TUI_ESC_TIMEOUT', 'PI_CODEMODE_MAX_WORKERS',
];

/** Where the agents keep their own state; the directories are writable inside the sandbox. */
export const DEFAULT_ALLOWED_AGENT_HOME_ENV: readonly string[] = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'];

/**
 * LLM provider credentials. These ARE secrets, passed on purpose: the wrapped
 * agents cannot call their model without them (pi authenticates copilot via
 * COPILOT_TOKEN). Anything else secret stays out unless the user adds it to `allowEnv`.
 */
export const DEFAULT_ALLOWED_MODEL_CREDENTIALS: readonly string[] = [
    'COPILOT_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
];

type EnvLike = Readonly<Record<string, string | undefined>>;

interface EnvPolicyConfig {
    allowEnv?: readonly string[];
    denyEnv?: readonly string[];
}

interface Matcher {
    exact: Set<string>;
    prefixes: string[];
}

function toMatcher(entries: readonly string[]): Matcher {
    const exact = new Set<string>();
    const prefixes: string[] = [];
    for (const entry of entries) {
        if (entry.length === 0 || entry === '*') {
            // An empty entry means nothing, and a bare `*` would allow everything: ignore both.
            continue;
        }
        if (entry.endsWith('*')) {
            prefixes.push(entry.slice(0, -1));
        } else {
            exact.add(entry);
        }
    }
    return { exact, prefixes };
}

function matches(matcher: Matcher, name: string): boolean {
    return matcher.exact.has(name) || matcher.prefixes.some((prefix) => name.startsWith(prefix));
}

/** Allow entries in effect: built-ins, model credentials, then the user's `allowEnv`; names and `PREFIX*` patterns, deduped. */
export function effectiveAllowEnv(config: EnvPolicyConfig = {}): string[] {
    return [...new Set([
        ...DEFAULT_ALLOWED_ENV,
        ...DEFAULT_ALLOWED_HAPPY_ENV,
        ...DEFAULT_ALLOWED_PI_ENV,
        ...DEFAULT_ALLOWED_AGENT_HOME_ENV,
        ...DEFAULT_ALLOWED_MODEL_CREDENTIALS,
        ...(config.allowEnv ?? []).filter((entry) => entry.length > 0 && entry !== '*'),
    ])];
}

/** Deny entries in effect (names and `PREFIX*` patterns): only what the user set. */
export function effectiveDenyEnv(config: EnvPolicyConfig = {}): string[] {
    return [...new Set((config.denyEnv ?? []).filter((entry) => entry.length > 0))];
}

/** Whether `denyEnv` forbids `name`. */
export function isEnvNameDenied(name: string, config: EnvPolicyConfig = {}): boolean {
    return matches(toMatcher(effectiveDenyEnv(config)), name);
}

/** Whether `name` may reach the sandbox under this config: allowed and not denied. */
export function isEnvNameAllowed(name: string, config: EnvPolicyConfig = {}): boolean {
    return matches(toMatcher(effectiveAllowEnv(config)), name) && !matches(toMatcher(effectiveDenyEnv(config)), name);
}

/**
 * The environment a wrapped command gets: the allowed entries of `base`, plus
 * `explicit` (variables the caller itself chose to pass, e.g. `--claude-env`)
 * minus anything `denyEnv` names. Undefined values are dropped.
 */
export function filterSandboxEnv(
    base: EnvLike,
    config: EnvPolicyConfig = {},
    explicit: EnvLike = {},
): Record<string, string> {
    const allow = toMatcher(effectiveAllowEnv(config));
    const deny = toMatcher(effectiveDenyEnv(config));
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(base)) {
        if (value !== undefined && matches(allow, name) && !matches(deny, name)) {
            result[name] = value;
        }
    }
    for (const [name, value] of Object.entries(explicit)) {
        if (value !== undefined && !matches(deny, name)) {
            result[name] = value;
        }
    }
    return result;
}

/** Exact names the runtime should strip too (defence in depth for `denyEnv`); patterns cannot be expressed there. */
export function runtimeDenyEnvNames(config: EnvPolicyConfig = {}): string[] {
    return effectiveDenyEnv(config).filter((entry) => !entry.endsWith('*'));
}
