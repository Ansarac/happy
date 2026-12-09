/**
 * Secret environment files: a dedicated secret (e.g. a GitHub fine-grained token as GH_TOKEN)
 * handed to the sandboxed child without ever being in the daemon or shell environment.
 *
 * `secretEnvFiles` maps an env var name to a file. The host-side process reads the file just
 * before spawning and puts the value into the child's environment, after the allowlist (an
 * explicit grant). The file itself is always read-denied inside the sandbox. Fail closed:
 * anything wrong with a file refuses the launch (SandboxUnavailableError); nothing is skipped.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import type { SandboxConfig } from '@/persistence';
import { isEnvNameDenied } from './envAllowlist';

export const SECRET_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const MAX_SECRET_FILE_BYTES = 16 * 1024;

/** Variables `gh` treats as a token; when one is injected the child also gets GH_ENV_EXTRAS. */
export const GH_TOKEN_ENV_NAMES: readonly string[] = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];
/** Keep gh from prompting or writing update-check state into the read-only home. */
export const GH_ENV_EXTRAS: Readonly<Record<string, string>> = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };

type SecretConfig = Pick<SandboxConfig, 'secretEnvFiles' | 'denyEnv'>;

/** Reason text for a refused launch; always names the variable and file, never a value. */
export class SecretEnvError extends Error {}

/** `~` expanded; settings validation guarantees the result is absolute. */
export function secretFilePath(path: string, home: string = homedir()): string {
    return path.replace(/^~(?=\/|$)/, home);
}

/** Literal read-deny paths for the configured secret files. */
export function secretEnvDenyPaths(config: Pick<SandboxConfig, 'secretEnvFiles'>): string[] {
    return [...new Set(Object.values(config.secretEnvFiles ?? {}).map((path) => secretFilePath(path)))];
}

/** Variable names that will be injected (names only, for metadata and selftest). */
export function secretEnvNames(config: Pick<SandboxConfig, 'secretEnvFiles'>): string[] {
    return Object.keys(config.secretEnvFiles ?? {});
}

/** Names of the variables `injectSecretEnv` may add: the secrets plus the gh extras when a gh token is among them. */
export function secretEnvAddedNames(config: Pick<SandboxConfig, 'secretEnvFiles'>): string[] {
    const names = secretEnvNames(config);
    return names.some((name) => GH_TOKEN_ENV_NAMES.includes(name)) ? [...names, ...Object.keys(GH_ENV_EXTRAS)] : names;
}

/** Refuses a secretEnvFiles name that denyEnv forbids. Pure; no file access. */
export function checkSecretEnvConfig(config: SecretConfig): void {
    for (const name of secretEnvNames(config)) {
        if (!SECRET_ENV_NAME.test(name)) {
            throw new SecretEnvError(`secretEnvFiles: ${JSON.stringify(name)} is not a valid environment variable name`);
        }
        if (isEnvNameDenied(name, config)) {
            throw new SecretEnvError(`secretEnvFiles: ${name} is also in denyEnv; remove it from one of the two`);
        }
    }
}

/**
 * Reads one secret file without following a final symlink. Checks on the open descriptor, so
 * the file cannot change between check and read: regular file, owned by this user, no group/other
 * permission bits, <= 16 KiB, non-empty after trimming.
 */
export function readSecretFile(name: string, path: string, uid: number | undefined = process.getuid?.()): string {
    const where = `secretEnvFiles ${name}: ${path}`;
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            throw new SecretEnvError(`${where} does not exist (create it with mode 600)`);
        }
        if (code === 'ELOOP') {
            throw new SecretEnvError(`${where} is a symbolic link; point the setting at the real file`);
        }
        throw new SecretEnvError(`${where} cannot be opened (${code ?? 'error'})`);
    }
    try {
        const stats = fstatSync(fd);
        if (!stats.isFile()) {
            throw new SecretEnvError(`${where} is not a regular file`);
        }
        if (uid !== undefined && stats.uid !== uid) {
            throw new SecretEnvError(`${where} is not owned by the current user`);
        }
        if ((stats.mode & 0o077) !== 0) {
            throw new SecretEnvError(`${where} is accessible to group or others (mode ${(stats.mode & 0o777).toString(8)}); run: chmod 600 ${path}`);
        }
        if (stats.size > MAX_SECRET_FILE_BYTES) {
            throw new SecretEnvError(`${where} is larger than ${MAX_SECRET_FILE_BYTES} bytes`);
        }
        const buffer = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
        let length = 0;
        for (;;) {
            const read = readSync(fd, buffer, length, buffer.length - length, null);
            if (read === 0 || length + read > MAX_SECRET_FILE_BYTES) {
                length += read;
                break;
            }
            length += read;
        }
        if (length > MAX_SECRET_FILE_BYTES) {
            throw new SecretEnvError(`${where} is larger than ${MAX_SECRET_FILE_BYTES} bytes`);
        }
        const value = buffer.subarray(0, length).toString('utf8').trim();
        if (value === '') {
            throw new SecretEnvError(`${where} is empty`);
        }
        return value;
    } finally {
        closeSync(fd);
    }
}

/** Values of every configured secret, read now. Throws SecretEnvError naming the variable and file. */
export function loadSecretEnv(config: SecretConfig, uid?: number): Record<string, string> {
    checkSecretEnvConfig(config);
    const values: Record<string, string> = {};
    for (const [name, path] of Object.entries(config.secretEnvFiles ?? {})) {
        values[name] = readSecretFile(name, secretFilePath(path), uid);
    }
    return values;
}

/** Adds the secrets (after the allowlist, so they win) and the gh extras to a child environment. */
export function injectSecretEnv(env: Record<string, string>, secrets: Readonly<Record<string, string>>): Record<string, string> {
    const names = Object.keys(secrets);
    if (names.length === 0) {
        return env;
    }
    return {
        ...env,
        ...secrets,
        ...(names.some((name) => GH_TOKEN_ENV_NAMES.includes(name)) ? GH_ENV_EXTRAS : {}),
    };
}
