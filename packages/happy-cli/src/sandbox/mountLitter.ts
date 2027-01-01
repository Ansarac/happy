/**
 * Mount-point litter of the Linux sandbox.
 *
 * bubblewrap can only deny a path by mounting over it, so for every mandatory
 * write-deny that does not exist yet (.bashrc, .env, .vscode, .claude ...) it
 * creates an empty read-only file or directory in the user's workspace, which
 * stays there while the sandbox runs and is removed by the runtime afterwards.
 * Two consequences handled here:
 *
 * 1. While the sandbox runs, `git status` lists them as untracked, so an agent's
 *    `git add -A && git commit` would commit empty dotfiles. The tracker hands
 *    git an extra excludes file (core.excludesFile through GIT_CONFIG_*, never
 *    the user's config) that lists exactly the mount points that were absent
 *    before the command started, plus the user's own global excludes.
 * 2. A process that dies without cleanup (SIGKILL, OOM) leaves them behind for
 *    good. Every session records what it is about to create in a state file
 *    the sandbox cannot touch (under the Happy home, which is unreadable and
 *    unwritable inside); the next start removes what a dead owner left, but
 *    only while it still looks like a mount point (empty; files also mode 0444).
 *    The same record names the sockets of the `socat` processes the runtime starts
 *    for the network; a dead owner's would otherwise run until the next reboot.
 *
 * The set of paths is read from the wrapped command itself (`--ro-bind SRC
 * DEST` where DEST is absent on the host), so it is exactly what the runtime
 * decided, nested repositories and write-deny entries of the config included.
 * Everything is best effort: a failure here must never stop a session.
 */
import { execFileSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { projectPath } from '@/projectPath';
import { logger } from '@/ui/logger';
import { gitDirFromFile } from './gitWorktree';

/** Where the records live, relative to the Happy home (unreadable and unwritable inside the sandbox). */
export const MOUNT_POINT_STATE_DIR_NAME = 'sandbox-mount-points';
const EXCLUDES_DIR_PREFIX = 'happy-sandbox-git-';
const EXCLUDES_FILE_NAME = 'excludes';
const MAX_USER_EXCLUDES_BYTES = 1024 * 1024;

const BIND_OPTIONS: ReadonlySet<string> = new Set([
    '--bind', '--ro-bind', '--bind-try', '--ro-bind-try', '--dev-bind', '--dev-bind-try',
]);

// ---------------------------------------------------------------------------
// Reading the mount points out of a wrapped command
// ---------------------------------------------------------------------------

/** Split a shell command line into words (single and double quotes, backslashes). No expansion. */
export function shellWords(input: string): string[] {
    const words: string[] = [];
    let current = '';
    let inWord = false;
    let quote: '"' | "'" | undefined;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i]!;
        if (quote === "'") {
            if (ch === "'") {
                quote = undefined;
            } else {
                current += ch;
            }
        } else if (quote === '"') {
            if (ch === '"') {
                quote = undefined;
            } else if (ch === '\\' && i + 1 < input.length && '"\\$`\n'.includes(input[i + 1]!)) {
                current += input[++i];
            } else {
                current += ch;
            }
        } else if (ch === "'" || ch === '"') {
            quote = ch;
            inWord = true;
        } else if (ch === '\\' && i + 1 < input.length) {
            current += input[++i];
            inWord = true;
        } else if (/\s/.test(ch)) {
            if (inWord) {
                words.push(current);
                current = '';
                inWord = false;
            }
        } else {
            current += ch;
            inWord = true;
        }
    }
    if (inWord) {
        words.push(current);
    }
    return words;
}

/** Mount destinations in a bubblewrap argument list, up to the `--` that starts the command. */
function bindDestinations(args: readonly string[]): string[] {
    const destinations: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === '--') {
            break;
        }
        if (BIND_OPTIONS.has(arg)) {
            const destination = args[i + 2];
            if (destination !== undefined && isAbsolute(destination)) {
                destinations.push(resolve(destination));
            }
            i += 2;
        }
    }
    return destinations;
}

/**
 * Every bind destination of a command produced by `SandboxManager.wrapWithSandbox` on Linux.
 * A profile too long for the command line is handed to bubblewrap through an unnamed file the
 * wrapping process holds open (`srt-args /proc/<pid>/fd/<n>`); that is read as well.
 */
export function wrappedBindDestinations(wrapped: string, readProcFile: (path: string) => Buffer | undefined = defaultReadProcFile): string[] {
    const words = shellWords(wrapped);
    const destinations = bindDestinations(words);
    const marker = words.indexOf('srt-args');
    const argsFile = marker === -1 ? undefined : words[marker + 1];
    if (argsFile && /^\/proc\/\d+\/fd\/\d+$/.test(argsFile)) {
        const content = readProcFile(argsFile);
        if (content) {
            destinations.push(...bindDestinations(content.toString('utf8').split('\0')));
        }
    }
    return [...new Set(destinations)];
}

function defaultReadProcFile(path: string): Buffer | undefined {
    try {
        return readFileSync(path);
    } catch {
        return undefined;
    }
}

function lexists(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * The absent part of the path to `destination`, shallowest first (bubblewrap creates the missing
 * parents too). Empty when the destination exists.
 */
export function absentChain(destination: string, exists: (path: string) => boolean = lexists): string[] {
    const chain: string[] = [];
    let current = destination;
    while (!exists(current)) {
        chain.push(current);
        const parent = dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return chain.reverse();
}

// ---------------------------------------------------------------------------
// git excludes
// ---------------------------------------------------------------------------

/** One .gitignore line matching exactly `relativePath` (from the repository root), or undefined when it cannot be written. The leading `/` also keeps a name starting with `#` or `!` literal. */
export function gitExcludePattern(relativePath: string): string | undefined {
    if (relativePath === '' || relativePath.includes('\n') || relativePath.includes('\r')) {
        return undefined;
    }
    const escaped = relativePath
        .replace(/[\\*?[\]]/g, '\\$&')
        .replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length));
    return `/${escaped}`;
}

/** The working tree root holding `path` (nearest ancestor with a `.git` file or directory), or undefined. */
export function repositoryRoot(path: string, exists: (path: string) => boolean = lexists): string | undefined {
    let current = dirname(path);
    for (;;) {
        if (exists(join(current, '.git'))) {
            return current;
        }
        const parent = dirname(current);
        if (parent === current) {
            return undefined;
        }
        current = parent;
    }
}

/** Exclude lines for the given paths: each relative to its own repository root, paths outside any repository skipped. */
export function excludeLinesFor(paths: readonly string[], exists: (path: string) => boolean = lexists): string[] {
    const lines = new Set<string>();
    for (const path of paths) {
        const root = repositoryRoot(path, exists);
        if (!root) {
            continue;
        }
        const line = gitExcludePattern(relative(root, path));
        if (line) {
            lines.add(line);
        }
    }
    return [...lines].sort();
}

/**
 * Append settings to the git configuration carried by GIT_CONFIG_COUNT /
 * GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n, continuing the numbering of what is already there.
 * `GIT_CONFIG_COUNT=0` is an explicit opt-out of environment git configuration (the runtime reads it
 * so too) and an unparsable count is git's to complain about: both are left alone.
 */
export function withGitConfig(env: Record<string, string>, settings: ReadonlyArray<readonly [key: string, value: string]>): Record<string, string> {
    const raw = env.GIT_CONFIG_COUNT;
    let count = 0;
    if (raw !== undefined) {
        if (!/^\d+$/.test(raw.trim()) || Number.parseInt(raw, 10) === 0) {
            return env;
        }
        count = Number.parseInt(raw, 10);
    }
    const result = { ...env };
    for (const [key, value] of settings) {
        result[`GIT_CONFIG_KEY_${count}`] = key;
        result[`GIT_CONFIG_VALUE_${count}`] = value;
        count += 1;
    }
    result.GIT_CONFIG_COUNT = String(count);
    return result;
}

/**
 * Settings for a repository whose config is denied, and for one whose absent .gitmodules is. Shipped
 * with the package rather than written to the temp dir, where another sandboxed session could put
 * `core.fsmonitor` in them.
 */
const CONFIG_DENIED_SETTINGS = join(projectPath(), 'scripts', 'sandbox-git', 'config-denied.gitconfig');
const GITMODULES_DENIED_SETTINGS = join(projectPath(), 'scripts', 'sandbox-git', 'gitmodules-denied.gitconfig');

/** `includeIf.gitdir:` keys apply `file` where the git directory is `gitDir` (`suffix`: a pattern below it). */
function includeForGitDir(gitDir: string, file: string, suffix = ''): Array<[key: string, value: string]> {
    // A newline cannot stand in a key: git would refuse to run at all.
    return gitDir.includes('\n') ? [] : [[`includeIf.gitdir:${gitDir.replace(/[\\*?[\]]/g, '\\$&')}${suffix}.path`, file]];
}

/**
 * Settings that keep git from tripping over two denies the sandbox needs, each only for the
 * repositories it is in force for: in any other (a clone in /tmp) git works as it always does.
 * `destinations` are the bind destinations of the wrapped command, i.e. what the runtime denied.
 *
 * `.git/config` is read-only, because git runs what it names (core.hooksPath, core.fsmonitor ...)
 * outside the sandbox too. A branch's upstream can therefore never be saved: do not try on
 * `checkout -b x origin/main`. (`push -u`, `checkout --track` and `branch -D` still print the error;
 * all do their work.)
 *
 * An absent `.gitmodules` is denied with a bind of /dev/null, which git cannot open: every fetch and
 * pull warns. Without a submodule's repository in `modules` there is nothing to recurse into, so tell
 * fetch not to look.
 */
export function gitSettingsForDenies(destinations: readonly string[]): Array<[key: string, value: string]> {
    const settings: Array<[string, string]> = [];
    for (const destination of destinations) {
        const directory = dirname(destination);
        if (basename(destination) === 'config' && lexists(join(directory, 'HEAD'))) {
            // Its linked worktrees share the config; submodules (`modules/<name>`) have their own.
            settings.push(
                ...includeForGitDir(directory, CONFIG_DENIED_SETTINGS),
                ...includeForGitDir(directory, CONFIG_DENIED_SETTINGS, '/worktrees/*'),
            );
        } else if (basename(destination) === '.gitmodules' && !hasContent(destination)) {
            const gitDir = gitDirOf(directory);
            if (gitDir && !lexists(join(gitDir, 'modules'))) {
                settings.push(...includeForGitDir(gitDir, GITMODULES_DENIED_SETTINGS));
            }
        }
    }
    return settings;
}

/** False for an absent file and for an empty one: the mount point of another live sandbox in the same tree. */
function hasContent(path: string): boolean {
    try {
        return lstatSync(path).size > 0;
    } catch {
        return false;
    }
}

/** The real git directory of the working tree rooted at `root`, or undefined when there is none: a `.git` file can say anything. */
function gitDirOf(root: string): string | undefined {
    const dotGit = join(root, '.git');
    try {
        const gitDir = realpathSync(lstatSync(dotGit).isFile() ? gitDirFromFile(dotGit) ?? '' : dotGit);
        return lexists(join(gitDir, 'HEAD')) ? gitDir : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The user's own global excludes, which core.excludesFile would otherwise replace: the file the
 * effective configuration names, else git's default `$XDG_CONFIG_HOME/git/ignore`. Empty when absent.
 */
export function readUserExcludes(cwd: string): string {
    let file: string | undefined;
    try {
        const out = execFileSync('git', ['config', '--path', '--get', 'core.excludesFile'], {
            cwd: existsSync(cwd) ? cwd : undefined,
            encoding: 'utf8',
            timeout: 5000,
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        file = out || undefined;
    } catch {
        // unset (exit 1), git missing or too slow: use the default
    }
    file ??= join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore');
    try {
        const content = readFileSync(file);
        return content.length <= MAX_USER_EXCLUDES_BYTES ? content.toString('utf8') : '';
    } catch {
        return '';
    }
}

// ---------------------------------------------------------------------------
// State of a session and sweeping what a dead one left
// ---------------------------------------------------------------------------

export interface MountLitterState {
    version: 1;
    pid: number;
    /** Process start time (Linux /proc), so a recycled pid is not mistaken for the owner. */
    startTime?: string;
    /** Directory holding this session's git excludes file. */
    excludesDir?: string;
    /** Sockets the runtime's `socat` processes listen on; the names are random, so they identify them. */
    bridgeSockets?: string[];
    /** Everything the runtime may create, absolute, parents before children. */
    paths: string[];
}

/** Field 22 of /proc/<pid>/stat, or undefined where it cannot be read. */
export function processStartTime(pid: number): string | undefined {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // "pid (comm) state ppid ...": comm may hold spaces and parentheses, so cut at the last ')'.
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    } catch {
        return undefined;
    }
}

export function isOwnerAlive(state: Pick<MountLitterState, 'pid' | 'startTime'>): boolean {
    try {
        process.kill(state.pid, 0);
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
    if (state.startTime !== undefined) {
        const current = processStartTime(state.pid);
        if (current !== undefined && current !== state.startTime) {
            return false;
        }
    }
    return true;
}

/**
 * Remove `path` when it still looks like a mount point the runtime made: an empty directory, or an
 * empty regular file with mode 0444 (what bubblewrap creates; a file the user made themselves
 * is normally 0644). Anything else, including a path that is not there any more, is left alone.
 */
export function removeIfMountPoint(path: string): boolean {
    try {
        const stat = lstatSync(path);
        if (stat.isDirectory()) {
            if (readdirSync(path).length > 0) {
                return false;
            }
            rmdirSync(path);
            return true;
        }
        if (stat.isFile() && stat.size === 0 && (stat.mode & 0o777) === 0o444) {
            unlinkSync(path);
            return true;
        }
    } catch {
        // gone, or not ours to remove
    }
    return false;
}

function removeExcludesDir(dir: string | undefined): void {
    // The state file lives where the sandbox cannot write, but verify the shape anyway before rm.
    if (!dir || dirname(dir) !== tmpdir() || !basename(dir).startsWith(EXCLUDES_DIR_PREFIX)) {
        return;
    }
    rmSync(dir, { recursive: true, force: true });
}

function parseState(text: string): MountLitterState | undefined {
    try {
        const value = JSON.parse(text) as Partial<MountLitterState>;
        if (
            value.version !== 1
            || typeof value.pid !== 'number'
            || !Number.isInteger(value.pid)
            || value.pid <= 0
            || !Array.isArray(value.paths)
        ) {
            return undefined;
        }
        return {
            version: 1,
            pid: value.pid,
            startTime: typeof value.startTime === 'string' ? value.startTime : undefined,
            excludesDir: typeof value.excludesDir === 'string' ? value.excludesDir : undefined,
            bridgeSockets: Array.isArray(value.bridgeSockets) ? value.bridgeSockets.filter((path) => typeof path === 'string' && isAbsolute(path)) : [],
            paths: value.paths.filter((path): path is string => typeof path === 'string' && isAbsolute(path) && resolve(path) === path),
        };
    } catch {
        return undefined;
    }
}

export function readStates(stateDir: string): Array<{ file: string; state: MountLitterState }> {
    let names: string[];
    try {
        names = readdirSync(stateDir);
    } catch {
        return [];
    }
    const states: Array<{ file: string; state: MountLitterState }> = [];
    for (const name of names.filter((entry) => entry.endsWith('.json'))) {
        const file = join(stateDir, name);
        try {
            const state = parseState(readFileSync(file, 'utf8'));
            if (state) {
                states.push({ file, state });
            }
        } catch {
            // unreadable: not ours to judge
        }
    }
    return states;
}

function deepestFirst(paths: readonly string[]): string[] {
    return [...paths].sort((a, b) => b.length - a.length);
}

/** End the `socat` processes listening on these sockets (they remove the socket themselves). */
function stopBridges(sockets: readonly string[]): void {
    if (sockets.length === 0) {
        return;
    }
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
        try {
            const [command, ...args] = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
            if (basename(command!) === 'socat' && sockets.some((socket) => args.some((arg) => arg.startsWith(`UNIX-LISTEN:${socket},`)))) {
                process.kill(Number(pid), 'SIGTERM');
            }
        } catch {
            // gone by now, or not ours
        }
    }
}

/** Remove the leftovers of sessions whose owning process is dead. Returns the removed paths. */
export function sweepStaleMountPoints(stateDir: string): string[] {
    const removed: string[] = [];
    for (const { file, state } of readStates(stateDir)) {
        if (isOwnerAlive(state)) {
            continue;
        }
        for (const path of deepestFirst(state.paths)) {
            if (removeIfMountPoint(path)) {
                removed.push(path);
            }
        }
        removeExcludesDir(state.excludesDir);
        stopBridges(state.bridgeSockets ?? []);
        rmSync(file, { force: true });
    }
    if (removed.length > 0) {
        logger.debug(`[SANDBOX] Removed mount points left by a sandbox that died: ${removed.join(', ')}`);
    }
    return removed;
}

function writeFileAtomic(file: string, content: string, mode: number): void {
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, content, { mode });
    renameSync(temporary, file);
}

// ---------------------------------------------------------------------------
// The tracker a session holds
// ---------------------------------------------------------------------------

export interface MountLitterTracker {
    /** Call once the runtime is up: records the sockets of its `socat` processes. */
    noteBridge(sockets: readonly string[]): void;
    /** Call with every wrapped command before it is run: records and excludes the mount points it will create. */
    noteWrapped(wrapped: string): void;
    /** Environment for the command wrapped last, with git pointed at the excludes file and fitted to the denies (appended to GIT_CONFIG_*). */
    withGitEnv(env: Record<string, string>): Record<string, string>;
    /** After the runtime cleaned up: remove what is left and forget the session. */
    finish(): void;
}

export const NOOP_MOUNT_LITTER: MountLitterTracker = {
    noteBridge: () => undefined,
    noteWrapped: () => undefined,
    withGitEnv: (env) => env,
    finish: () => undefined,
};

export interface MountLitterOptions {
    /** Directory for the session records; must be somewhere the sandboxed command cannot write. */
    stateDir: string;
    platform?: NodeJS.Platform;
    pid?: number;
}

/**
 * Sweep what dead sessions left, then start tracking this one. `sessionPath` is where the user's
 * git configuration is read from. Linux only: the macOS runtime denies by pattern and makes no files.
 */
export function startMountLitterTracker(sessionPath: string, options: MountLitterOptions): MountLitterTracker {
    if ((options.platform ?? process.platform) !== 'linux') {
        return NOOP_MOUNT_LITTER;
    }
    const stateDir = options.stateDir;
    const pid = options.pid ?? process.pid;

    let stateReady = false;
    try {
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        sweepStaleMountPoints(stateDir);
        stateReady = true;
    } catch (error) {
        logger.warn('[SANDBOX] Cannot keep mount point records; leftovers of a killed sandbox will not be cleaned up', error);
    }

    let excludesDir: string | undefined;
    let excludesFile: string | undefined;
    let userExcludes = '';
    try {
        excludesDir = mkdtempSync(join(tmpdir(), EXCLUDES_DIR_PREFIX));
        excludesFile = join(excludesDir, EXCLUDES_FILE_NAME);
        userExcludes = readUserExcludes(sessionPath);
    } catch (error) {
        logger.warn('[SANDBOX] Cannot create the git excludes file; sandbox mount points will show as untracked in git', error);
    }

    const stateFile = join(stateDir, `${pid}.json`);
    const owned: string[] = [];
    let bridgeSockets: readonly string[] = [];
    let ownedTops = new Set<string>();
    let denySettings: Array<[key: string, value: string]> = [];

    const writeState = (): void => {
        if (!stateReady) {
            return;
        }
        const state: MountLitterState = { version: 1, pid, startTime: processStartTime(pid), excludesDir, bridgeSockets: [...bridgeSockets], paths: owned };
        try {
            writeFileAtomic(stateFile, JSON.stringify(state), 0o600);
        } catch (error) {
            logger.warn('[SANDBOX] Cannot record sandbox mount points', error);
        }
    };

    const writeExcludes = (): void => {
        if (!excludesFile) {
            return;
        }
        // Mount points another live sandbox made in the same tree look like ordinary files to this one.
        const others = stateReady
            ? readStates(stateDir)
                .filter(({ state }) => state.pid !== pid && isOwnerAlive(state))
                .flatMap(({ state }) => state.paths)
                .filter((path) => lexists(path))
            : [];
        const lines = excludeLinesFor([...ownedTops, ...others]);
        const header = '# Added by Happy sandbox: empty mount points the sandbox places over protected paths. Not your files.';
        const text = `${userExcludes}${userExcludes === '' || userExcludes.endsWith('\n') ? '' : '\n'}${lines.length > 0 ? `${header}\n${lines.join('\n')}\n` : ''}`;
        try {
            writeFileAtomic(excludesFile, text, 0o644);
        } catch (error) {
            logger.warn('[SANDBOX] Cannot write the git excludes file', error);
        }
    };

    writeState();
    writeExcludes();

    return {
        noteBridge: (sockets) => {
            bridgeSockets = sockets;
            writeState();
        },
        noteWrapped: (wrapped) => {
            try {
                let changed = false;
                const destinations = wrappedBindDestinations(wrapped);
                denySettings = gitSettingsForDenies(destinations);
                for (const destination of destinations) {
                    const chain = absentChain(destination);
                    if (chain.length === 0) {
                        continue;
                    }
                    for (const path of chain) {
                        if (!owned.includes(path)) {
                            owned.push(path);
                            changed = true;
                        }
                    }
                    ownedTops.add(chain[0]!);
                }
                if (changed) {
                    // Recorded before the command starts: a kill after this point is still cleaned up later.
                    writeState();
                }
                writeExcludes();
            } catch (error) {
                logger.warn('[SANDBOX] Cannot track sandbox mount points', error);
            }
        },
        withGitEnv: (env) => withGitConfig(env, [
            ...(excludesFile ? [['core.excludesFile', excludesFile] as const] : []),
            ...denySettings,
        ]),
        finish: () => {
            try {
                const others = new Set(
                    stateReady
                        ? readStates(stateDir)
                            .filter(({ state }) => state.pid !== pid && isOwnerAlive(state))
                            .flatMap(({ state }) => state.paths)
                        : [],
                );
                for (const path of deepestFirst(owned.filter((candidate) => !others.has(candidate)))) {
                    removeIfMountPoint(path);
                }
                removeExcludesDir(excludesDir);
                rmSync(stateFile, { force: true });
            } catch (error) {
                logger.warn('[SANDBOX] Cannot finish mount point tracking', error);
            }
            owned.length = 0;
            ownedTops = new Set();
        },
    };
}
