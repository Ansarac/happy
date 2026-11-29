import type { ConnectionUIManager } from '../ui';
import { getConnectionStatusLabel } from '../ui';
import type { PiHappyConfig, PiHappyExtensionContext } from '../types';
import type { PiHappySettings } from '../settings';

export interface HappyStatusInfo {
  authenticated: boolean;
  serverUrl: string;
  sessionId: string | null;
  connectionState: string;
  messagesSent: number;
  messagesReceived: number;
  machineId: string | undefined;
  connectedSince: number | null;
  /** The extension is switched off by --no-happy; nothing else here is meaningful. */
  disabled?: boolean;
  /** Opt-in is off: nothing is connected and nothing will be until --happy, PI_HAPPY=1 or /happy-connect. */
  dormant?: boolean;
}

/**
 * Gather Happy connection status information for display.
 */
export function gatherStatusInfo(
  uiManager: ConnectionUIManager | null,
  config: PiHappyConfig | null,
  settings: PiHappySettings | null,
  authenticated: boolean,
): HappyStatusInfo {
  const currentState = uiManager?.getCurrentState();
  const stats = uiManager?.stats;

  return {
    authenticated,
    serverUrl: config?.serverUrl ?? '(unknown)',
    sessionId: uiManager?.getSessionId() ?? null,
    connectionState: currentState
      ? getConnectionStatusLabel(currentState)
      : '(not started)',
    messagesSent: stats?.messagesSent ?? 0,
    messagesReceived: stats?.messagesReceived ?? 0,
    machineId: settings?.machineId,
    connectedSince: stats?.connectedSince ?? null,
  };
}

/**
 * Format status info into human-readable lines.
 */
export function formatStatusLines(info: HappyStatusInfo): string[] {
  if (info.disabled) {
    return ['Happy is disabled by --no-happy; the extension is not running.'];
  }

  if (info.dormant) {
    return ['Happy is dormant: start with --happy or run /happy-connect'];
  }

  const lines: string[] = [];

  lines.push(`Auth:       ${info.authenticated ? 'Logged in' : 'Not logged in'}`);
  lines.push(`Server:     ${info.serverUrl}`);
  lines.push(`Session:    ${info.sessionId ?? '(none)'}`);
  lines.push(`State:      ${info.connectionState}`);
  lines.push(`Messages:   sent=${info.messagesSent}, received=${info.messagesReceived}`);
  lines.push(`Machine ID: ${info.machineId ?? '(unknown)'}`);

  if (info.connectedSince !== null) {
    const since = new Date(info.connectedSince).toISOString();
    lines.push(`Connected:  ${since}`);
  }

  return lines;
}

/**
 * Handle the /happy-status command.
 */
export function handleStatusCommand(
  uiManager: ConnectionUIManager | null,
  config: PiHappyConfig | null,
  settings: PiHappySettings | null,
  authenticated: boolean,
  ctx: Pick<PiHappyExtensionContext, 'hasUI' | 'ui'>,
  disabled = false,
  dormant = false,
): void {
  const info: HappyStatusInfo = { ...gatherStatusInfo(uiManager, config, settings, authenticated), disabled, dormant };
  const lines = formatStatusLines(info);
  const text = lines.join('\n');

  if (ctx.hasUI) {
    ctx.ui.notify?.(text, 'info');
  }
}
