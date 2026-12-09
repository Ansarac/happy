/**
 * Sandbox awareness for pi sessions. When the Happy sandbox wraps pi it sets
 * HAPPY_SANDBOX=1 and HAPPY_SANDBOX_INFO=<compact JSON> (names and paths only).
 * This module turns that into the system-prompt note and the `sandbox` session
 * metadata the apps read. Needs no Happy connection.
 *
 * The block from "Shared block" on is a copy of happy-cli src/sandbox/awareness.ts
 * (pi-happy is published on its own and cannot import happy-cli); a happy-cli test
 * keeps the two identical. Change both together.
 */
export const SANDBOX_ENV = 'HAPPY_SANDBOX';
export const SANDBOX_INFO_ENV = 'HAPPY_SANDBOX_INFO';

/** The sandbox described by the environment, or undefined (not sandboxed, or unreadable info: never guessed). */
export function readSandboxInfo(env: NodeJS.ProcessEnv = process.env): SandboxInfo | undefined {
  return parseSandboxInfo(env[SANDBOX_INFO_ENV]);
}

/**
 * Session metadata `sandbox`, in the shape happy-cli publishes (sessionSandboxMetadata) and the
 * apps read: `enabled`, `sessionIsolation`, `networkMode`, `workspaceRoot`.
 */
export function sandboxMetadataFromInfo(info: SandboxInfo): Record<string, unknown> {
  return {
    enforced: true,
    platform: info.platform,
    networkMode: info.networkMode,
    denyRead: info.deniedRead,
    allowWrite: info.writable,
    unixSocketsBlocked: info.unixSocketsBlocked,
    ...(info.secretEnv ? { secretEnv: info.secretEnv } : {}),
    enabled: true,
    ...(info.sessionIsolation ? { sessionIsolation: info.sessionIsolation } : {}),
    workspaceRoot: info.workspaceRoot,
  };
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
