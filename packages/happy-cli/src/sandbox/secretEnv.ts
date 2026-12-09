/**
 * Secret env file: dedicated secrets (e.g. a GitHub fine-grained token as GH_TOKEN) handed to the
 * sandboxed child without ever being in the daemon or shell environment.
 *
 * `secretEnvFile` names one dotenv-style file of `NAME=VALUE` lines. The host-side process reads it
 * just before spawning and puts the values into the child's environment, after the allowlist (an
 * explicit grant). The file itself is always read-denied inside the sandbox. Fail closed: anything
 * wrong with the file refuses the launch (SandboxUnavailableError); nothing is skipped. Errors name
 * the file and a line number, never a line's content.
 *
 * Format (strict, no shell semantics): UTF-8; blank lines and `#` lines ignored; `NAME=VALUE` with
 * NAME ^[A-Z_][A-Z0-9_]*$, VALUE verbatim after the first `=` with surrounding whitespace trimmed and
 * one pair of matching quotes stripped; no escapes, no expansion, no `export`; no duplicates, no empty values. A file without variables is fine.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import type { SandboxConfig } from '@/persistence';
import { isEnvNameDenied } from './envAllowlist';

export const SECRET_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export const MAX_SECRET_FILE_BYTES = 64 * 1024;

/** Variables `gh` treats as a token; when one is injected the child also gets GH_ENV_EXTRAS. */
export const GH_TOKEN_ENV_NAMES: readonly string[] = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'];
/** Keep gh from prompting or writing update-check state into the read-only home. */
export const GH_ENV_EXTRAS: Readonly<Record<string, string>> = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };

type SecretConfig = Pick<SandboxConfig, 'secretEnvFile' | 'denyEnv'>;

/** Reason text for a refused launch; always names the file (and a line number or variable name), never a value. */
export class SecretEnvError extends Error {}

/** `~` expanded; settings validation guarantees the result is absolute. */
export function secretFilePath(path: string, home: string = homedir()): string {
    return path.replace(/^~(?=\/|$)/, home);
}

/** Literal read-deny paths for the configured secret file (none when unset). */
export function secretEnvDenyPaths(config: Pick<SandboxConfig, 'secretEnvFile'>): string[] {
    return config.secretEnvFile ? [secretFilePath(config.secretEnvFile)] : [];
}

/** Names of the variables `injectSecretEnv` adds for these secret names: the names plus the gh extras when a gh token is among them. */
export function secretEnvAddedNames(names: readonly string[]): string[] {
    return names.some((name) => GH_TOKEN_ENV_NAMES.includes(name)) ? [...names, ...Object.keys(GH_ENV_EXTRAS)] : [...names];
}

/**
 * Parses the file text. `path` is only used in messages. Throws SecretEnvError with the line number
 * of the first malformed line; the message never contains line content.
 */
export function parseSecretEnv(text: string, path: string): Record<string, string> {
    const where = `secretEnvFile ${path}`;
    const values: Record<string, string> = {};
    const firstSeen = new Map<string, number>();
    const lines = text.replace(/^\uFEFF/, '').split('\n');
    lines.forEach((rawLine, index) => {
        const number = index + 1;
        const line = rawLine.trim();
        if (line === '' || line.startsWith('#')) {
            return;
        }
        if (/^export\s/.test(line)) {
            throw new SecretEnvError(`${where}: line ${number} starts with "export"; write NAME=VALUE without it`);
        }
        const equals = line.indexOf('=');
        if (equals < 0) {
            throw new SecretEnvError(`${where}: line ${number} is not NAME=VALUE`);
        }
        const name = line.slice(0, equals);
        if (!SECRET_ENV_NAME.test(name)) {
            throw new SecretEnvError(`${where}: line ${number} has an invalid variable name (use A-Z, 0-9 and _, not starting with a digit)`);
        }
        let value = line.slice(equals + 1).trim();
        if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
            value = value.slice(1, -1);
        }
        if (value === '') {
            throw new SecretEnvError(`${where}: line ${number}: ${name} has an empty value`);
        }
        if (value.includes('\0')) {
            throw new SecretEnvError(`${where}: line ${number}: ${name} contains a NUL character`);
        }
        const earlier = firstSeen.get(name);
        if (earlier !== undefined) {
            throw new SecretEnvError(`${where}: line ${number}: ${name} is already defined on line ${earlier}`);
        }
        firstSeen.set(name, number);
        values[name] = value;
    });
    return values;
}

/**
 * Reads the secret file without following a final symlink. Checks on the open descriptor, so the file
 * cannot change between check and read: regular file, owned by this user, no group/other permission
 * bits, <= 64 KiB, valid UTF-8; then parses it.
 */
export function readSecretEnvFile(path: string, uid: number | undefined = process.getuid?.()): Record<string, string> {
    const where = `secretEnvFile ${path}`;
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
        let text: string;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
        } catch {
            throw new SecretEnvError(`${where} is not valid UTF-8`);
        }
        return parseSecretEnv(text, path);
    } finally {
        closeSync(fd);
    }
}

/**
 * Values of every variable in the configured secret file, read now ({} when none is configured).
 * Throws SecretEnvError naming the file and a line number or variable name.
 */
export function loadSecretEnv(config: SecretConfig, uid?: number): Record<string, string> {
    if (!config.secretEnvFile) {
        return {};
    }
    const path = secretFilePath(config.secretEnvFile);
    const values = readSecretEnvFile(path, uid);
    for (const name of Object.keys(values)) {
        if (isEnvNameDenied(name, config)) {
            throw new SecretEnvError(`secretEnvFile ${path}: ${name} is also in denyEnv; remove it from one of the two`);
        }
    }
    return values;
}

/** Sorted variable names currently defined by the file (names only, for metadata and status). Throws like loadSecretEnv. */
export function secretEnvNames(config: SecretConfig, uid?: number): string[] {
    return Object.keys(loadSecretEnv(config, uid)).sort();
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
