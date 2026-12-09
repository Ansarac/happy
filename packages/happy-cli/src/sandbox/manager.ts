import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { SandboxConfig } from '@/persistence';
import { buildSandboxRuntimeConfig } from './config';

export interface InitializedSandbox {
    /** The exact runtime config handed to the sandbox runtime. */
    runtimeConfig: SandboxRuntimeConfig;
    cleanup: () => Promise<void>;
}

/** True when the process-wide SandboxManager singleton already holds a config. */
export function isSandboxInitialized(): boolean {
    return SandboxManager.isSandboxingEnabled();
}

export async function initializeSandboxWithConfig(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
): Promise<InitializedSandbox> {
    const runtimeConfig = buildSandboxRuntimeConfig(sandboxConfig, sessionPath);
    try {
        await SandboxManager.initialize(runtimeConfig);
    } catch (error) {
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

export async function wrapCommand(command: string): Promise<string> {
    return SandboxManager.wrapWithSandbox(command);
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
