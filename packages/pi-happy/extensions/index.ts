import { randomUUID } from 'node:crypto';

import type { SessionEnvelope, SessionTurnEndStatus } from '@slopus/happy-wire';

import packageJson from '../package.json';
import { loadConfig } from './config';
import type { PiHappyCredentials } from './credentials';
import { loadCredentials } from './credentials';
import { PiSessionMapper } from './event-mapper';
import { HappySessionClient } from './happy-session-client';
import { registerInboundMessageBridge } from './inbound-messages';
import { collectMetadataPatch, syncModelSelection } from './metadata-sync';
import type { HappySessionClientLike } from './offline-stub';
import type { PiHappySettings } from './settings';
import { loadSettings } from './settings';
import {
  buildInitialAgentState,
  buildSessionMetadata,
  notifyDaemonSessionStarted,
  startKeepAliveLoop,
  stopKeepAliveLoop,
  type PiHappyRuntimeSession,
} from './session-lifecycle';
import {
  ConnectionState,
  type PiExtensionApiLike,
  type PiHappyConfig,
  type PiHappyEventMap,
  type PiHappyExtensionContext,
  type PiHappyLiveRefs,
  type PiHappyTurnEndEvent,
} from './types';
import {
  ConnectionUIManager,
  STATUS_CONNECTED,
  STATUS_DISCONNECTED,
  STATUS_NOT_LOGGED_IN,
  STATUS_OFFLINE,
  NOTIFICATION_SYNC_FAILING,
} from './ui';
import { handleStatusCommand } from './commands/status';
import { handleDisconnectCommand, handleConnectCommand, type ConnectDependencies } from './commands/connect';
import { logger } from '../vendor/logger';

// Re-export for backward-compat with existing tests
export { STATUS_CONNECTED as PI_HAPPY_CONNECTED_STATUS } from './ui';
export { STATUS_RECONNECTING as PI_HAPPY_CONNECTING_STATUS } from './ui';
export { STATUS_OFFLINE as PI_HAPPY_OFFLINE_STATUS } from './ui';
export { STATUS_DISCONNECTED as PI_HAPPY_DISCONNECTED_STATUS } from './ui';
export { STATUS_NOT_LOGGED_IN as PI_HAPPY_NOT_LOGGED_IN_STATUS } from './ui';
export { NOTIFICATION_SYNC_FAILING as PI_HAPPY_SYNC_FAILING_NOTIFICATION } from './ui';
export { PI_HAPPY_STATUS_KEY } from './ui';
export { getConnectionStatusLabel } from './ui';

type BridgeRuntime = PiHappyRuntimeSession & {
  client: HappySessionClientLike | null;
  mapper: PiSessionMapper | null;
  uiManager: ConnectionUIManager | null;
  config: PiHappyConfig | null;
  settings: PiHappySettings | null;
  credentials: PiHappyCredentials | null;
  authenticated: boolean;
  consecutiveFailures: number;
  failureWarningShown: boolean;
  notifiedSessionIds: Set<string>;
  disabled: boolean;
  /** Set by /happy-disconnect so a reload does not silently reconnect. */
  userDisconnected: boolean;
  /**
   * Live pi API and context, refreshed on every event and cleared when pi is about
   * to invalidate them. pi re-runs the extension factory (new `pi`) and replaces
   * the context on /new, /resume, /fork and reload, so callbacks that outlive a
   * session must read these at call time and never capture `pi` or `ctx`.
   */
  pi: PiExtensionApiLike | null;
  lastCtx: PiHappyExtensionContext | null;
};

/**
 * The factory runs again on every session replacement and reload (pi creates a
 * fresh extension runtime each time), so per-closure state would start with no
 * client and lose the Happy session. The runtime therefore lives on globalThis,
 * one per pi process.
 */
const PROCESS_RUNTIME_KEY = Symbol.for('pi-happy.process-runtime');

function acquireProcessRuntime(): BridgeRuntime {
  const holder = globalThis as unknown as Record<symbol, BridgeRuntime | undefined>;
  return (holder[PROCESS_RUNTIME_KEY] ??= createRuntime());
}

function createRuntime(): BridgeRuntime {
  return {
    client: null,
    mapper: null,
    uiManager: null,
    config: null,
    settings: null,
    credentials: null,
    authenticated: false,
    keepAliveTimer: null,
    thinking: false,
    consecutiveFailures: 0,
    failureWarningShown: false,
    notifiedSessionIds: new Set<string>(),
    disabled: false,
    userDisconnected: false,
    pi: null,
    lastCtx: null,
  };
}

function createLiveRefs(runtime: BridgeRuntime): PiHappyLiveRefs {
  return {
    getPi() {
      if (!runtime.pi) {
        throw new Error('pi-happy: no live pi API (session is being replaced)');
      }
      return runtime.pi;
    },
    getCtx() {
      if (!runtime.lastCtx) {
        throw new Error('pi-happy: no live pi context (session is being replaced)');
      }
      return runtime.lastCtx;
    },
  };
}

function notifyFailureOnce(runtime: BridgeRuntime): void {
  if (runtime.failureWarningShown) {
    return;
  }

  runtime.uiManager?.notifySyncFailing();
  runtime.failureWarningShown = true;
}

function recordFailure(
  runtime: BridgeRuntime,
  eventName: string,
  error: unknown,
): void {
  runtime.consecutiveFailures += 1;
  logger.error(`failed handling ${eventName}`, error);
  if (runtime.consecutiveFailures >= 10) {
    notifyFailureOnce(runtime);
  }
}

function clearFailures(runtime: BridgeRuntime): void {
  runtime.consecutiveFailures = 0;
}

async function executeSafely(
  runtime: BridgeRuntime,
  ctx: Pick<PiHappyExtensionContext, 'hasUI' | 'ui'>,
  eventName: string,
  handler: () => Promise<void> | void,
  options: { clearOnSuccess?: boolean } = {},
): Promise<void> {
  try {
    await handler();
    if (options.clearOnSuccess ?? true) {
      clearFailures(runtime);
    }
  } catch (error) {
    recordFailure(runtime, eventName, error);
  }
}

function sendEnvelopes(runtime: BridgeRuntime, envelopes: SessionEnvelope[]): void {
  if (!runtime.client || envelopes.length === 0) {
    return;
  }

  for (const envelope of envelopes) {
    runtime.client.sendSessionProtocolMessage(envelope);
    runtime.uiManager?.recordSent();
  }
}

function isOfflineSessionId(sessionId: string): boolean {
  return sessionId.startsWith('offline-');
}

function isAssistantMessage(value: unknown): value is { role: 'assistant'; stopReason?: string; content?: unknown[] } {
  return !!value && typeof value === 'object' && (value as { role?: unknown }).role === 'assistant';
}

function hasStringDelta(
  event: { type: string; delta?: unknown },
  type: 'text_delta' | 'thinking_delta',
): event is { type: typeof type; delta: string } {
  return event.type === type && typeof event.delta === 'string';
}

function isCancelledTurn(event: PiHappyTurnEndEvent, ctx: Pick<PiHappyExtensionContext, 'isIdle'>): boolean {
  if (isAssistantMessage(event.message) && event.message.stopReason === 'aborted') {
    return true;
  }

  return ctx.isIdle()
    && event.toolResults.length === 0
    && isAssistantMessage(event.message)
    && Array.isArray(event.message.content)
    && event.message.content.length === 0;
}

export function inferTurnEndStatus(
  event: PiHappyTurnEndEvent,
  ctx: Pick<PiHappyExtensionContext, 'isIdle'>,
): SessionTurnEndStatus {
  return isCancelledTurn(event, ctx) ? 'cancelled' : 'completed';
}

async function maybeNotifyDaemon(runtime: BridgeRuntime, daemonStateFile: string): Promise<void> {
  const client = runtime.client;
  if (!client) {
    return;
  }

  const sessionId = client.sessionId;
  if (isOfflineSessionId(sessionId) || runtime.notifiedSessionIds.has(sessionId)) {
    return;
  }

  try {
    const notified = await notifyDaemonSessionStarted(daemonStateFile, sessionId, client.getMetadata());
    if (notified) {
      runtime.notifiedSessionIds.add(sessionId);
    }
  } catch (error) {
    logger.warn('failed to notify Happy daemon about session start', error);
  }
}

async function shutdownActiveSession(runtime: BridgeRuntime, ctx?: PiHappyExtensionContext): Promise<void> {
  stopKeepAliveLoop(runtime);

  const client = runtime.client;
  const mapper = runtime.mapper;
  runtime.client = null;
  runtime.mapper = null;
  runtime.thinking = false;

  if (!client) {
    runtime.uiManager?.detach();
    if (ctx) {
      runtime.uiManager?.setStatusDirect(STATUS_DISCONNECTED);
    }
    return;
  }

  if (mapper) {
    try {
      sendEnvelopes({ ...runtime, client }, mapper.flush());
    } catch (error) {
      logger.error('failed to flush pending mapper output during shutdown', error);
    }
  }

  try {
    await client.updateLifecycleState('archived');
  } catch (error) {
    logger.error('failed to archive Happy session metadata', error);
  }

  try {
    client.sendSessionDeath();
  } catch (error) {
    logger.error('failed to send Happy session death event', error);
  }

  try {
    await client.flush();
  } catch (error) {
    logger.error('failed to flush Happy session client', error);
  }

  try {
    await client.close();
  } catch (error) {
    logger.error('failed to close Happy session client', error);
  }

  runtime.uiManager?.detach();
  if (ctx) {
    runtime.uiManager?.setStatusDirect(STATUS_DISCONNECTED);
  }
}

async function connectNewSession(
  pi: PiExtensionApiLike,
  runtime: BridgeRuntime,
  ctx: PiHappyExtensionContext,
): Promise<void> {
  const live = createLiveRefs(runtime);
  const uiManager = runtime.uiManager!;

  const config = loadConfig();
  runtime.config = config;

  const [credentials, settings] = await Promise.all([
    loadCredentials(config.happyHomeDir),
    loadSettings(config.settingsFile),
  ]);

  runtime.settings = settings;

  if (!credentials) {
    runtime.authenticated = false;
    uiManager.setStatusDirect(STATUS_NOT_LOGGED_IN);
    return;
  }

  runtime.credentials = credentials;
  runtime.authenticated = true;

  const metadataPatch = collectMetadataPatch(pi, ctx);
  const metadata = buildSessionMetadata(ctx, config, settings, packageJson.version, metadataPatch);
  const mapper = new PiSessionMapper();

  const client = await HappySessionClient.createWithOfflineFallback(
    credentials,
    {
      serverUrl: config.serverUrl,
      cwd: ctx.cwd,
      onAbort: () => live.getCtx().abort(),
      onShutdown: () => live.getCtx().shutdown(),
      onSessionSwap: async recovered => {
        runtime.client = recovered;
        runtime.uiManager?.updateSessionId(recovered.sessionId);
        runtime.uiManager?.notifyReconnected();
        await maybeNotifyDaemon(runtime, config.daemonStateFile);
      },
    },
    randomUUID(),
    metadata,
    buildInitialAgentState(),
  );

  runtime.client = client;
  runtime.mapper = mapper;
  runtime.thinking = false;
  runtime.notifiedSessionIds.clear();
  runtime.failureWarningShown = false;

  // Attach UI manager to track connection state + render widget
  uiManager.resetStats();
  uiManager.attach(client);

  client.on('error', error => {
    logger.error('Happy session client error', error);
  });

  registerInboundMessageBridge(client, live, {
    onSuccess: () => {
      clearFailures(runtime);
      runtime.uiManager?.recordReceived();
    },
    onError: error => {
      recordFailure(runtime, 'client.userMessage', error);
    },
  });

  startKeepAliveLoop(runtime, () => {
    runtime.client?.keepAlive(runtime.thinking, 'local');
  });

  await maybeNotifyDaemon(runtime, config.daemonStateFile);

  // The UI manager handles initial status via attach(), but we may need to
  // override for the offline case.
  if (client.getConnectionState() === ConnectionState.Offline) {
    uiManager.setStatusDirect(STATUS_OFFLINE);
  }
}

/** reload: the Happy session continues; only the live pi/ctx and UI binding change. */
async function keepSessionAcrossReload(
  pi: PiExtensionApiLike,
  runtime: BridgeRuntime,
  ctx: PiHappyExtensionContext,
): Promise<void> {
  const client = runtime.client!;
  runtime.uiManager?.rebind(ctx.hasUI, ctx.ui);

  // Tools, commands and the model can differ after a reload.
  const patch = collectMetadataPatch(pi, ctx);
  await client.updateMetadata(metadata => ({ ...metadata, ...patch }));
}

async function handleSessionStart(
  pi: PiExtensionApiLike,
  runtime: BridgeRuntime,
  event: PiHappyEventMap['session_start'],
  ctx: PiHappyExtensionContext,
): Promise<void> {
  // A missing reason (an older pi) is a fresh start.
  const reason = event.reason ?? 'startup';
  logger.info(`pi-happy session_start (${reason})`);

  runtime.pi = pi;
  runtime.lastCtx = ctx;

  if (reason === 'reload') {
    if (runtime.client) {
      await keepSessionAcrossReload(pi, runtime, ctx);
      return;
    }

    if (runtime.userDisconnected) {
      return;
    }
  }

  // startup, new, resume, fork (and a reload that had no session to keep):
  // archive whatever Happy session is still open, then create a new one.
  await shutdownActiveSession(runtime);

  if (!runtime.uiManager) {
    runtime.uiManager = new ConnectionUIManager(ctx.hasUI, ctx.ui);
  } else {
    runtime.uiManager.rebind(ctx.hasUI, ctx.ui);
  }

  await connectNewSession(pi, runtime, ctx);
}

export default function piHappyExtension(pi: PiExtensionApiLike): void {
  const runtime = acquireProcessRuntime();
  runtime.pi = pi;
  const live = createLiveRefs(runtime);

  // ---------------------------------------------------------------------------
  // Flag: --no-happy
  // ---------------------------------------------------------------------------
  pi.registerFlag('no-happy', {
    description: 'Disable Happy sync',
    type: 'boolean',
    default: false,
  });

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------

  function buildConnectDeps(ctx: PiHappyExtensionContext): ConnectDependencies {
    runtime.lastCtx = ctx;
    runtime.pi = pi;
    return {
      live,
      uiManager: runtime.uiManager!,
      getClient: () => runtime.client,
      setClient: (c) => { runtime.client = c; },
      getConfig: () => runtime.config,
      setConfig: (c) => { runtime.config = c; },
      getSettings: () => runtime.settings,
      setSettings: (s) => { runtime.settings = s; },
      getCredentials: () => runtime.credentials,
      setCredentials: (c) => { runtime.credentials = c; },
      setAuthenticated: (v) => { runtime.authenticated = v; },
      onClientReady: (client) => {
        client.on('error', error => {
          logger.error('Happy session client error', error);
        });

        startKeepAliveLoop(runtime, () => {
          runtime.client?.keepAlive(runtime.thinking, 'local');
        });
      },
    };
  }

  pi.registerCommand('happy-status', {
    description: 'Show Happy connection status',
    handler: async (_args, ctx) => {
      handleStatusCommand(
        runtime.uiManager,
        runtime.config,
        runtime.settings,
        runtime.authenticated,
        ctx,
      );
    },
  });

  pi.registerCommand('happy-disconnect', {
    description: 'Disconnect from Happy without clearing credentials',
    handler: async (_args, ctx) => {
      if (!runtime.uiManager) {
        runtime.uiManager = new ConnectionUIManager(ctx.hasUI, ctx.ui);
      }

      await handleDisconnectCommand(buildConnectDeps(ctx), ctx);
      stopKeepAliveLoop(runtime);
      runtime.mapper = null;
      runtime.userDisconnected = true;
    },
  });

  pi.registerCommand('happy-connect', {
    description: 'Re-establish Happy connection',
    handler: async (_args, ctx) => {
      if (runtime.disabled) {
        if (ctx.hasUI) {
          ctx.ui.notify?.('📱 Happy: Disabled via --no-happy flag', 'info');
        }
        return;
      }

      if (!runtime.uiManager) {
        runtime.uiManager = new ConnectionUIManager(ctx.hasUI, ctx.ui);
      }

      runtime.userDisconnected = false;
      await handleConnectCommand(buildConnectDeps(ctx), ctx);
      runtime.mapper = new PiSessionMapper();
    },
  });

  // ---------------------------------------------------------------------------
  // Safe event handler registration
  // ---------------------------------------------------------------------------

  const registerSafeHandler = <K extends keyof PiHappyEventMap>(
    eventName: K,
    handler: (event: PiHappyEventMap[K], ctx: PiHappyExtensionContext) => Promise<void> | void,
  ): void => {
    pi.on(eventName, async (event, ctx) => {
      // The ctx handed to this event is the live one; keep it for callbacks that run later.
      runtime.pi = pi;
      runtime.lastCtx = ctx;
      await executeSafely(runtime, ctx, eventName, () => handler(event, ctx));
    });
  };

  // ---------------------------------------------------------------------------
  // Session lifecycle
  // ---------------------------------------------------------------------------

  registerSafeHandler('session_start', async (event, ctx) => {
    // Check --no-happy flag
    if (pi.getFlag('no-happy') === true) {
      runtime.disabled = true;
      logger.info('pi-happy disabled via --no-happy flag');
      return;
    }
    runtime.disabled = false;

    await handleSessionStart(pi, runtime, event, ctx);
  });

  registerSafeHandler('session_shutdown', async (event, ctx) => {
    if (runtime.disabled) {
      return;
    }

    // A missing reason is treated as the end of the process.
    const reason = event.reason ?? 'quit';
    if (reason === 'quit') {
      await shutdownActiveSession(runtime, ctx);
      return;
    }

    // new / resume / fork / reload: the session is replaced and the following
    // session_start decides what happens to the Happy session. pi invalidates this
    // pi and ctx right after this handler returns, so drop them: a phone message
    // arriving in the gap must fail cleanly instead of calling a stale object.
    if (runtime.pi === pi) {
      runtime.pi = null;
    }
    runtime.lastCtx = null;
  });

  // ---------------------------------------------------------------------------
  // Agent events
  // ---------------------------------------------------------------------------

  registerSafeHandler('agent_start', async (_event, _ctx) => {
    runtime.thinking = true;
    runtime.client?.keepAlive(true, 'local');
  });

  registerSafeHandler('agent_end', async (_event, _ctx) => {
    runtime.thinking = false;
    runtime.client?.keepAlive(false, 'local');
  });

  // ---------------------------------------------------------------------------
  // Turn events
  // ---------------------------------------------------------------------------

  registerSafeHandler('turn_start', async (_event, _ctx) => {
    if (!runtime.mapper) {
      return;
    }

    sendEnvelopes(runtime, runtime.mapper.startTurn());
  });

  registerSafeHandler('turn_end', async (event, ctx) => {
    if (!runtime.mapper) {
      return;
    }

    sendEnvelopes(runtime, runtime.mapper.endTurn(inferTurnEndStatus(event, ctx)));
  });

  // ---------------------------------------------------------------------------
  // Message streaming
  // ---------------------------------------------------------------------------

  registerSafeHandler('message_update', async (event, _ctx) => {
    if (!runtime.mapper) {
      return;
    }

    const assistantEvent = event.assistantMessageEvent;
    if (hasStringDelta(assistantEvent, 'text_delta')) {
      sendEnvelopes(runtime, runtime.mapper.mapTextDelta(assistantEvent.delta));
      return;
    }

    if (hasStringDelta(assistantEvent, 'thinking_delta')) {
      sendEnvelopes(runtime, runtime.mapper.mapThinkingDelta(assistantEvent.delta));
    }
  });

  // ---------------------------------------------------------------------------
  // Tool execution
  // ---------------------------------------------------------------------------

  registerSafeHandler('tool_execution_start', async (event, _ctx) => {
    if (!runtime.mapper) {
      return;
    }

    sendEnvelopes(runtime, runtime.mapper.mapToolStart(event.toolCallId, event.toolName, event.args, event.parentToolCallId));
  });

  registerSafeHandler('tool_execution_end', async (event, _ctx) => {
    if (!runtime.mapper) {
      return;
    }

    sendEnvelopes(runtime, runtime.mapper.mapToolEnd(event.toolCallId, {
      result: event.result,
      isError: event.isError,
      parentToolCallId: event.parentToolCallId,
    }));
  });

  // ---------------------------------------------------------------------------
  // Terminal input -> phone
  // ---------------------------------------------------------------------------

  // `input` fires for prompts typed in the terminal (source 'interactive'), also
  // while the agent is streaming (steer / follow-up). pi's own slash commands and
  // extension commands never reach it. Messages that came from the phone arrive
  // through pi.sendUserMessage and have source 'extension', so they are not
  // echoed back and need no suppression flag.
  registerSafeHandler('input', async (event, _ctx) => {
    if (event.source !== 'interactive' || !runtime.mapper) {
      return;
    }

    sendEnvelopes(runtime, runtime.mapper.mapUserMessage(event.text));
  });

  // ---------------------------------------------------------------------------
  // Model selection
  // ---------------------------------------------------------------------------

  registerSafeHandler('model_select', async (event, _ctx) => {
    if (!runtime.client) {
      return;
    }

    await syncModelSelection(runtime.client, event);
  });
}
