import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { FilesystemPathEntry, SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { SandboxConfig } from '@/persistence';
import { runtimeDenyEnvNames } from './envAllowlist';
import { mandatoryDenyPaths, type MandatoryDenyDeps } from './mandatoryDeny';
import { secretEnvDenyPaths } from './secretEnv';
import { linkedWorktreeGitAccess } from './gitWorktree';

function expandPath(pathValue: string, sessionPath: string): string {
    const expandedHome = pathValue.replace(/^~(?=\/|$)/, homedir());
    if (isAbsolute(expandedHome)) {
        return expandedHome;
    }

    return resolve(sessionPath, expandedHome);
}

function resolvePaths(paths: string[], sessionPath: string): string[] {
    return paths.map((pathValue) => expandPath(pathValue, sessionPath));
}

function getSharedAgentStatePaths(sessionPath: string): string[] {
    const codexHome = process.env.CODEX_HOME || '~/.codex';
    const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || '~/.claude';

    const piAgentDir = process.env.PI_CODING_AGENT_DIR;

    return [
        expandPath(codexHome, sessionPath),
        expandPath(claudeConfigDir, sessionPath),
        // pi keeps sessions and auth under ~/.pi (or PI_CODING_AGENT_DIR) and runs wholly inside the sandbox.
        expandPath('~/.pi', sessionPath),
        ...(piAgentDir ? [expandPath(piAgentDir, sessionPath)] : []),
    ];
}

/** Always writable, whatever the isolation mode: scratch space for the agent and its tools. */
const ALWAYS_WRITABLE_PATHS = ['/tmp'];

function uniquePaths(paths: string[]): string[] {
    return [...new Set(paths)];
}

/**
 * Entries given as literal paths so the runtime never reads them as globs and
 * still denies them when they do not exist yet.
 */
function literalEntries(paths: string[]): FilesystemPathEntry[] {
    return paths.map((path) => ({ path, literal: true as const }));
}

/**
 * The read-deny list actually applied: user entries (patterns allowed) plus the
 * mandatory credential stores, which settings cannot remove.
 */
export function effectiveDenyRead(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
    mandatoryDeps?: MandatoryDenyDeps,
): FilesystemPathEntry[] {
    // The secret file is as untouchable as the credential stores: literal, and settings cannot drop them.
    const mandatory = [...new Set([...mandatoryDenyPaths(mandatoryDeps), ...secretEnvDenyPaths(sandboxConfig)])];
    const mandatorySet = new Set(mandatory);
    const user = uniquePaths(resolvePaths(sandboxConfig.denyReadPaths, sessionPath))
        .filter((path) => !mandatorySet.has(path));
    return [...user, ...literalEntries(mandatory)];
}

export function entryPath(entry: FilesystemPathEntry): string {
    return typeof entry === 'string' ? entry : entry.path;
}

export function buildSandboxRuntimeConfig(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
    mandatoryDeps?: MandatoryDenyDeps,
): SandboxRuntimeConfig {
    const extraWritePaths = resolvePaths(sandboxConfig.extraWritePaths, sessionPath);
    // A linked worktree's git data lives in the main checkout's .git: writable, its hooks and config not.
    const worktreeGit = linkedWorktreeGitAccess(sessionPath);
    const sharedAgentStatePaths = [
        ...ALWAYS_WRITABLE_PATHS,
        ...getSharedAgentStatePaths(sessionPath),
        ...(worktreeGit?.allowWrite ?? []),
    ];

    const allowWrite = (() => {
        switch (sandboxConfig.sessionIsolation) {
            case 'strict':
                return uniquePaths([resolve(sessionPath), ...extraWritePaths, ...sharedAgentStatePaths]);
            case 'workspace': {
                const workspaceRoot = sandboxConfig.workspaceRoot
                    ? expandPath(sandboxConfig.workspaceRoot, sessionPath)
                    : resolve(sessionPath);
                return uniquePaths([workspaceRoot, resolve(sessionPath), ...extraWritePaths, ...sharedAgentStatePaths]);
            }
            case 'custom':
                return uniquePaths([
                    ...resolvePaths(sandboxConfig.customWritePaths, sessionPath),
                    ...extraWritePaths,
                    ...sharedAgentStatePaths,
                ]);
        }
    })();

    const network = (() => {
        switch (sandboxConfig.networkMode) {
            case 'blocked':
                return {
                    allowedDomains: [] as string[],
                    deniedDomains: [] as string[],
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: [] as string[],
                };
            case 'allowed':
                return {
                    allowedDomains: undefined as unknown as string[],
                    deniedDomains: [] as string[],
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: [] as string[],
                };
            case 'custom':
                return {
                    allowedDomains: sandboxConfig.allowedDomains,
                    deniedDomains: sandboxConfig.deniedDomains,
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: [] as string[],
                };
        }
    })();

    const enableWeakerNetworkIsolation = sandboxConfig.networkMode === 'allowed'
        ? true
        : undefined;

    return {
        allowPty: true,
        enableWeakerNetworkIsolation,
        network,
        filesystem: {
            denyRead: effectiveDenyRead(sandboxConfig, sessionPath, mandatoryDeps),
            allowWrite,
            denyWrite: uniquePaths([
                ...resolvePaths(sandboxConfig.denyWritePaths, sessionPath),
                ...(worktreeGit?.denyWrite ?? []),
            ]),
        },
        // The child env is built from the allowlist before wrapping (SessionSandbox.env); this also has the
        // runtime unset the user's denyEnv names should a caller ever pass an unfiltered environment.
        credentials: {
            envVars: runtimeDenyEnvNames(sandboxConfig).map((name) => ({ name, mode: 'deny' as const })),
        },
    };
}
