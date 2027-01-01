import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    NOOP_MOUNT_LITTER,
    absentChain,
    excludeLinesFor,
    gitExcludePattern,
    gitSettingsForDenies,
    isOwnerAlive,
    processStartTime,
    removeIfMountPoint,
    shellWords,
    startMountLitterTracker,
    sweepStaleMountPoints,
    withGitConfig,
    wrappedBindDestinations,
} from './mountLitter';

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
const linux = process.platform === 'linux';

let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'happy-litter-test-'));
    // Hermetic git: none of the developer's configuration is read.
    for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME', 'GIT_CONFIG_COUNT']) {
        saved[name] = process.env[name];
    }
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.XDG_CONFIG_HOME = join(root, 'xdg');
    delete process.env.GIT_CONFIG_COUNT;
});

afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    rmSync(root, { recursive: true, force: true });
});

function deadPid(): number {
    return spawnSync('true').pid!;
}

/** What bubblewrap leaves: an empty read-only file. */
function mountPointFile(path: string): void {
    writeFileSync(path, '');
    chmodSync(path, 0o444);
}

function initRepo(dir: string): void {
    mkdirSync(dir, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '--allow-empty', '-qm', 'i'], { cwd: dir });
}

function gitStatus(cwd: string, env: Record<string, string> = {}): string {
    return spawnSync('git', ['status', '--porcelain'], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }).stdout;
}

describe('shellWords', () => {
    it('splits like a shell: quotes, escaped quotes, empty words', () => {
        expect(shellWords(`a  'b c' "d \\" e" f\\ g ''`)).toEqual(['a', 'b c', 'd " e', 'f g', '']);
        expect(shellWords(`x 'a'"'"'b'`)).toEqual(['x', "a'b"]);
    });
});

describe('wrappedBindDestinations', () => {
    const wrapped = `bwrap --new-session --ro-bind / / --bind /w /w --ro-bind /dev/null /w/.bashrc --tmpfs /w/.ssh --ro-bind '/tmp/claude-empty-x' '/w/with space/.claude' --dev /dev -- /usr/bin/sh -c 'x --ro-bind /dev/null /evil'`;

    it('lists the bind destinations before the command, not inside it', () => {
        expect(wrappedBindDestinations(wrapped)).toEqual(['/', '/w', '/w/.bashrc', '/w/with space/.claude']);
    });

    it('reads the mounts of a profile too long for the command line from the held file', () => {
        const file = join(root, 'args');
        writeFileSync(file, ['--ro-bind', '/dev/null', '/w/.env', '--ro-bind', '/dev/null', '/w/.vscode'].join('\0') + '\0');
        const fd = openSync(file, 'r');
        try {
            const big = `/bin/sh -c 'exec 9<"$1"; shift; exec "$@"' srt-args /proc/${process.pid}/fd/${fd} bwrap --ro-bind / / --args 9 -- /usr/bin/sh -c 'true'`;
            expect(wrappedBindDestinations(big)).toEqual(['/', '/w/.env', '/w/.vscode']);
        } finally {
            closeSync(fd);
        }
    });

    it('does not read arbitrary files named after srt-args', () => {
        expect(wrappedBindDestinations(`sh -c x srt-args /etc/passwd bwrap --ro-bind / /`, () => { throw new Error('read'); })).toEqual(['/']);
    });
});

describe('absentChain', () => {
    it('lists the missing part, shallowest first, and nothing for an existing path', () => {
        mkdirSync(join(root, 'a'));
        expect(absentChain(join(root, 'a', 'b', 'c'))).toEqual([join(root, 'a', 'b'), join(root, 'a', 'b', 'c')]);
        expect(absentChain(join(root, 'a'))).toEqual([]);
    });
});

describe('gitExcludePattern', () => {
    it('anchors at the root and escapes pattern characters', () => {
        expect(gitExcludePattern('.bashrc')).toBe('/.bashrc');
        expect(gitExcludePattern('a/[x]*?')).toBe('/a/\\[x\\]\\*\\?');
        expect(gitExcludePattern('#a')).toBe('/#a');
        expect(gitExcludePattern('trail  ')).toBe('/trail\\ \\ ');
        expect(gitExcludePattern('a\nb')).toBeUndefined();
        expect(gitExcludePattern('')).toBeUndefined();
    });

    it.skipIf(!hasGit)('matches exactly those paths in a real git', () => {
        initRepo(join(root, 'r'));
        const names = ['.bashrc', '[x]', '#hash', '!bang', 'star*', 'sp ace ', 'q?'];
        const lines = names.map((name) => gitExcludePattern(name)!);
        writeFileSync(join(root, 'ex'), `${lines.join('\n')}\n`);
        for (const name of [...names, 'other', 'x', 'starX', 'qz']) {
            writeFileSync(join(root, 'r', name), '');
        }
        const status = gitStatus(join(root, 'r'), { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: join(root, 'ex') });
        expect(status.split('\n').filter(Boolean).map((line) => line.slice(3)).sort()).toEqual(['other', 'qz', 'starX', 'x']);
    });
});

describe('excludeLinesFor', () => {
    it('is relative to the innermost repository root and skips paths outside any repository', () => {
        const outer = join(root, 'outer');
        mkdirSync(join(outer, '.git'), { recursive: true });
        mkdirSync(join(outer, 'sub', '.git'), { recursive: true });
        expect(excludeLinesFor([
            join(outer, '.bashrc'),
            join(outer, 'sub', '.env'),
            join(outer, 'deep', 'er', '.claude'),
            // Not under root: the test scratch directory is inside this repository.
            '/plain/.bashrc',
        ])).toEqual(['/.bashrc', '/.env', '/deep/er/.claude']);
    });

    it('treats a .git file (worktree, submodule) as a repository root', () => {
        mkdirSync(join(root, 'wt'));
        writeFileSync(join(root, 'wt', '.git'), 'gitdir: /elsewhere');
        expect(excludeLinesFor([join(root, 'wt', '.vscode')])).toEqual(['/.vscode']);
    });
});

describe('withGitConfig', () => {
    it('adds the setting and the count', () => {
        expect(withGitConfig({ A: '1' }, [['core.excludesFile', '/x/excludes']])).toEqual({
            A: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: '/x/excludes',
        });
    });

    it('appends to GIT_CONFIG_* the caller set instead of clobbering them', () => {
        expect(withGitConfig({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_VALUE_1: '2' }, [['core.excludesFile', '/x']])).toEqual({
            GIT_CONFIG_COUNT: '3',
            GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_VALUE_1: '2',
            GIT_CONFIG_KEY_2: 'core.excludesFile', GIT_CONFIG_VALUE_2: '/x',
        });
    });

    it('leaves an explicit GIT_CONFIG_COUNT=0 opt-out and a bogus count alone', () => {
        expect(withGitConfig({ GIT_CONFIG_COUNT: '0' }, [['core.excludesFile', '/x']])).toEqual({ GIT_CONFIG_COUNT: '0' });
        expect(withGitConfig({ GIT_CONFIG_COUNT: 'many' }, [['core.excludesFile', '/x']])).toEqual({ GIT_CONFIG_COUNT: 'many' });
    });
});

describe.skipIf(!hasGit || !linux)('gitSettingsForDenies', () => {
    const git = (cwd: string, ...args: string[]) => {
        const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
        expect(result).toMatchObject({ status: 0, stderr: '' });
        return result.stdout.trim();
    };
    /** What git, run in `cwd`, makes of the settings for these denies: [autoSetupMerge, recurseSubmodules]. */
    const effective = (cwd: string, denied: string[]) => ['branch.autoSetupMerge', 'fetch.recurseSubmodules'].map((key) => {
        const result = spawnSync('git', ['config', '--get', key], { cwd, encoding: 'utf8', env: withGitConfig({ ...process.env } as Record<string, string>, gitSettingsForDenies(denied)) });
        expect(result).toMatchObject({ status: result.stdout ? 0 : 1, stderr: '' }); // 1: unset
        return result.stdout.trim();
    });
    const repo = (name: string) => {
        const path = join(root, name);
        mkdirSync(path);
        git(path, 'init', '-q');
        git(path, 'commit', '-q', '--allow-empty', '-m', 'init');
        return path;
    };

    it('fits only the repository whose config is denied, its subdirectories and linked worktrees', () => {
        const denied = repo('a [b] *c');
        const other = repo('a b c');
        mkdirSync(join(denied, 'sub'));
        git(denied, 'worktree', 'add', '-q', join(root, 'linked'));
        const denies = [join(denied, '.git', 'hooks'), join(denied, '.git', 'config')];

        for (const cwd of [denied, join(denied, 'sub'), join(root, 'linked')]) {
            expect(effective(cwd, denies)).toEqual(['false', '']);
        }
        expect(effective(other, denies)).toEqual(['', '']);
    });

    it('leaves a submodule of it alone: its config is its own and writable', () => {
        const denied = repo('super');
        mkdirSync(join(denied, '.git', 'modules'));
        git(denied, 'init', '-q', '--separate-git-dir', join(denied, '.git', 'modules', 's'), 's');
        expect(effective(join(denied, 's'), [join(denied, '.git', 'config')])).toEqual(['', '']);
    });

    it('takes a file that only shares the name for no repository', () => {
        expect(gitSettingsForDenies([join(root, 'config'), join(root, '.gitmodules')])).toEqual([]);
    });

    it('turns submodule recursion off only where an absent .gitmodules is denied', () => {
        const main = repo('main');
        const linked = join(root, 'linked');
        git(main, 'worktree', 'add', '-q', linked);

        for (const [path, elsewhere] of [[main, linked], [linked, main]] as const) {
            const gitmodules = join(path, '.gitmodules');
            expect(effective(path, [])).toEqual(['', '']);
            expect(effective(path, [gitmodules])).toEqual(['', 'false']);
            expect(effective(elsewhere, [gitmodules])).toEqual(['', '']);
            mountPointFile(gitmodules); // another sandbox's
            expect(effective(path, [gitmodules])).toEqual(['', 'false']);
            rmSync(gitmodules, { force: true });
            writeFileSync(gitmodules, '[submodule "s"]\n');
            expect(effective(path, [gitmodules])).toEqual(['', '']);
            rmSync(gitmodules);
        }

        // In an includeIf a trailing slash would mean "anything below", and git compares real paths.
        symlinkSync(join(main, '.git', 'worktrees'), join(root, 'alias'));
        writeFileSync(join(linked, '.git'), `gitdir: ${join(root, 'alias', 'linked')}/\n`);
        expect(effective(linked, [join(linked, '.gitmodules')])).toEqual(['', 'false']);
        for (const target of ['/', join(root, 'nowhere'), `/${'x'.repeat(200_000)}`, '/a\0b']) {
            writeFileSync(join(linked, '.git'), `gitdir: ${target}\n`);
            expect(gitSettingsForDenies([join(linked, '.gitmodules')])).toEqual([]);
        }

        // The file is gone, a submodule's repository is not.
        mkdirSync(join(main, '.git', 'modules'));
        expect(effective(main, [join(main, '.gitmodules')])).toEqual(['', '']);
    });
});

describe('removeIfMountPoint', () => {
    it('removes an empty 0444 file and an empty directory, nothing else', () => {
        const mountFile = join(root, 'm');
        mountPointFile(mountFile);
        expect(removeIfMountPoint(mountFile)).toBe(true);
        expect(existsSync(mountFile)).toBe(false);

        mkdirSync(join(root, 'd'));
        expect(removeIfMountPoint(join(root, 'd'))).toBe(true);

        writeFileSync(join(root, 'mine'), '');
        expect(removeIfMountPoint(join(root, 'mine'))).toBe(false); // 0644: the user's own
        writeFileSync(join(root, 'full'), 'x');
        chmodSync(join(root, 'full'), 0o444);
        expect(removeIfMountPoint(join(root, 'full'))).toBe(false);
        mkdirSync(join(root, 'dd'));
        writeFileSync(join(root, 'dd', 'f'), '');
        expect(removeIfMountPoint(join(root, 'dd'))).toBe(false);
        expect(removeIfMountPoint(join(root, 'missing'))).toBe(false);
        expect([...readdirSync(root)].sort()).toEqual(['dd', 'full', 'mine']);
    });
});

describe.skipIf(!linux)('owner liveness', () => {
    it('knows a live pid, a dead pid and a recycled pid', () => {
        expect(isOwnerAlive({ pid: process.pid, startTime: processStartTime(process.pid) })).toBe(true);
        expect(isOwnerAlive({ pid: process.pid })).toBe(true);
        expect(isOwnerAlive({ pid: process.pid, startTime: '1' })).toBe(false);
        expect(isOwnerAlive({ pid: deadPid() })).toBe(false);
    });
});

describe('sweepStaleMountPoints', () => {
    function writeState(stateDir: string, name: string, state: object): string {
        mkdirSync(stateDir, { recursive: true });
        const file = join(stateDir, `${name}.json`);
        writeFileSync(file, JSON.stringify({ version: 1, ...state }));
        return file;
    }

    it('removes what a dead owner left while it still looks like a mount point, and keeps the rest', () => {
        const stateDir = join(root, 'state');
        const ws = join(root, 'ws');
        mkdirSync(join(ws, '.claude'), { recursive: true });
        mountPointFile(join(ws, '.bashrc'));
        writeFileSync(join(ws, '.env'), 'SECRET=1'); // the user filled it in since
        chmodSync(join(ws, '.env'), 0o444);
        writeFileSync(join(ws, 'real'), '');
        const file = writeState(stateDir, 'dead', {
            pid: deadPid(),
            paths: [join(ws, '.claude'), join(ws, '.bashrc'), join(ws, '.env'), join(ws, 'real'), join(ws, 'gone'), 'relative', '/a/../b'],
        });

        expect(sweepStaleMountPoints(stateDir).sort()).toEqual([join(ws, '.bashrc'), join(ws, '.claude')].sort());
        expect([...readdirSync(ws)].sort()).toEqual(['.env', 'real']);
        expect(existsSync(file)).toBe(false);
    });

    it.skipIf(!linux)('ends the socat of a dead owner, not that of a live one or any other process', async () => {
        const stateDir = join(root, 'state');
        const [dead, live] = [join(root, 'dead.sock'), join(root, 'live.sock')];
        const listen = (name: string, socket: string) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', `UNIX-LISTEN:${socket},fork`], { argv0: name, stdio: 'ignore' });
        const orphan = listen('socat', dead);
        const others = [listen('socat', live), listen('socat', `${dead}2`), listen('node', dead)];
        try {
            await Promise.all([orphan, ...others].map((child) => new Promise((resolve) => child.once('spawn', resolve))));
            writeState(stateDir, 'dead', { pid: deadPid(), bridgeSockets: [dead], paths: [] });
            writeState(stateDir, 'live', { pid: process.pid, bridgeSockets: [live], paths: [] });
            const kill = vi.spyOn(process, 'kill');

            sweepStaleMountPoints(stateDir);

            // Signal 0 only asks whether an owner is alive.
            expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[orphan.pid, 'SIGTERM']]);
        } finally {
            vi.restoreAllMocks();
            [orphan, ...others].forEach((child) => child.kill('SIGKILL'));
        }
    });

    it('leaves a live owner alone', () => {
        const stateDir = join(root, 'state');
        mountPointFile(join(root, 'f'));
        const file = writeState(stateDir, 'live', { pid: process.pid, paths: [join(root, 'f')] });
        expect(sweepStaleMountPoints(stateDir)).toEqual([]);
        expect(existsSync(join(root, 'f'))).toBe(true);
        expect(existsSync(file)).toBe(true);
    });

    it('removes the dead owner\'s excludes directory, but only a happy-sandbox-git-* directory of the temp dir', () => {
        const stateDir = join(root, 'state');
        const own = mkdtempSync(join(tmpdir(), 'happy-sandbox-git-'));
        writeFileSync(join(own, 'excludes'), 'x');
        const other = join(root, 'precious');
        mkdirSync(other);
        writeFileSync(join(other, 'keep'), 'x');
        writeState(stateDir, 'a', { pid: deadPid(), excludesDir: own, paths: [] });
        writeState(stateDir, 'b', { pid: deadPid(), excludesDir: other, paths: [] });
        sweepStaleMountPoints(stateDir);
        expect(existsSync(own)).toBe(false);
        expect(existsSync(join(other, 'keep'))).toBe(true);
    });

    it('ignores files that are not valid records', () => {
        const stateDir = join(root, 'state');
        mkdirSync(stateDir);
        writeFileSync(join(stateDir, 'junk.json'), '{nope');
        writeFileSync(join(stateDir, 'old.json'), JSON.stringify({ version: 2, pid: deadPid(), paths: [] }));
        expect(sweepStaleMountPoints(stateDir)).toEqual([]);
        expect(readdirSync(stateDir).sort()).toEqual(['junk.json', 'old.json']);
    });
});

describe('startMountLitterTracker', () => {
    const wrappedFor = (ws: string, names: string[]): string =>
        `bwrap --ro-bind / / --bind ${ws} ${ws} ${names.map((name) => `--ro-bind /dev/null ${join(ws, name)}`).join(' ')} --ro-bind /tmp/e ${join(ws, '.claude')} --dev /dev -- /usr/bin/sh -c true`;

    it('does nothing off Linux', () => {
        expect(startMountLitterTracker(root, { stateDir: join(root, 'state'), platform: 'darwin' })).toBe(NOOP_MOUNT_LITTER);
    });

    it.skipIf(!hasGit)('keeps mount points out of git status inside the sandbox env, with the user\'s excludes kept, and cleans up', () => {
        const ws = join(root, 'ws');
        initRepo(ws);
        mkdirSync(join(root, 'xdg', 'git'), { recursive: true });
        writeFileSync(join(root, 'xdg', 'git', 'ignore'), '*.mine');
        const stateDir = join(root, 'state');
        const tracker = startMountLitterTracker(ws, { stateDir });

        const wrapped = wrappedFor(ws, ['.bashrc', '.env', '.vscode']);
        tracker.noteWrapped(wrapped);
        // The record exists before the runtime creates anything.
        const record = JSON.parse(readFileSync(join(stateDir, `${process.pid}.json`), 'utf8'));
        expect(record.paths).toEqual(['.bashrc', '.env', '.vscode', '.claude'].map((name) => join(ws, name)));

        for (const name of ['.bashrc', '.env', '.vscode']) {
            mountPointFile(join(ws, name));
        }
        mkdirSync(join(ws, '.claude'));
        writeFileSync(join(ws, 'x.mine'), '');
        writeFileSync(join(ws, 'new.txt'), '');
        const plain = { XDG_CONFIG_HOME: join(root, 'nowhere') };

        expect(gitStatus(ws, plain).split('\n').filter(Boolean).map((line) => line.slice(3)).sort()).toEqual(['.bashrc', '.env', '.vscode', 'new.txt', 'x.mine']);
        const env = tracker.withGitEnv({ PATH: '/bin' });
        expect(gitStatus(ws, { ...plain, ...env })).toBe('?? new.txt\n'); // x.mine stays hidden: the user's excludes were carried over

        tracker.finish();
        expect([...readdirSync(ws)].sort()).toEqual(['.git', 'new.txt', 'x.mine']);
        expect(existsSync(join(stateDir, `${process.pid}.json`))).toBe(false);
        expect(existsSync(env.GIT_CONFIG_VALUE_0!)).toBe(false);
    });

    it.skipIf(!hasGit)('does not list paths that already exist (the user\'s own) and keeps them on finish', () => {
        const ws = join(root, 'ws');
        initRepo(ws);
        writeFileSync(join(ws, '.bashrc'), 'mine');
        const stateDir = join(root, 'state');
        const tracker = startMountLitterTracker(ws, { stateDir });
        tracker.noteWrapped(wrappedFor(ws, ['.bashrc', '.env']));
        expect(JSON.parse(readFileSync(join(stateDir, `${process.pid}.json`), 'utf8')).paths).toEqual([join(ws, '.env'), join(ws, '.claude')]);
        const env = tracker.withGitEnv({});
        expect(readFileSync(env.GIT_CONFIG_VALUE_0!, 'utf8')).not.toContain('/.bashrc');
        tracker.finish();
        expect(readFileSync(join(ws, '.bashrc'), 'utf8')).toBe('mine');
    });

    it.skipIf(!hasGit || !linux)('hides mount points another live sandbox made in the same tree and sweeps a dead session at start', () => {
        const ws = join(root, 'ws');
        initRepo(ws);
        const stateDir = join(root, 'state');
        mkdirSync(stateDir);
        // A live sibling (our own pid under another file name) owns .env; a dead one left .zshrc.
        mountPointFile(join(ws, '.env'));
        mountPointFile(join(ws, '.zshrc'));
        writeFileSync(join(stateDir, 'sibling.json'), JSON.stringify({ version: 1, pid: process.ppid, paths: [join(ws, '.env')] }));
        writeFileSync(join(stateDir, 'dead.json'), JSON.stringify({ version: 1, pid: deadPid(), paths: [join(ws, '.zshrc')] }));

        const tracker = startMountLitterTracker(ws, { stateDir, pid: process.pid });
        expect(existsSync(join(ws, '.zshrc'))).toBe(false);
        expect(existsSync(join(stateDir, 'dead.json'))).toBe(false);
        tracker.noteWrapped(wrappedFor(ws, ['.env', '.bashrc']));
        mountPointFile(join(ws, '.bashrc'));
        expect(gitStatus(ws, tracker.withGitEnv({}))).toBe('');
        tracker.finish();
        expect(existsSync(join(ws, '.env'))).toBe(true); // the sibling's, still running
        expect(existsSync(join(ws, '.bashrc'))).toBe(false);
    });

    it('survives an unwritable state directory', () => {
        writeFileSync(join(root, 'file'), '');
        const tracker = startMountLitterTracker(root, { stateDir: join(root, 'file', 'state') });
        expect(() => tracker.noteWrapped(`bwrap --ro-bind /dev/null ${join(root, 'x')} -- true`)).not.toThrow();
        expect(tracker.withGitEnv({}).GIT_CONFIG_COUNT).toBe('1');
        tracker.finish();
    });
});
