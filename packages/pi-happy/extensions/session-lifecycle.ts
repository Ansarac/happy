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
import { REPORT_TOKEN_HEADER } from './session-ticket';
import { sandboxMetadataFromInfo, type SandboxInfo } from './sandbox-note';

export const KEEPALIVE_INTERVAL_MS = 2_000;

export type DaemonStateFile = {
  httpPort?: number;
  controlToken?: string;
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
  /** readSandboxInfo(): set when the Happy sandbox wraps this pi, so the app shows the sandbox as enabled. */
  sandbox?: SandboxInfo,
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
    // Ticket mode: pi may run in its own pid namespace, so use the pid the daemon tracks.
    hostPid: config.ticket?.hostPid ?? process.pid,
    startedBy: daemon ? 'daemon' : 'terminal',
    lifecycleState: 'running',
    lifecycleStateSince: Date.now(),
    flavor: 'pi',
    sandbox: sandbox ? sandboxMetadataFromInfo(sandbox) : null,
    dangerouslySkipPermissions: null,
    ...(gitRepoPath ? { gitRepoPath } : {}),
    ...metadataPatch,
  };
}

async function readDaemonStateFile(daemonStateFile: string): Promise<{ port: number; controlToken?: string } | undefined> {
  try {
    const raw = await readFile(daemonStateFile, 'utf8');
    const parsed = JSON.parse(raw) as DaemonStateFile;
    if (typeof parsed.httpPort !== 'number' || !Number.isFinite(parsed.httpPort)) {
      return undefined;
    }
    return {
      port: parsed.httpPort,
      controlToken: typeof parsed.controlToken === 'string' && parsed.controlToken ? parsed.controlToken : undefined,
    };
  } catch {
    return undefined;
  }
}

/** The first of the files that holds a usable daemon port (happy-cli: daemon.control.json, then legacy daemon.state.json). */
async function readDaemonState(files: string | string[]): Promise<{ port: number; controlToken?: string } | undefined> {
  for (const file of typeof files === 'string' ? [files] : files) {
    const state = await readDaemonStateFile(file);
    if (state) return state;
  }
  return undefined;
}

export async function readDaemonPort(daemonStateFile: string | string[]): Promise<number | undefined> {
  return (await readDaemonState(daemonStateFile))?.port;
}

/** Where a terminal `pi --happy` finds the daemon: ticket mode's report target, else the state files in order. */
export function daemonReportTarget(config: PiHappyConfig): DaemonReportTarget | string[] {
  return config.ticket ?? [config.daemonStateFile, ...(config.legacyDaemonStateFile ? [config.legacyDaemonStateFile] : [])];
}

/** Ticket mode: report on the port the daemon handed over, authenticated by the report token. */
export type DaemonReportTarget = { daemonPort: number; reportToken: string };

/**
 * Tell the daemon about a session.
 *
 * With state file paths (a terminal `pi --happy`; the first usable one wins) the
 * port and the control token come from that file and the report carries the control token as
 * a bearer. With a report target (ticket mode) no file is read: the report
 * token header authenticates it.
 */
export async function notifyDaemonSessionStarted(
  target: string | string[] | DaemonReportTarget,
  sessionId: string,
  metadata: HappySessionMetadata,
): Promise<boolean> {
  let port: number;
  const headers: Record<string, string> = {};
  if (typeof target === 'string' || Array.isArray(target)) {
    const state = await readDaemonState(target);
    if (!state) {
      return false;
    }
    port = state.port;
    if (state.controlToken) {
      headers.Authorization = `Bearer ${state.controlToken}`;
    }
  } else {
    port = target.daemonPort;
    headers[REPORT_TOKEN_HEADER] = target.reportToken;
  }

  await axios.post(`http://127.0.0.1:${port}/session-started`, {
    sessionId,
    metadata,
  }, {
    timeout: 5_000,
    headers,
    // Loopback must not go through a sandbox or corporate proxy.
    proxy: false,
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
