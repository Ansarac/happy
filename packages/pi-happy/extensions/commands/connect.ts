import { randomUUID } from 'node:crypto';

import type { UserMessage } from '@slopus/happy-wire';

import type { InboundAttachmentOutcome } from '../attachments';
import type { PiHappyCredentials } from '../credentials';
import { loadConnectionInputs } from '../connection';
import { SessionTicketError, type SessionTicketState } from '../session-ticket';
import type { PiHappySettings } from '../settings';
import { HappySessionClient } from '../happy-session-client';
import type { HappySessionClientLike } from '../offline-stub';
import { readSandboxInfo } from '../sandbox-note';
import { buildInitialAgentState, buildSessionMetadata, daemonReportTarget, notifyDaemonSessionStarted, readGitRepoPath } from '../session-lifecycle';
import { collectMetadataPatch } from '../metadata-sync';
import { registerInboundMessageBridge, type InboundSerializer } from '../inbound-messages';
import { killPiSession } from '../session-shutdown';
import type { ConnectionUIManager } from '../ui';
import { STATUS_NOT_LOGGED_IN, STATUS_DISCONNECTED, STATUS_TICKET_FAILED } from '../ui';
import type { PiHappyConfig, PiHappyExtensionContext, PiHappyLiveRefs } from '../types';
import { ConnectionState } from '../types';
import { describeError, logger } from '../../vendor/logger';

import packageJson from '../../package.json';

export interface ConnectDependencies {
  /** Live pi/ctx for callbacks that outlive this command (abort, kill, inbound bridge). */
  live: PiHappyLiveRefs;
  uiManager: ConnectionUIManager;
  /**
   * Archive and close the active session (bounded, never throws), close its open
   * turn, and clear the client, mapper and keepalive. Same path as quit and /new.
   */
  shutdownActiveSession: () => Promise<void>;
  /** Queue a phone message that arrives while no pi is live; see the inbound bridge. */
  deferInboundMessage: (message: UserMessage, attachments?: ReadonlyArray<Promise<InboundAttachmentOutcome>>) => void;
  /** Shared with the other bridges and the deferred-message drain, so phone messages stay ordered. */
  inboundSerializer?: InboundSerializer;
  /** Whether the daemon started this pi process (read once at startup, see index.ts). */
  startedByDaemon?: () => boolean;
  getClient: () => HappySessionClientLike | null;
  setClient: (client: HappySessionClientLike | null) => void;
  /** The session ticket the daemon gave this pi; null in file mode (see session-ticket.ts). */
  getSessionTicket?: () => SessionTicketState | null;
  getConfig: () => PiHappyConfig | null;
  setConfig: (config: PiHappyConfig) => void;
  getSettings: () => PiHappySettings | null;
  setSettings: (settings: PiHappySettings) => void;
  getCredentials: () => PiHappyCredentials | null;
  setCredentials: (credentials: PiHappyCredentials | null) => void;
  setAuthenticated: (value: boolean) => void;
  onClientReady: (client: HappySessionClientLike) => void;
}

/**
 * Handle /happy-disconnect: gracefully close the current Happy session
 * without clearing credentials.
 */
export async function handleDisconnectCommand(
  deps: ConnectDependencies,
  ctx: Pick<PiHappyExtensionContext, 'hasUI' | 'ui'>,
): Promise<void> {
  const client = deps.getClient();
  if (!client) {
    if (ctx.hasUI) {
      ctx.ui.notify?.('📱 Happy: No active session to disconnect', 'info');
    }
    return;
  }

  await deps.shutdownActiveSession();

  if (ctx.hasUI) {
    ctx.ui.notify?.('📱 Happy: Disconnected', 'info');
  }
}

/**
 * Handle /happy-connect: re-establish connection if disconnected.
 */
export async function handleConnectCommand(
  deps: ConnectDependencies,
  ctx: PiHappyExtensionContext,
): Promise<void> {
  const existingClient = deps.getClient();
  if (existingClient) {
    const state = existingClient.getConnectionState();
    if (state === ConnectionState.Connected || state === ConnectionState.Connecting) {
      if (ctx.hasUI) {
        ctx.ui.notify?.('📱 Happy: Already connected', 'info');
      }
      return;
    }

    // Disconnected or Offline: this client is still registered and still routes
    // phone messages into pi. Archive and close it before creating the next
    // session, otherwise two sessions would deliver to the same pi.
    await deps.shutdownActiveSession();
  }

  let inputs;
  try {
    inputs = await loadConnectionInputs(deps.getSessionTicket?.() ?? null);
  } catch (error) {
    // Ticket mode only: loud, and no fallback to the files the sandbox hides.
    deps.setAuthenticated(false);
    const reason = error instanceof SessionTicketError ? error.message : 'unexpected error';
    logger.error('could not get credentials from the Happy daemon', reason);
    deps.uiManager.setStatusDirect(STATUS_TICKET_FAILED);
    if (ctx.hasUI) {
      ctx.ui.notify?.(`${STATUS_TICKET_FAILED}: ${reason}. Start a new session from the app.`, 'error');
    }
    return;
  }
  const { config, credentials, settings } = inputs;
  deps.setConfig(config);
  deps.setSettings(settings);

  if (!credentials) {
    deps.setAuthenticated(false);
    deps.uiManager.setStatusDirect(STATUS_NOT_LOGGED_IN);
    if (ctx.hasUI) {
      ctx.ui.notify?.(STATUS_NOT_LOGGED_IN, 'info');
    }
    return;
  }

  deps.setCredentials(credentials);
  deps.setAuthenticated(true);

  const metadataPatch = collectMetadataPatch(deps.live.getPi(), ctx);
  const gitRepoPath = await readGitRepoPath(ctx.cwd);
  const metadata = buildSessionMetadata(ctx, config, settings, packageJson.version, metadataPatch, deps.startedByDaemon?.() === true, gitRepoPath, readSandboxInfo());

  try {
    // The offline stub this call returns; a recovery that lands after the session
    // was replaced or closed must not be adopted.
    const created: { stub: HappySessionClientLike | null } = { stub: null };

    const client = await HappySessionClient.createWithOfflineFallback(
      credentials,
      {
        serverUrl: config.serverUrl,
        cwd: ctx.cwd,
        onAbort: () => deps.live.getCtx().abort(),
        onShutdown: () => killPiSession(deps.live.getCtx()),
        onSessionSwap: async recovered => {
          if (!created.stub || deps.getClient() !== created.stub) {
            return;
          }

          deps.setClient(recovered);
          deps.uiManager.updateSessionId(recovered.sessionId);
          deps.uiManager.notifyReconnected();
          try {
            await notifyDaemonSessionStarted(daemonReportTarget(config), recovered.sessionId, recovered.getMetadata());
          } catch (error) {
            logger.warn('failed to notify daemon after reconnect', describeError(error));
          }
        },
      },
      randomUUID(),
      metadata,
      buildInitialAgentState(),
    );

    created.stub = client;
    deps.setClient(client);
    deps.uiManager.resetStats();
    deps.uiManager.attach(client);
    deps.onClientReady(client);

    registerInboundMessageBridge(client, deps.live, {
      onSuccess: () => {
        deps.uiManager.recordReceived();
        deps.uiManager.notifyMobileMessage();
      },
      onDeferred: (message, attachments) => deps.deferInboundMessage(message, attachments),
      serializer: deps.inboundSerializer,
    });

    try {
      await notifyDaemonSessionStarted(daemonReportTarget(config), client.sessionId, client.getMetadata());
    } catch (error) {
      logger.warn('failed to notify daemon on connect', describeError(error));
    }

    if (ctx.hasUI) {
      ctx.ui.notify?.('📱 Happy: Connected', 'info');
    }
  } catch (error) {
    logger.error('failed to create Happy session during connect', describeError(error));
    if (ctx.hasUI) {
      ctx.ui.notify?.('📱 Happy: Connection failed', 'error');
    }
  }
}
