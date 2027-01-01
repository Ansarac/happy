/**
 * Session sandbox contract (fail-closed).
 *
 * Every agent launch path goes through this module. When the sandbox is
 * enabled in settings and it cannot be enforced for the given agent, the
 * launch must be refused with SandboxUnavailableError; it never falls back
 * to running unsandboxed.
 *
 * This file is the shared contract between the sandbox core (runtime,
 * config, checks), the agent launch paths and the pi spawn path. Keep the
 * exported names and shapes stable; implementations may change.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SandboxManager, getWslVersion } from '@anthropic-ai/sandbox-runtime';
import type { SandboxConfig } from '@/persistence';
import { buildSandboxInfo, sandboxEnvVars, type SandboxInfo } from './awareness';
import { entryPath } from './config';
import { piAgentDir, piMissingCredentialsReason, readPiModelSetup, reportPiProvider, resolvePiProvider } from './piModelCredentials';
import { effectiveAllowEnv, filterSandboxEnv } from './envAllowlist';
import { SecretEnvError, injectSecretEnv, loadSecretEnv } from './secretEnv';
import {
    getLinuxBridgeSockets,
    getLinuxGlobPatternWarnings,
    initializeSandboxWithConfig,
    isSandboxInitialized,
    wrapCommand,
    type InitializedSandbox,
} from './manager';
import { MOUNT_POINT_STATE_DIR_NAME, startMountLitterTracker, type MountLitterTracker } from './mountLitter';

/** Launch paths that may ask for a sandbox. */
export type SandboxAgent =
    | 'claude-local'
    | 'claude-remote'
    | 'codex'
    | 'gemini'
    | 'acp'
    | 'agy'
    | 'pi'
    | 'exec';

export const SANDBOX_AGENTS: readonly SandboxAgent[] = [
    'claude-local',
    'claude-remote',
    'codex',
    'gemini',
    'acp',
    'agy',
    'pi',
    'exec',
];

/** Agents whose whole process can be wrapped today. Others are refused when the sandbox is enabled. */
export const SANDBOX_WRAPPABLE_AGENTS: ReadonlySet<SandboxAgent> = new Set<SandboxAgent>([
    'claude-local',
    'codex',
    'pi',
    'exec',
]);

export class SandboxUnavailableError extends Error {
    readonly code = 'SANDBOX_UNAVAILABLE' as const;
    constructor(
        /** Human-readable reason, shown on the phone and in the terminal, e.g. "socat not installed: sudo apt install socat". */
        readonly reason: string,
        readonly agent?: SandboxAgent,
    ) {
        super(`Sandbox is enabled but cannot be enforced${agent ? ` for ${agent}` : ''}: ${reason}`);
        this.name = 'SandboxUnavailableError';
    }
}

/** What was actually enforced. Goes into session metadata (`sandbox`), never the raw config. */
export interface EnforcedSandbox {
    enforced: true;
    platform: 'linux' | 'macos';
    networkMode: SandboxConfig['networkMode'];
    denyRead: string[];
    allowWrite: string[];
    unixSocketsBlocked: boolean;
    /** Effective environment allowlist (names, `PREFIX*` patterns): the only variables passed in. Never values. */
    allowEnv?: string[];
    /** Names (sorted) of the variables defined by `secretEnvFile` when the session started (never values, never paths). */
    secretEnv: string[];
}

export interface SessionSandbox {
    enforced: EnforcedSandbox;
    /** What the sandboxed agent is told about its sandbox (also in its environment as HAPPY_SANDBOX_INFO). */
    info: SandboxInfo;
    /** Wrap a shell command string; the result must be run with a shell. */
    wrap(command: string): Promise<string>;
    /**
     * Environment for the wrapped command: only allowlisted variables of `base` (default process.env),
     * plus `explicit` (variables the caller chose to pass, e.g. --claude-env; `denyEnv` still wins).
     * Always spawn wrapped commands with this: the wrapped command inherits exactly this environment.
     * It always carries HAPPY_SANDBOX=1 and HAPPY_SANDBOX_INFO (see awareness.ts).
     * On Linux it also points git inside the sandbox at an excludes file that hides the runtime's
     * mount points (core.excludesFile via GIT_CONFIG_*, appended to any GIT_CONFIG_* already there).
     */
    env(
        base?: Readonly<Record<string, string | undefined>>,
        explicit?: Readonly<Record<string, string | undefined>>,
    ): Record<string, string>;
    cleanup(): Promise<void>;
}

/** Host facts the preflight depends on; injectable for tests. */
export interface SandboxCheckDeps {
    platform: NodeJS.Platform;
    /** WSL major version ('1', '2', ...) or undefined when not WSL. */
    wslVersion: () => string | undefined;
    /** Result of SandboxManager.checkDependencies(). */
    checkDependencies: () => { errors: string[]; warnings: string[] };
    /** File contents or undefined when unreadable/missing. */
    readFile: (path: string) => string | undefined;
    /** The environment of the launching process (default process.env); only names are looked at. */
    env?: Readonly<Record<string, string | undefined>>;
}

/** What the caller knows about the launch beyond the agent. */
export interface SandboxLaunchHints {
    /** pi: the model chosen at spawn (`--model`), e.g. `pool/claude-opus-5-5`; it decides which provider's credentials matter. */
    piModel?: string;
}

function defaultCheckDeps(): SandboxCheckDeps {
    return {
        platform: process.platform,
        wslVersion: getWslVersion,
        checkDependencies: () => SandboxManager.checkDependencies(),
        readFile: (path) => {
            try {
                return readFileSync(path, 'utf8');
            } catch {
                return undefined;
            }
        },
    };
}

const INSTALL_HINTS: ReadonlyArray<[RegExp, string]> = [
    [/socat/i, 'sudo apt install socat'],
    [/bubblewrap|bwrap/i, 'sudo apt install bubblewrap'],
    [/ripgrep/i, 'sudo apt install ripgrep'],
];

function describeDependencyError(error: string): string {
    if (!/not (installed|found)|not executable/i.test(error)) {
        return error;
    }
    const hint = INSTALL_HINTS.find(([pattern]) => pattern.test(error));
    return hint ? `${error}: ${hint[1]}` : error;
}

const GLOB_CHARS = /[*?[\]]/;

/** Write paths cannot be globs on Linux; the runtime would skip them and the entry would silently not apply. */
function writeGlobEntries(config: SandboxConfig): string[] {
    const entries = [
        ...config.customWritePaths,
        ...config.extraWritePaths,
        ...config.denyWritePaths,
        ...(config.workspaceRoot ? [config.workspaceRoot] : []),
    ];
    return entries.filter((entry) => GLOB_CHARS.test(entry.replace(/\/\*\*$/, '')));
}

/**
 * Throws SandboxUnavailableError when `config.enabled` and the sandbox cannot
 * be enforced for `agent` on this machine. Returns when the sandbox is
 * disabled (or config is undefined). Never accepts a non-enforcing sandbox.
 *
 * Cheap enough for the daemon to call as a preflight before spawning.
 */
export async function checkSessionSandbox(
    config: SandboxConfig | undefined,
    agent: SandboxAgent,
    deps: SandboxCheckDeps = defaultCheckDeps(),
    launch: SandboxLaunchHints = {},
): Promise<void> {
    if (!config?.enabled) {
        return;
    }
    const fail = (reason: string): never => {
        throw new SandboxUnavailableError(reason, agent);
    };

    if (config.invalidReason) {
        fail(`${config.invalidReason} - fix it, or run \`happy sandbox disable\``);
    }

    if (!SANDBOX_WRAPPABLE_AGENTS.has(agent)) {
        fail(`the ${agent} launch path cannot be sandboxed yet`);
    }
    // blocked and custom both run with --unshare-net: 127.0.0.1 (the daemon) and the model provider are unreachable.
    if (agent === 'pi' && config.networkMode !== 'allowed') {
        fail(`pi needs networkMode 'allowed' (it reaches the Happy daemon on 127.0.0.1 and its model provider); networkMode is '${config.networkMode}'`);
    }
    if (deps.platform !== 'linux' && deps.platform !== 'darwin') {
        fail(`platform ${deps.platform} is not supported`);
    }

    if (deps.platform === 'linux') {
        if (deps.wslVersion() === '1') {
            fail('WSL1 is not supported (no user namespaces): upgrade the distribution to WSL2 with `wsl --set-version <distro> 2`');
        }
    }

    const dependencies = deps.checkDependencies();
    if (dependencies.errors.length > 0) {
        fail(dependencies.errors.map(describeDependencyError).join('; '));
    }

    if (deps.platform === 'linux') {
        const seccomp = dependencies.warnings.find((warning) => /seccomp/i.test(warning));
        if (seccomp) {
            fail(`${seccomp}; AF_UNIX sockets (docker.sock, ssh-agent) would not be blocked. Install a Happy build that bundles the apply-seccomp helper for this architecture`);
        }
        const oldBwrap = dependencies.warnings.find((warning) => /older than/i.test(warning));
        if (oldBwrap) {
            fail(`bubblewrap is too old (need >= 0.5): ${oldBwrap}. Upgrade with: sudo apt install bubblewrap`);
        }

        const ptraceScope = deps.readFile('/proc/sys/kernel/yama/ptrace_scope')?.trim();
        if (ptraceScope === undefined || ptraceScope === '' || ptraceScope === '0') {
            fail(`kernel.yama.ptrace_scope is ${ptraceScope || 'missing'}: sandboxed code could ptrace unsandboxed processes of the same user. Fix: sudo sysctl -w kernel.yama.ptrace_scope=1`);
        }

        const globs = writeGlobEntries(config);
        if (globs.length > 0) {
            fail(`write path entries with glob characters are not supported on Linux and would not be enforced: ${globs.join(', ')}`);
        }
    }

    // Last: validates the secret file (mode, owner, size, presence, format, denyEnv). The values are dropped here; the
    // daemon never keeps them, and the launching process reads them again for the child's env.
    const secrets = readSecrets(config, agent);

    if (agent === 'pi') {
        const reason = piCredentialsRefusal(config, Object.keys(secrets), deps, launch.piModel);
        if (reason) {
            fail(reason);
        }
    }
}

/**
 * Refusal reason when the provider pi will use needs variables that do not reach the sandbox (see
 * piModelCredentials.ts); undefined when they do, or the provider cannot be determined. Never throws.
 */
function piCredentialsRefusal(
    config: SandboxConfig,
    secretNames: readonly string[],
    deps: SandboxCheckDeps,
    piModel: string | undefined,
): string | undefined {
    try {
        const env = deps.env ?? process.env;
        const setup = readPiModelSetup(piAgentDir(env), deps.readFile);
        const provider = setup ? resolvePiProvider(setup, piModel) : undefined;
        if (!setup || !provider) {
            return undefined;
        }
        return piMissingCredentialsReason(reportPiProvider(setup, provider, { config, env, secretNames }));
    } catch {
        return undefined;
    }
}

/** Reads the secret file now (refusing the launch on any problem); it is re-read per spawn so an edited or rotated value is picked up. */
function readSecrets(config: SandboxConfig, agent?: SandboxAgent): Record<string, string> {
    try {
        return loadSecretEnv(config);
    } catch (error) {
        if (error instanceof SecretEnvError) {
            throw new SandboxUnavailableError(error.message, agent);
        }
        throw error;
    }
}

interface ActiveSession {
    key: string;
    sessionPath: string;
    refs: number;
    ready: Promise<InitializedSandbox>;
    /** Mount points the runtime places in the workspace: hidden from git, swept after a kill. */
    litter: MountLitterTracker;
}

/** SandboxManager is a process-wide singleton: at most one sandbox config is live per process. */
let activeSession: ActiveSession | undefined;

function sessionKey(config: SandboxConfig, sessionPath: string): string {
    return JSON.stringify([sessionPath, config]);
}

function buildSessionSandbox(
    config: SandboxConfig,
    initialized: InitializedSandbox,
    release: () => Promise<void>,
    litter: MountLitterTracker,
    sessionPath: string,
): SessionSandbox {
    const filesystem = initialized.runtimeConfig.filesystem;
    let released = false;
    // The names are only known by reading the file (startSessionSandbox just validated it). A later edit changes
    // what env() injects, not these startup names.
    const secretNames = Object.keys(readSecrets(config)).sort();
    const enforced: EnforcedSandbox = {
        enforced: true,
        platform: process.platform === 'darwin' ? 'macos' : 'linux',
        networkMode: config.networkMode,
        denyRead: (filesystem?.denyRead ?? []).map(entryPath),
        allowWrite: (filesystem?.allowWrite ?? []).map(entryPath),
        unixSocketsBlocked: process.platform === 'linux',
        allowEnv: effectiveAllowEnv(config),
        secretEnv: secretNames,
    };
    const info = buildSandboxInfo(enforced, config, sessionPath);
    return {
        enforced,
        info,
        wrap: async (command) => {
            const wrapped = await wrapCommand(command);
            litter.noteWrapped(wrapped);
            return wrapped;
        },
        env: (base = process.env, explicit = {}) => ({
            ...litter.withGitEnv(injectSecretEnv(filterSandboxEnv(base, config, explicit), readSecrets(config))),
            ...sandboxEnvVars(info),
        }),
        cleanup: async () => {
            if (released) {
                return;
            }
            released = true;
            await release();
        },
    };
}

/**
 * Start the sandbox for one session rooted at `sessionPath`.
 * Returns null when the sandbox is disabled; throws SandboxUnavailableError
 * when enabled but not enforceable. Refuses when this process already holds a
 * sandbox for a different session or config (the runtime is a singleton);
 * the same session and config is shared and reference counted.
 */
export async function startSessionSandbox(
    config: SandboxConfig | undefined,
    sessionPath: string,
    agent: SandboxAgent,
    launch: SandboxLaunchHints = {},
): Promise<SessionSandbox | null> {
    if (!config?.enabled) {
        return null;
    }
    await checkSessionSandbox(config, agent, defaultCheckDeps(), launch);
    // Before the synchronous check-and-claim of `activeSession` below. Imported here, not at the top:
    // the configuration singleton creates the Happy home when it loads.
    const { configuration } = await import('@/configuration');

    const key = sessionKey(config, sessionPath);
    if (activeSession) {
        if (activeSession.key !== key) {
            throw new SandboxUnavailableError(
                `a sandbox for ${activeSession.sessionPath} is already running in this process; one process can sandbox only one session (start another process for ${sessionPath})`,
                agent,
            );
        }
        const shared = activeSession;
        shared.refs += 1;
        let initialized: InitializedSandbox;
        try {
            initialized = await shared.ready;
        } catch (error) {
            throw toUnavailable(error, agent);
        }
        return buildSessionSandbox(config, initialized, () => releaseSession(shared), shared.litter, sessionPath);
    }
    if (isSandboxInitialized()) {
        throw new SandboxUnavailableError(
            'the sandbox runtime was already initialized in this process outside a session; refusing to reuse its configuration',
            agent,
        );
    }

    const session: ActiveSession = {
        key,
        sessionPath,
        refs: 1,
        ready: undefined as unknown as Promise<InitializedSandbox>,
        // Also sweeps what an earlier, killed sandbox left in the workspace.
        litter: startMountLitterTracker(sessionPath, { stateDir: join(configuration.happyHomeDir, MOUNT_POINT_STATE_DIR_NAME) }),
    };
    session.ready = initializeAndVerify(config, sessionPath);
    activeSession = session;

    let initialized: InitializedSandbox;
    try {
        initialized = await session.ready;
    } catch (error) {
        if (activeSession === session) {
            activeSession = undefined;
        }
        session.litter.finish();
        throw toUnavailable(error, agent);
    }
    session.litter.noteBridge(getLinuxBridgeSockets());
    return buildSessionSandbox(config, initialized, () => releaseSession(session), session.litter, sessionPath);
}

async function initializeAndVerify(config: SandboxConfig, sessionPath: string): Promise<InitializedSandbox> {
    const initialized = await initializeSandboxWithConfig(config, sessionPath);
    if (process.platform === 'linux') {
        const warnings = getLinuxGlobPatternWarnings();
        if (warnings.length > 0) {
            await initialized.cleanup();
            throw new SandboxUnavailableError(
                `sandbox path entries would not be enforced (glob patterns are unsupported there): ${warnings.join(', ')}`,
            );
        }
    }
    return initialized;
}

async function releaseSession(session: ActiveSession): Promise<void> {
    session.refs -= 1;
    if (session.refs > 0) {
        return;
    }
    if (activeSession === session) {
        activeSession = undefined;
    }
    const initialized = await session.ready.catch(() => undefined);
    try {
        await initialized?.cleanup();
    } finally {
        // After the runtime removed its mount points: drop what it missed and the records.
        session.litter.finish();
    }
}

function toUnavailable(error: unknown, agent: SandboxAgent): SandboxUnavailableError {
    if (error instanceof SandboxUnavailableError) {
        return new SandboxUnavailableError(error.reason, agent);
    }
    return new SandboxUnavailableError(error instanceof Error ? error.message : String(error), agent);
}

/** Test seam: forget the process-wide session without touching the runtime. */
export function resetSessionSandboxStateForTests(): void {
    activeSession = undefined;
}
