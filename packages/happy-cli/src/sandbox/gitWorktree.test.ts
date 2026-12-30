import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSandboxRuntimeConfig } from './config';
import { linkedWorktreeGitAccess } from './gitWorktree';
import type { SandboxConfig } from '@/persistence';

function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], {
        cwd,
        stdio: 'ignore',
    });
}

let root: string;
let main: string;
let worktree: string;

beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'happy-git-worktree-')));
    main = join(root, 'repo');
    worktree = join(main, '.worktrees', 'review');
    mkdirSync(main);
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'review', worktree);
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

describe('linkedWorktreeGitAccess', () => {
    it('grants the main checkout .git to a session in a linked worktree, hooks and config read-only', () => {
        const access = linkedWorktreeGitAccess(worktree);
        const common = join(main, '.git');
        expect(access).toEqual({
            commonDir: common,
            allowWrite: [common],
            denyWrite: [join(common, 'hooks'), join(common, 'config')],
        });
    });

    it('finds the worktree from a directory inside it', () => {
        const nested = join(worktree, 'tools', 'x');
        mkdirSync(nested, { recursive: true });
        expect(linkedWorktreeGitAccess(nested)?.commonDir).toBe(join(main, '.git'));
    });

    it('also works for a worktree outside the main checkout', () => {
        const outside = join(root, 'repo-review');
        git(main, 'worktree', 'add', '-q', '-b', 'outside', outside);
        expect(linkedWorktreeGitAccess(outside)?.commonDir).toBe(join(main, '.git'));
    });

    it('denies existing config.worktree files and submodule repositories', () => {
        const common = join(main, '.git');
        writeFileSync(join(common, 'config.worktree'), '');
        writeFileSync(join(common, 'worktrees', 'review', 'config.worktree'), '');
        mkdirSync(join(common, 'modules'));
        expect(linkedWorktreeGitAccess(worktree)?.denyWrite).toEqual([
            join(common, 'hooks'),
            join(common, 'config'),
            join(common, 'config.worktree'),
            join(common, 'worktrees', 'review', 'config.worktree'),
            join(common, 'modules'),
        ]);
    });

    it('gives nothing to the main checkout or a directory outside any repository', () => {
        expect(linkedWorktreeGitAccess(main)).toBeNull();
        // Not under root: the test scratch directory is inside this repository.
        expect(linkedWorktreeGitAccess('/')).toBeNull();
    });

    it('refuses a .git file that points at another worktree (no backlink)', () => {
        const forged = join(root, 'forged');
        mkdirSync(forged);
        writeFileSync(join(forged, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'review')}\n`);
        expect(linkedWorktreeGitAccess(forged)).toBeNull();
    });

    it('refuses a .git file whose git directory is not <common>/worktrees/<name>', () => {
        const separate = join(root, 'separate');
        mkdirSync(separate);
        writeFileSync(join(separate, '.git'), `gitdir: ${join(main, '.git')}\n`);
        expect(linkedWorktreeGitAccess(separate)).toBeNull();
    });

    it('refuses a dangling or malformed .git file', () => {
        const broken = join(root, 'broken');
        mkdirSync(broken);
        writeFileSync(join(broken, '.git'), 'not a pointer\n');
        expect(linkedWorktreeGitAccess(broken)).toBeNull();
        writeFileSync(join(broken, '.git'), `gitdir: ${join(root, 'missing')}\n`);
        expect(linkedWorktreeGitAccess(broken)).toBeNull();
    });
});

describe('buildSandboxRuntimeConfig in a linked worktree', () => {
    const config: SandboxConfig = {
        enabled: true,
        sessionIsolation: 'strict',
        customWritePaths: [],
        denyReadPaths: [],
        extraWritePaths: [],
        denyWritePaths: ['.env'],
        networkMode: 'allowed',
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: true,
        allowEnv: [],
    };

    it('adds the common git directory to allowWrite and its hooks and config to denyWrite', () => {
        const common = join(main, '.git');
        const filesystem = buildSandboxRuntimeConfig(config, worktree).filesystem;
        expect(filesystem?.allowWrite).toContain(common);
        expect(filesystem?.denyWrite).toEqual([join(worktree, '.env'), join(common, 'hooks'), join(common, 'config')]);
    });

    it('leaves a main checkout session as before', () => {
        const filesystem = buildSandboxRuntimeConfig(config, main).filesystem;
        expect(filesystem?.allowWrite).not.toContain(join(main, '.git'));
        expect(filesystem?.denyWrite).toEqual([join(main, '.env')]);
    });
});
