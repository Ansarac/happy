import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { PiHappyConfig } from './types';
import type { SessionTicketConnection } from './session-ticket';

export const DEFAULT_HAPPY_SERVER_URL = 'https://api.cluster-fluster.com';

function resolveHappyHomeDir(): string {
  if (process.env.HAPPY_HOME_DIR) {
    return process.env.HAPPY_HOME_DIR.replace(/^~/, homedir());
  }

  return join(homedir(), '.happy');
}

/** Same lookup as happy-cli's configuration.ts: a non-empty string or nothing. */
function readSettingsStringSync(settingsFile: string, key: 'serverUrl'): string | undefined {
  try {
    if (!existsSync(settingsFile)) return undefined;
    const value = JSON.parse(readFileSync(settingsFile, 'utf8'))?.[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Configuration of a ticket-mode pi: everything comes from the daemon's
 * answer, and nothing under the happy home directory is read. The file paths
 * are only the names the metadata and /happy-status mention.
 */
export function loadTicketConfig(connection: SessionTicketConnection): PiHappyConfig {
  const happyHomeDir = resolveHappyHomeDir();
  return {
    serverUrl: connection.serverUrl,
    happyHomeDir,
    privateKeyFile: join(happyHomeDir, 'access.key'),
    settingsFile: join(happyHomeDir, 'settings.json'),
    daemonStateFile: join(happyHomeDir, 'daemon.control.json'),
    legacyDaemonStateFile: join(happyHomeDir, 'daemon.state.json'),
    ticket: {
      daemonPort: connection.daemonPort,
      reportToken: connection.reportToken,
      ...(connection.hostPid ? { hostPid: connection.hostPid } : {}),
    },
  };
}

/**
 * Server URL precedence matches happy-cli: HAPPY_SERVER_URL env, then
 * `serverUrl` in $HAPPY_HOME_DIR/settings.json, then the upstream default.
 */
export function loadConfig(): PiHappyConfig {
  const happyHomeDir = resolveHappyHomeDir();
  const settingsFile = join(happyHomeDir, 'settings.json');

  return {
    serverUrl:
      process.env.HAPPY_SERVER_URL ||
      readSettingsStringSync(settingsFile, 'serverUrl') ||
      DEFAULT_HAPPY_SERVER_URL,
    happyHomeDir,
    privateKeyFile: join(happyHomeDir, 'access.key'),
    settingsFile,
    daemonStateFile: join(happyHomeDir, 'daemon.control.json'),
    legacyDaemonStateFile: join(happyHomeDir, 'daemon.state.json'),
  };
}
