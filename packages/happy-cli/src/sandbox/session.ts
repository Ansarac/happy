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
import type { SandboxConfig } from '@/persistence';
import { initializeSandbox, wrapCommand } from './manager';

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
}

export interface SessionSandbox {
    enforced: EnforcedSandbox;
    /** Wrap a shell command string; the result must be run with a shell. */
    wrap(command: string): Promise<string>;
    cleanup(): Promise<void>;
}

/**
 * Throws SandboxUnavailableError when `config.enabled` and the sandbox cannot
 * be enforced for `agent` on this machine. Returns null when the sandbox is
 * disabled (or config is undefined). Never returns a non-enforcing sandbox.
 *
 * Cheap enough for the daemon to call as a preflight before spawning.
 */
export async function checkSessionSandbox(
    config: SandboxConfig | undefined,
    agent: SandboxAgent,
): Promise<void> {
    if (!config?.enabled) {
        return;
    }
    if (!SANDBOX_WRAPPABLE_AGENTS.has(agent)) {
        throw new SandboxUnavailableError(`the ${agent} launch path cannot be sandboxed yet`, agent);
    }
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
        throw new SandboxUnavailableError(`platform ${process.platform} is not supported`, agent);
    }
}

/**
 * Start the sandbox for one session rooted at `sessionPath`.
 * Returns null when the sandbox is disabled; throws SandboxUnavailableError
 * when enabled but not enforceable.
 */
export async function startSessionSandbox(
    config: SandboxConfig | undefined,
    sessionPath: string,
    agent: SandboxAgent,
): Promise<SessionSandbox | null> {
    if (!config?.enabled) {
        return null;
    }
    await checkSessionSandbox(config, agent);
    let cleanup: () => Promise<void>;
    try {
        cleanup = await initializeSandbox(config, sessionPath);
    } catch (error) {
        throw new SandboxUnavailableError(error instanceof Error ? error.message : String(error), agent);
    }
    return {
        enforced: {
            enforced: true,
            platform: process.platform === 'darwin' ? 'macos' : 'linux',
            networkMode: config.networkMode,
            denyRead: config.denyReadPaths,
            allowWrite: [],
            unixSocketsBlocked: process.platform === 'linux',
        },
        wrap: wrapCommand,
        cleanup,
    };
}
