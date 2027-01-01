import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { SandboxConfig } from '@/persistence';
import { buildSandboxRuntimeConfig } from './config';

export interface InitializedSandbox {
    /** The exact runtime config handed to the sandbox runtime. */
    runtimeConfig: SandboxRuntimeConfig;
    cleanup: () => Promise<void>;
}

/**
 * Whether a sandbox started through this module is live. Tracked here because
 * SandboxManager.isSandboxingEnabled() stays true after reset() (the runtime
 * never clears its config), so it cannot tell a live sandbox from a finished one.
 */
let live = false;

export function isSandboxInitialized(): boolean {
    return live;
}

export async function initializeSandboxWithConfig(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
): Promise<InitializedSandbox> {
    const runtimeConfig = buildSandboxRuntimeConfig(sandboxConfig, sessionPath);
    live = true;
    try {
        await SandboxManager.initialize(runtimeConfig);
    } catch (error) {
        live = false;
        // A failed initialize can leave the singleton holding the config; clear it so nothing reuses it.
        try {
            await SandboxManager.reset();
        } catch {
            // best effort
        }
        throw error;
    }

    return {
        runtimeConfig,
        cleanup: async () => {
            live = false;
            await SandboxManager.reset();
        },
    };
}

export async function initializeSandbox(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
): Promise<() => Promise<void>> {
    const { cleanup } = await initializeSandboxWithConfig(sandboxConfig, sessionPath);
    return cleanup;
}

/** Glob entries the Linux runtime cannot enforce. Only meaningful after initialize. */
export function getLinuxGlobPatternWarnings(): string[] {
    return SandboxManager.getLinuxGlobPatternWarnings();
}

/** Unix sockets of the `socat` processes that lead from the Linux sandbox to this process's proxy. Only meaningful after initialize. */
export function getLinuxBridgeSockets(): string[] {
    const sockets = [SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()];
    return [...new Set(sockets.filter((socket) => socket !== undefined))];
}

/**
 * The inner shell is `sh`, not the runtime's default bash: a non-interactive
 * bash whose stdin is a socket (every node pipe is one) sources ~/.bashrc,
 * which would put whatever that exports back into the filtered environment.
 */
export async function wrapCommand(command: string): Promise<string> {
    return SandboxManager.wrapWithSandbox(command, 'sh');
}

export async function wrapForMcpTransport(
    command: string,
    args: string[],
): Promise<{ command: 'sh'; args: ['-c', string] }> {
    const wrappedCommand = await wrapCommand(`${command} ${args.join(' ')}`.trim());
    return {
        command: 'sh',
        args: ['-c', wrappedCommand],
    };
}
