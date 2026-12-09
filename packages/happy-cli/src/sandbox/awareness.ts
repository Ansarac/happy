/**
 * Sandbox awareness: what a sandboxed agent is told about its own sandbox.
 *
 * Every wrapped child gets HAPPY_SANDBOX=1 and HAPPY_SANDBOX_INFO=<compact JSON>
 * (names and paths only, never values). The agents turn it into a short note
 * for their system prompt so that skills and memories that assume ssh, docker,
 * or writing under ~ are not attempted blindly (and worked around).
 *
 * The block at the end of this file is duplicated in packages/pi-happy/extensions/sandbox-note.ts
 * (pi-happy is published on its own and cannot import happy-cli); a test in
 * awareness.test.ts keeps the two identical. Change both together.
 */
import type { SandboxConfig } from '@/persistence';
import type { EnforcedSandbox } from './session';

export const SANDBOX_ENV = 'HAPPY_SANDBOX';
export const SANDBOX_INFO_ENV = 'HAPPY_SANDBOX_INFO';

const MAX_LIST_ENTRIES = 24;
const MAX_ENTRY_LENGTH = 160;
const MAX_JSON_LENGTH = 4096;

function clip(paths: readonly string[], max: number): { list: string[]; total?: number } {
    const list = paths.slice(0, max).map((path) => (path.length > MAX_ENTRY_LENGTH ? `${path.slice(0, MAX_ENTRY_LENGTH - 1)}…` : path));
    return paths.length > max ? { list, total: paths.length } : { list };
}

/** The compact info for an enforced sandbox; lists are cut so the JSON stays a few KB. */
export function buildSandboxInfo(
    enforced: EnforcedSandbox,
    config: Pick<SandboxConfig, 'sessionIsolation' | 'workspaceRoot'> | undefined,
    sessionPath: string,
): SandboxInfo {
    const secretEnv = (enforced as { secretEnv?: unknown }).secretEnv;
    const build = (max: number): SandboxInfo => {
        const writable = clip(enforced.allowWrite, max);
        const deniedRead = clip(enforced.denyRead, max);
        return {
            v: 1,
            platform: enforced.platform,
            networkMode: enforced.networkMode,
            writable: writable.list,
            deniedRead: deniedRead.list,
            ...(writable.total !== undefined ? { writableTotal: writable.total } : {}),
            ...(deniedRead.total !== undefined ? { deniedReadTotal: deniedRead.total } : {}),
            unixSocketsBlocked: enforced.unixSocketsBlocked,
            ...(Array.isArray(secretEnv) && secretEnv.length > 0
                ? { secretEnv: secretEnv.filter((name): name is string => typeof name === 'string').slice(0, MAX_LIST_ENTRIES) }
                : {}),
            ...(config?.sessionIsolation ? { sessionIsolation: config.sessionIsolation } : {}),
            workspaceRoot: config?.workspaceRoot ?? sessionPath,
        };
    };
    let max = MAX_LIST_ENTRIES;
    let info = build(max);
    while (JSON.stringify(info).length > MAX_JSON_LENGTH && max > 2) {
        max = Math.floor(max / 2);
        info = build(max);
    }
    return info;
}

export function serializeSandboxInfo(info: SandboxInfo): string {
    return JSON.stringify(info);
}

/** The two variables a wrapped child gets. */
export function sandboxEnvVars(info: SandboxInfo): Record<string, string> {
    return { [SANDBOX_ENV]: '1', [SANDBOX_INFO_ENV]: serializeSandboxInfo(info) };
}


// --- Shared block: identical in happy-cli sandbox/awareness.ts and pi-happy extensions/sandbox-note.ts (awareness.test.ts checks) ---

export interface SandboxInfo {
    v: 1;
    platform: 'linux' | 'macos';
    networkMode: 'allowed' | 'blocked' | 'custom';
    /** allowWrite roots (possibly shortened, see writableTotal). */
    writable: string[];
    /** Read-denied paths (possibly shortened, see deniedReadTotal). */
    deniedRead: string[];
    /** Set when `writable` / `deniedRead` were cut: the real number of entries. */
    writableTotal?: number;
    deniedReadTotal?: number;
    unixSocketsBlocked: boolean;
    /** Names of environment variables Happy injected as secrets. Never values. */
    secretEnv?: string[];
    sessionIsolation?: 'strict' | 'workspace' | 'custom';
    workspaceRoot: string;
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** Parse HAPPY_SANDBOX_INFO; undefined for anything that is not a valid v1 info. */
export function parseSandboxInfo(raw: string | undefined): SandboxInfo | undefined {
    if (!raw) {
        return undefined;
    }
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const info = value as Record<string, unknown>;
    if (
        info.v !== 1
        || (info.platform !== 'linux' && info.platform !== 'macos')
        || (info.networkMode !== 'allowed' && info.networkMode !== 'blocked' && info.networkMode !== 'custom')
        || !isStringArray(info.writable)
        || !isStringArray(info.deniedRead)
        || typeof info.unixSocketsBlocked !== 'boolean'
        || typeof info.workspaceRoot !== 'string'
        || (info.secretEnv !== undefined && !isStringArray(info.secretEnv))
        || (info.writableTotal !== undefined && typeof info.writableTotal !== 'number')
        || (info.deniedReadTotal !== undefined && typeof info.deniedReadTotal !== 'number')
        || (info.sessionIsolation !== undefined && info.sessionIsolation !== 'strict' && info.sessionIsolation !== 'workspace' && info.sessionIsolation !== 'custom')
    ) {
        return undefined;
    }
    return info as unknown as SandboxInfo;
}

function shorten(path: string, home: string | undefined): string {
    if (home && home !== '/' && (path === home || path.startsWith(`${home}/`))) {
        return `~${path.slice(home.length)}`;
    }
    return path;
}

function listPaths(paths: readonly string[], total: number | undefined, home: string | undefined): string {
    const shown = paths.map((path) => shorten(path, home)).join(', ');
    const more = total !== undefined && total > paths.length ? ` (+${total - paths.length} more)` : '';
    return `${shown}${more}`;
}

/** A short system-prompt note (<= 12 lines) telling the model what the sandbox means for it. */
export function buildSandboxNote(info: SandboxInfo, home?: string): string {
    const runtime = info.platform === 'macos' ? 'Seatbelt' : 'bubblewrap';
    const lines = [
        `You are running inside the Happy sandbox (${runtime}).`,
        `Writable: ${listPaths(info.writable, info.writableTotal, home)}. Everything else is read-only.`,
    ];
    if (info.deniedRead.length > 0) {
        lines.push(`Unreadable: ${listPaths(info.deniedRead, info.deniedReadTotal, home)}.`);
    }
    if (info.unixSocketsBlocked) {
        lines.push('Unix sockets are blocked: no Docker, tmux, ssh-agent, D-Bus, ocs.');
    }
    if (info.platform === 'linux') {
        lines.push('There is no controlling terminal: nothing can prompt for a password or passphrase.');
    }
    lines.push(
        info.networkMode === 'allowed'
            ? 'Network: outbound allowed.'
            : info.networkMode === 'blocked'
                ? 'Network: blocked.'
                : 'Network: only the domains the user allowed.',
    );
    if (info.secretEnv && info.secretEnv.length > 0) {
        lines.push(`Environment credentials provided by Happy: ${info.secretEnv.join(', ')} (use them only for what the task needs; never print them).`);
    }
    lines.push(
        'Skills or memories that need these (ssh, docker, ocs, tmux, writing memories under ~) will not work here: '
        + 'do not try to work around the sandbox; tell the user what to run outside it, or ask them to start an unsandboxed session.',
    );
    return lines.join('\n');
}
