/**
 * Mandatory sandbox policy that settings cannot remove: credential stores
 * that are read-denied. (Environment variables: see envAllowlist.ts.)
 *
 * Pure functions with injected env/fs so they can be unit tested.
 * ~/.pi, ~/.claude and ~/.codex are deliberately NOT here: agents need them.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Home-relative credential stores that are always read-denied. */
export const MANDATORY_DENY_HOME_RELATIVE: readonly string[] = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.config/gh',
    '.netrc',
    '.docker',
    '.happy',
    '.kube',
    '.git-credentials',
    '.config/git/credentials',
    // ocs: LAN identity and workspace keys. A sandboxed session cannot use ocs
    // anyway (its inbox is a Unix socket, blocked by seccomp).
    '.ocs',
    // Home of the file named by secretEnvFile (e.g. a GitHub token): the host reads them, the sandbox never can.
    '.config/happy-sandbox',
    // Other credential stores agents never need.
    '.config/rclone',
    '.cloudflared',
    '.azure',
    '.config/gcloud',
];

/** Container runtime sockets that are always read-denied. */
export const MANDATORY_DENY_DOCKER_SOCKETS: readonly string[] = [
    '/var/run/docker.sock',
    '/run/docker.sock',
];

/** Per-Windows-user credential stores, denied under /mnt/c/Users/<name> on WSL. */
export const WSL_WINDOWS_USER_RELATIVE: readonly string[] = [
    '.ssh',
    '.docker',
    '.aws',
    '.kube',
    '.config/gh',
    '.git-credentials',
    'AppData/Roaming/GitHub CLI',
    // Windows-side agent and tool state: a WSL agent uses its Linux home, never these, and they hold keys
    // (the native daemon's access.key, pi's auth.json/models.json, Claude's .credentials.json, ocs identity).
    '.happy',
    '.ocs',
    '.pi',
    '.claude',
    '.codex',
    '.gnupg',
    '.netrc',
    '_netrc',
    '.cloudflared',
    '.azure',
    '.config/gcloud',
    'AppData/Roaming/rclone',
    'AppData/Roaming/gcloud',
];

const WSL_USERS_ROOT = '/mnt/c/Users';
const WSL_SKIPPED_USERS = new Set(['public', 'default', 'all users', 'default user']);

export interface MandatoryDenyDeps {
    env: Readonly<Record<string, string | undefined>>;
    home: string;
    /** Numeric uid; undefined (e.g. Windows) skips the /tmp/krb5cc_<uid> entry. */
    uid: number | undefined;
    /** Contents of /proc/version, if readable. */
    procVersion: string | undefined;
    readdir: (path: string) => string[];
}

export function defaultMandatoryDenyDeps(): MandatoryDenyDeps {
    return {
        env: process.env,
        home: homedir(),
        uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
        procVersion: readProcVersion(),
        readdir: (path) => {
            try {
                return readdirSync(path);
            } catch {
                return [];
            }
        },
    };
}

function readProcVersion(): string | undefined {
    try {
        return existsSync('/proc/version') ? readFileSync('/proc/version', 'utf8') : undefined;
    } catch {
        return undefined;
    }
}

export function isWsl(deps: Pick<MandatoryDenyDeps, 'env' | 'procVersion'>): boolean {
    if (deps.env.WSL_DISTRO_NAME) {
        return true;
    }
    return /microsoft|wsl/i.test(deps.procVersion ?? '');
}

/**
 * The credential cache file named by KRB5CCNAME: `FILE:<path>` or a plain
 * absolute path. KEYRING:, KCM:, DIR:, MEMORY: etc. have no single file.
 */
export function krb5CacheFile(value: string | undefined): string | undefined {
    if (!value) {
        return undefined;
    }
    const path = value.startsWith('FILE:') ? value.slice('FILE:'.length) : value;
    if (!path.startsWith('/')) {
        return undefined;
    }
    return path;
}

/** Absolute paths that must be read-denied in every sandbox, in stable order. Callers pass them as literal entries. */
export function mandatoryDenyPaths(deps: MandatoryDenyDeps = defaultMandatoryDenyDeps()): string[] {
    const paths: string[] = MANDATORY_DENY_HOME_RELATIVE.map((relative) => join(deps.home, relative));

    const happyHome = deps.env.HAPPY_HOME_DIR;
    if (happyHome && happyHome.startsWith('/')) {
        paths.push(happyHome);
    }

    if (deps.uid !== undefined) {
        paths.push(`/tmp/krb5cc_${deps.uid}`);
    }
    const krb5 = krb5CacheFile(deps.env.KRB5CCNAME);
    if (krb5) {
        paths.push(krb5);
    }

    paths.push(...MANDATORY_DENY_DOCKER_SOCKETS);

    if (isWsl(deps)) {
        for (const name of deps.readdir(WSL_USERS_ROOT).sort()) {
            if (WSL_SKIPPED_USERS.has(name.toLowerCase())) {
                continue;
            }
            for (const relative of WSL_WINDOWS_USER_RELATIVE) {
                paths.push(join(WSL_USERS_ROOT, name, relative));
            }
        }
    }

    return [...new Set(paths)];
}
