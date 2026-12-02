import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import axios from 'axios';

import type { PiHappySettings } from './settings';
import type { HappySessionAgentState, HappySessionMetadata } from './happy-session-client';
import type { PiHappyConfig, PiHappyExtensionContext } from './types';
import type { PiHappyMetadataPatch } from './metadata-sync';

export const KEEPALIVE_INTERVAL_MS = 2_000;

export type DaemonStateFile = {
  httpPort?: number;
};

export type PiHappyRuntimeSession = {
  keepAliveTimer: ReturnType<typeof setInterval> | null;
  thinking: boolean;
};

const execFileAsync = promisify(execFile);

/** Longest the git lookup at connect may take before the field is left out. */
export const GIT_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * The main checkout of the linked git worktree [cwd] lies in, or undefined when
 * [cwd] is a main checkout, a bare repository's worktree, outside git, or git
 * fails. Published as `gitRepoPath` so the app groups a worktree outside
 * `<repo>/.dev/worktree/` under its repository.
 */
export async function readGitRepoPath(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
      { cwd, timeout: GIT_LOOKUP_TIMEOUT_MS, windowsHide: true },
    );
    const [gitDir, commonDir] = stdout.split(/\r?\n/).map(line => line.trim());
    if (!gitDir || !commonDir || gitDir === commonDir || path.basename(commonDir) !== '.git') {
      return undefined;
    }
    return path.dirname(commonDir);
  } catch {
    return undefined;
  }
}

export function buildInitialAgentState(): HappySessionAgentState {
  return {
    controlledByUser: false,
  };
}

export function buildSessionMetadata(
  ctx: Pick<PiHappyExtensionContext, 'cwd'>,
  config: PiHappyConfig,
  settings: PiHappySettings,
  packageVersion: string,
  metadataPatch: PiHappyMetadataPatch,
  /**
   * The daemon starts pi with HAPPY_STARTED_BY=daemon; the extension reads that
   * once at startup (see index.ts) and passes the result here.
   */
  daemon: boolean,
  /** readGitRepoPath(ctx.cwd); omitted, never null, when undefined. */
  gitRepoPath?: string,
): HappySessionMetadata {
  return {
    path: ctx.cwd,
    host: os.hostname(),
    version: packageVersion,
    os: os.platform(),
    machineId: settings.machineId,
    homeDir: os.homedir(),
    happyHomeDir: config.happyHomeDir,
    happyLibDir: '',
    happyToolsDir: '',
    startedFromDaemon: daemon,
    hostPid: process.pid,
    startedBy: daemon ? 'daemon' : 'terminal',
    lifecycleState: 'running',
    lifecycleStateSince: Date.now(),
    flavor: 'pi',
    sandbox: null,
    dangerouslySkipPermissions: null,
    ...(gitRepoPath ? { gitRepoPath } : {}),
    ...metadataPatch,
  };
}

export async function readDaemonPort(daemonStateFile: string): Promise<number | undefined> {
  try {
    const raw = await readFile(daemonStateFile, 'utf8');
    const parsed = JSON.parse(raw) as DaemonStateFile;
    return typeof parsed.httpPort === 'number' && Number.isFinite(parsed.httpPort)
      ? parsed.httpPort
      : undefined;
  } catch {
    return undefined;
  }
}

export async function notifyDaemonSessionStarted(
  daemonStateFile: string,
  sessionId: string,
  metadata: HappySessionMetadata,
): Promise<boolean> {
  const daemonPort = await readDaemonPort(daemonStateFile);
  if (!daemonPort) {
    return false;
  }

  await axios.post(`http://127.0.0.1:${daemonPort}/session-started`, {
    sessionId,
    metadata,
  }, {
    timeout: 5_000,
  });
  return true;
}

export function startKeepAliveLoop(
  session: PiHappyRuntimeSession,
  callback: () => void,
  intervalMs: number = KEEPALIVE_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  stopKeepAliveLoop(session);
  const timer = setInterval(callback, intervalMs);
  timer.unref?.();
  session.keepAliveTimer = timer;
  return timer;
}

export function stopKeepAliveLoop(session: PiHappyRuntimeSession): void {
  if (session.keepAliveTimer) {
    clearInterval(session.keepAliveTimer);
    session.keepAliveTimer = null;
  }
}
