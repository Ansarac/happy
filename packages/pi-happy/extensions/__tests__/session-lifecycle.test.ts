import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildSessionMetadata, readGitRepoPath } from '../session-lifecycle';

const config = { serverUrl: 'http://x', happyHomeDir: '/h', privateKeyFile: '', settingsFile: '', daemonStateFile: '' };
const build = (daemon: boolean) =>
  buildSessionMetadata({ cwd: '/p' }, config, { machineId: 'm' }, '1.0.0', { tools: [], slashCommands: [] }, daemon);

// Where the value comes from (HAPPY_STARTED_BY, read once and removed) is covered
// in event-wiring.test.ts.
describe('buildSessionMetadata startedBy', () => {
  it('is terminal when the daemon did not start pi', () => {
    expect(build(false)).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
  });

  it('is daemon when the daemon started pi', () => {
    expect(build(true)).toMatchObject({ startedFromDaemon: true, startedBy: 'daemon' });
  });

  it('does not read the environment itself', () => {
    const original = process.env.HAPPY_STARTED_BY;
    process.env.HAPPY_STARTED_BY = 'daemon';
    try {
      expect(build(false)).toMatchObject({ startedFromDaemon: false, startedBy: 'terminal' });
    } finally {
      if (original === undefined) {
        delete process.env.HAPPY_STARTED_BY;
      } else {
        process.env.HAPPY_STARTED_BY = original;
      }
    }
  });
});

describe('buildSessionMetadata hostPid', () => {
  const buildWith = (ticket?: { daemonPort: number; reportToken: string; hostPid?: number }) =>
    buildSessionMetadata({ cwd: '/p' }, { ...config, ...(ticket ? { ticket } : {}) }, { machineId: 'm' }, '1.0.0', { tools: [], slashCommands: [] }, true);

  it('is pi\'s own pid in file mode', () => {
    expect(buildWith().hostPid).toBe(process.pid);
  });

  it('is the pid the daemon handed over in ticket mode', () => {
    expect(buildWith({ daemonPort: 1, reportToken: 't', hostPid: 4242 }).hostPid).toBe(4242);
  });

  it('falls back to pi\'s own pid when the daemon gave none (console spawn, older daemon)', () => {
    expect(buildWith({ daemonPort: 1, reportToken: 't' }).hostPid).toBe(process.pid);
  });
});

describe('buildSessionMetadata gitRepoPath', () => {
  const withRepo = (gitRepoPath?: string) =>
    buildSessionMetadata({ cwd: '/w' }, config, { machineId: 'm' }, '1.0.0', { tools: [], slashCommands: [] }, false, gitRepoPath);

  it('is published when given', () => {
    expect(withRepo('/repo')).toMatchObject({ path: '/w', gitRepoPath: '/repo' });
  });

  it('is left out, never null, when not given', () => {
    expect(withRepo()).not.toHaveProperty('gitRepoPath');
  });
});

describe('readGitRepoPath', () => {
  let root: string;
  let repo: string;
  let worktree: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pi-happy-git-')));
    repo = path.join(root, 'repo');
    worktree = path.join(root, 'repo-review');
    execFileSync('git', ['init', '-q', repo]);
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', worktree, '-b', 'review');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is the main checkout for a linked worktree outside it', async () => {
    expect(await readGitRepoPath(worktree)).toBe(repo);
  });

  it('is the main checkout from a directory inside the worktree', async () => {
    mkdirSync(path.join(worktree, 'sub'), { recursive: true });
    expect(await readGitRepoPath(path.join(worktree, 'sub'))).toBe(repo);
  });

  it('is undefined in the main checkout', async () => {
    expect(await readGitRepoPath(repo)).toBeUndefined();
  });

  it('is undefined outside git', async () => {
    expect(await readGitRepoPath(root)).toBeUndefined();
  });
});
