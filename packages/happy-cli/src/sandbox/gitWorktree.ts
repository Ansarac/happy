/**
 * Git access for a session started in a linked worktree (`git worktree add`).
 *
 * A linked worktree keeps its index, HEAD and logs in `<common>/worktrees/<name>/`
 * and shares objects and refs in `<common>`, the main checkout's `.git`. That
 * directory lies outside the session directory, so without this every write git
 * makes (add, commit, rebase) fails on a read-only file system.
 *
 * The session gets `<common>` writable on the terms the sandbox runtime gives a
 * `.git` directory in the session directory: hooks and config stay read-only,
 * because git runs them, and so their content, outside the sandbox the next time
 * anyone uses the repository. The runtime only protects the `.git` of the session
 * directory itself, so these denies are ours to add (they also close the same
 * hole when a configured write path already covers the main checkout).
 *
 * The `.git` file is trusted only as far as git's own layout confirms it: the
 * admin directory must be `<common>/worktrees/<name>` and its `gitdir` file must
 * point back at that `.git` file. A `.git` file written by another sandboxed
 * session cannot point here at someone else's repository, whose backlinks it
 * cannot rewrite. Anything else (a submodule, `--separate-git-dir`) gets nothing.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

export interface LinkedWorktreeGitAccess {
    /** The repository's common git directory (`<main checkout>/.git`). */
    commonDir: string;
    allowWrite: string[];
    denyWrite: string[];
}

function readText(path: string): string | undefined {
    try {
        return readFileSync(path, 'utf8');
    } catch {
        return undefined;
    }
}

function realPath(path: string): string | undefined {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
}

function isDirectory(path: string): boolean {
    try {
        return lstatSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** The nearest `.git` at or above `start`: its path and whether it is a file (a linked worktree's pointer). */
function findDotGit(start: string): { path: string; isFile: boolean } | undefined {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
        const candidate = join(dir, '.git');
        try {
            const stat = lstatSync(candidate);
            if (stat.isFile() || stat.isDirectory()) {
                return { path: candidate, isFile: stat.isFile() };
            }
        } catch {
            // Not here; keep looking upwards.
        }
        if (dirname(dir) === dir) {
            return undefined;
        }
    }
}

/** `gitdir: <path>` of a `.git` file, resolved against the file's directory. */
export function gitDirFromFile(dotGitFile: string): string | undefined {
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readText(dotGitFile) ?? '');
    if (!match) {
        return undefined;
    }
    return isAbsolute(match[1]) ? match[1] : resolve(dirname(dotGitFile), match[1]);
}

/**
 * Write access to the shared git directory for a session in a linked worktree,
 * or null when `sessionPath` is not inside one (or its layout does not check out).
 */
export function linkedWorktreeGitAccess(sessionPath: string, home: string = homedir()): LinkedWorktreeGitAccess | null {
    const dotGit = findDotGit(sessionPath);
    if (!dotGit?.isFile) {
        return null;
    }
    const pointed = gitDirFromFile(dotGit.path);
    const gitDir = pointed && realPath(pointed);
    const dotGitReal = realPath(dotGit.path);
    if (!gitDir || !dotGitReal || !isDirectory(gitDir)) {
        return null;
    }

    // Git's layout for a linked worktree: <common>/worktrees/<name>, with <common> a repository.
    const commonDir = dirname(dirname(gitDir));
    if (basename(dirname(gitDir)) !== 'worktrees'
        || !existsSync(join(commonDir, 'HEAD'))
        || !isDirectory(join(commonDir, 'objects'))
        || !isDirectory(join(commonDir, 'refs'))) {
        return null;
    }
    // ... whose admin directory points back at this very .git file.
    const backlink = readText(join(gitDir, 'gitdir'))?.trim();
    if (!backlink || realPath(isAbsolute(backlink) ? backlink : resolve(gitDir, backlink)) !== dotGitReal) {
        return null;
    }
    // Belt and braces: never hand out the file system root or the home directory.
    if (commonDir === '/' || commonDir === resolve(home)) {
        return null;
    }

    const worktreeConfigs = (() => {
        try {
            return readdirSync(join(commonDir, 'worktrees'))
                .map((name) => join(commonDir, 'worktrees', name, 'config.worktree'));
        } catch {
            return [];
        }
    })();

    return {
        commonDir,
        allowWrite: [commonDir],
        denyWrite: [
            // Always, present or not: a hooks directory created from inside would be run outside.
            join(commonDir, 'hooks'),
            join(commonDir, 'config'),
            // Read only when extensions.worktreeConfig is set, which takes writing `config`;
            // the existing ones are denied, absent ones are not worth a placeholder in .git.
            ...[join(commonDir, 'config.worktree'), ...worktreeConfigs].filter((path) => existsSync(path)),
            // Submodule repositories, each with hooks and config of its own.
            ...[join(commonDir, 'modules')].filter((path) => existsSync(path)),
        ],
    };
}
