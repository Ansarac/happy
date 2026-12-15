import { randomUUID } from 'node:crypto';

import type { SessionEnvelope, SessionTurnEndStatus, UserMessage } from '@slopus/happy-wire';

import packageJson from '../package.json';
import type { PiHappyCredentials } from './credentials';
import { loadConnectionInputs } from './connection';
import { claimSessionTicket, SessionTicketError, type SessionTicketState } from './session-ticket';
import { PiSessionMapper, usageFromPiMessage } from './event-mapper';
import { HappySessionClient } from './happy-session-client';
import type { InboundAttachmentOutcome } from './attachments';
import {
  createInboundHandler,
  createInboundSerializer,
  registerInboundMessageBridge,
  type DeferredInboundItem,
  type InboundSerializer,
} from './inbound-messages';
import { applyMetadataPatch, collectMetadataPatch, syncModelMetadata } from './metadata-sync';
import { contextWindowForMessage } from './model-info';
import { buildSandboxNote, readSandboxInfo } from './sandbox-note';
import type { HappySessionClientLike } from './offline-stub';
import type { PiHappySettings } from './settings';
import { archiveAndCloseClient, killPiSession } from './session-shutdown';
import {
  buildInitialAgentState,
  buildSessionMetadata,
  daemonReportTarget,
  notifyDaemonSessionStarted,
  readGitRepoPath,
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
  type PiHappyAgentEndEvent,
} from './types';
import {
  ConnectionUIManager,
  STATUS_CONNECTED,
  STATUS_DISCONNECTED,
  STATUS_NOT_LOGGED_IN,
  STATUS_OFFLINE,
  STATUS_TICKET_FAILED,
  NOTIFICATION_SYNC_FAILING,
} from './ui';
import { handleStatusCommand } from './commands/status';
import { handleDisconnectCommand, handleConnectCommand, type ConnectDependencies } from './commands/connect';
import { describeError, logger } from '../vendor/logger';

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
  /**
   * Opt-in. pi-happy is dormant (no connection, no UI, no network) until this is
   * true: set by PI_HAPPY=1 (read once, see acquireProcessRuntime), the --happy flag
   * (applied once, at the first session_start) or /happy-connect; cleared by
   * /happy-disconnect. Process-wide, so it survives /new, /resume, /fork and reload.
   * undefined until the environment has been read.
   */
  enabled: boolean | undefined;
  /** The --happy flag has been applied; later session starts must not undo /happy-disconnect. */
  flagApplied: boolean;
  /**
   * Set by /happy-disconnect so the footer keeps saying "Disconnected" across
   * reload, /new, /resume and /fork (a never-enabled pi shows nothing at all).
   */
  userDisconnected: boolean;
  /**
   * Phone messages that arrived while no pi was live (between session_shutdown for
   * new/resume/fork/reload and the next session_start). Delivered to whichever pi
   * session starts next, even when the Happy session is replaced in between: the
   * user typed it on their phone and expects pi to see it.
   */
  pendingInbound: Array<DeferredInboundItem | UserMessage>;
  /** Phone model/effort requests already reported in the terminal (see InboundMessageBridgeOptions.warned). */
  inboundWarnings: Set<string>;
  /** Keeps phone messages in order across bridges and the drain of deferred ones. */
  inboundSerializer: InboundSerializer;
  /**
   * Whether the daemon started this process (HAPPY_STARTED_BY=daemon). Read once,
   * on the first acquire, and the variable is then removed from the environment:
   * a nested pi launched from a tool would otherwise inherit it and claim to be
   * daemon-started. Stored so /new, /resume and /fork keep reporting it.
   */
  startedByDaemon?: boolean;
  /**
   * The session ticket the daemon gave this pi (see session-ticket.ts), claimed
   * from the environment, which it then leaves, at the first acquire. Null when
   * there was none (file mode). undefined until the environment has been read.
   */
  sessionTicket?: SessionTicketState | null;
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

/**
 * Assumption: one pi session per process at a time. A nested in-process pi
 * session (an extension that spawns an SDK session in the same process) would
 * load this module too and share this runtime; that is not supported.
 */
function acquireProcessRuntime(): BridgeRuntime {
  // First, and synchronously: the ticket must leave process.env before anything
  // else runs or awaits.
  const claimedTicket = claimSessionTicket();
  const holder = globalThis as unknown as Record<symbol, BridgeRuntime | undefined>;
  const runtime = (holder[PROCESS_RUNTIME_KEY] ??= createRuntime());

  // After /reload the runtime may have been created by an older version of this
  // module that lacks newer fields. Fill in what is missing instead of trusting the shape.
  const defaults = createRuntime() as unknown as Record<string, unknown>;
  const target = runtime as unknown as Record<string, unknown>;
  for (const key of Object.keys(defaults)) {
    target[key] ??= defaults[key];
  }

  if (runtime.enabled === undefined) {
    // A runtime from an older version of this module that already holds a session
    // predates opt-in: keep it running instead of going dormant on /reload.
    runtime.enabled = runtime.client ? true : isTruthyEnv(process.env.PI_HAPPY);
    delete process.env.PI_HAPPY;
  }

  if (runtime.sessionTicket === undefined) {
    runtime.sessionTicket = claimedTicket;
  }

  if (runtime.startedByDaemon === undefined) {
    runtime.startedByDaemon = process.env.HAPPY_STARTED_BY === 'daemon';
    delete process.env.HAPPY_STARTED_BY;
  }

  return runtime;
}

/** PI_HAPPY=1 (or true) opts in; anything else leaves pi-happy dormant. */
function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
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
    enabled: undefined,
    flagApplied: false,
    userDisconnected: false,
    pendingInbound: [],
    inboundWarnings: new Set<string>(),
    inboundSerializer: createInboundSerializer(),
    pi: null,
    lastCtx: null,
  };
}

function createLiveRefs(runtime: BridgeRuntime): PiHappyLiveRefs {
  return {
    isLive() {
      return !!runtime.pi && !!runtime.lastCtx;
    },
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
  logger.error(`failed handling ${eventName}`, describeError(error));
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

/**
 * Status of a finished pi run, from its last assistant message. pi's `agent_end`
 * carries the messages the run produced; a run that failed or was aborted ends on
 * an assistant message with stopReason 'error' or 'aborted'.
 */
export function inferRunEndStatus(event: Pick<PiHappyAgentEndEvent, 'messages'>): SessionTurnEndStatus {
  const messages = Array.isArray(event.messages) ? event.messages : [];
  const last = [...messages].reverse().find(isAssistantMessage);

  if (last?.stopReason === 'error') {
    return 'failed';
  }

  return last?.stopReason === 'aborted' ? 'cancelled' : 'completed';
}

async function maybeNotifyDaemon(runtime: BridgeRuntime, config: PiHappyConfig): Promise<void> {
  const client = runtime.client;
  if (!client) {
    return;
  }

  const sessionId = client.sessionId;
  if (isOfflineSessionId(sessionId) || runtime.notifiedSessionIds.has(sessionId)) {
    return;
  }

  try {
    const notified = await notifyDaemonSessionStarted(daemonReportTarget(config), sessionId, client.getMetadata());
    if (notified) {
      runtime.notifiedSessionIds.add(sessionId);
    }
  } catch (error) {
    logger.warn('failed to notify Happy daemon about session start', describeError(error));
  }
}

const MAX_PENDING_INBOUND = 50;

function deferInboundMessage(
  runtime: BridgeRuntime,
  message: UserMessage,
  attachments?: ReadonlyArray<Promise<InboundAttachmentOutcome>>,
): void {
  runtime.pendingInbound.push({ message, attachments });
  if (runtime.pendingInbound.length > MAX_PENDING_INBOUND) {
    runtime.pendingInbound.shift();
  }
}

/**
 * Deliver phone messages that arrived while no pi was live. Same path as live
 * messages: pi and ctx are resolved through the live refs (also after an awaited
 * model switch), and the shared serializer keeps them in arrival order.
 */
function drainPendingInbound(runtime: BridgeRuntime): void {
  if (runtime.pendingInbound.length === 0) {
    return;
  }

  const handle = createInboundHandler(createLiveRefs(runtime), {
    onSuccess: () => {
      clearFailures(runtime);
      runtime.uiManager?.recordReceived();
    },
    onError: error => recordFailure(runtime, 'client.userMessage', error),
    onDeferred: (message, attachments) => deferInboundMessage(runtime, message, attachments),
    warned: runtime.inboundWarnings,
  });

  for (const entry of runtime.pendingInbound.splice(0)) {
    const item: DeferredInboundItem = 'message' in entry ? entry : { message: entry };
    runtime.inboundSerializer.run(() => handle(item.message, item.attachments));
  }
}

async function shutdownActiveSession(runtime: BridgeRuntime, ctx?: PiHappyExtensionContext): Promise<void> {
  // Everything up to the first await is synchronous on purpose: from here on the
  // session is closing (archiveAndCloseClient marks the stub closing before it
  // awaits). An offline stub that recovers meanwhile must not be adopted.
  const client = runtime.client;
  const mapper = runtime.mapper;
  runtime.client = null;
  runtime.mapper = null;
  runtime.thinking = false;
  stopKeepAliveLoop(runtime);

  if (!client) {
    runtime.uiManager?.detach();
    if (ctx) {
      runtime.uiManager?.setStatusDirect(STATUS_DISCONNECTED);
    }
    return;
  }

  if (mapper) {
    try {
      // An open turn is closed as cancelled (and its running tool cards as failed)
      // so the phone does not show it as running forever.
      sendEnvelopes({ ...runtime, client }, mapper.endTurn('cancelled'));
    } catch (error) {
      logger.error('failed to flush pending mapper output during shutdown', describeError(error));
    }
  }

  await archiveAndCloseClient(client);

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

  let inputs;
  try {
    inputs = await loadConnectionInputs(runtime.sessionTicket ?? null);
  } catch (error) {
    // Ticket mode only: loud, and no fallback to the files the sandbox hides.
    runtime.authenticated = false;
    const reason = error instanceof SessionTicketError ? error.message : 'unexpected error';
    logger.error('could not get credentials from the Happy daemon', reason);
    uiManager.setStatusDirect(STATUS_TICKET_FAILED);
    if (ctx.hasUI) {
      ctx.ui.notify?.(`${STATUS_TICKET_FAILED}: ${reason}. Start a new session from the app.`, 'error');
    }
    return;
  }
  const { config, credentials, settings } = inputs;
  runtime.config = config;
  runtime.settings = settings;

  if (!credentials) {
    runtime.authenticated = false;
    uiManager.setStatusDirect(STATUS_NOT_LOGGED_IN);
    return;
  }

  runtime.credentials = credentials;
  runtime.authenticated = true;

  const metadataPatch = collectMetadataPatch(pi, ctx);
  const gitRepoPath = await readGitRepoPath(ctx.cwd);
  const metadata = buildSessionMetadata(ctx, config, settings, packageJson.version, metadataPatch, runtime.startedByDaemon === true, gitRepoPath, readSandboxInfo());
  const mapper = new PiSessionMapper();

  // The offline stub this call returns; onSessionSwap compares against it so a
  // recovery that lands after the session was replaced or closed is not adopted.
  const created: { stub: HappySessionClientLike | null } = { stub: null };

  const client = await HappySessionClient.createWithOfflineFallback(
    credentials,
    {
      serverUrl: config.serverUrl,
      cwd: ctx.cwd,
      onAbort: () => live.getCtx().abort(),
      onShutdown: () => killPiSession(live.getCtx()),
      getTranscribeToken: async () =>
        live.isLive() ? live.getCtx().modelRegistry?.getApiKeyForProvider?.('databricks') : undefined,
      onSessionSwap: async recovered => {
        if (!created.stub || runtime.client !== created.stub) {
          return;
        }

        runtime.client = recovered;
        runtime.uiManager?.updateSessionId(recovered.sessionId);
        runtime.uiManager?.notifyReconnected();
        await maybeNotifyDaemon(runtime, config);
      },
    },
    randomUUID(),
    metadata,
    buildInitialAgentState(),
  );

  created.stub = client;
  runtime.client = client;
  runtime.mapper = mapper;
  runtime.thinking = false;
  runtime.notifiedSessionIds.clear();
  runtime.failureWarningShown = false;

  // Attach UI manager to track connection state + render widget
  uiManager.resetStats();
  uiManager.attach(client);

  client.on('error', error => {
    logger.error('Happy session client error', describeError(error));
  });

  registerInboundMessageBridge(client, live, {
    onSuccess: () => {
      clearFailures(runtime);
      runtime.uiManager?.recordReceived();
    },
    onError: error => {
      recordFailure(runtime, 'client.userMessage', error);
    },
    onDeferred: (message, attachments) => deferInboundMessage(runtime, message, attachments),
    warned: runtime.inboundWarnings,
    serializer: runtime.inboundSerializer,
  });

  startKeepAliveLoop(runtime, () => {
    runtime.client?.keepAlive(runtime.thinking, 'local');
  });

  await maybeNotifyDaemon(runtime, config);

  // The UI manager handles initial status via attach(), but we may need to
  // override for the offline case.
  if (client.getConnectionState() === ConnectionState.Offline) {
    uiManager.setStatusDirect(STATUS_OFFLINE);
  }
}

/**
 * Longest a reload may wait for the server when refreshing metadata. pi awaits
 * session_start without a timeout, so an unreachable server must not hold it up.
 */
export const RELOAD_METADATA_BUDGET_MS = 4_000;

/** reload: the Happy session continues; only the live pi/ctx and UI binding change. */
async function keepSessionAcrossReload(
  pi: PiExtensionApiLike,
  runtime: BridgeRuntime,
  ctx: PiHappyExtensionContext,
): Promise<void> {
  const client = runtime.client!;
  runtime.uiManager?.rebind(ctx.hasUI, ctx.ui);

  // Tools, commands, the model list, the model, the thinking level and the
  // package version can differ after a reload.
  const patch = collectMetadataPatch(pi, ctx);
  await client.updateMetadata(
    metadata => ({ ...applyMetadataPatch(metadata, patch), version: packageJson.version }),
    { budgetMs: RELOAD_METADATA_BUDGET_MS },
  );
}

function bindUiManager(runtime: BridgeRuntime, ctx: PiHappyExtensionContext): ConnectionUIManager {
  if (!runtime.uiManager) {
    runtime.uiManager = new ConnectionUIManager(ctx.hasUI, ctx.ui);
  } else {
    runtime.uiManager.rebind(ctx.hasUI, ctx.ui);
  }
  return runtime.uiManager;
}

async function handleSessionStart(
  pi: PiExtensionApiLike,
  runtime: BridgeRuntime,
  event: PiHappyEventMap['session_start'],
  ctx: PiHappyExtensionContext,
): Promise<void> {
  // A missing reason (an older pi) is a fresh start.
  const reason = event.reason ?? 'startup';

  runtime.pi = pi;
  runtime.lastCtx = ctx;

  try {
    if (!runtime.enabled) {
      // Dormant: nothing is created, bound or shown. After /happy-disconnect the
      // new UI still needs to be bound and show the state; /happy-disconnect holds
      // across reload, /new, /resume and /fork.
      if (runtime.userDisconnected) {
        bindUiManager(runtime, ctx).setStatusDirect(STATUS_DISCONNECTED);
      }
      return;
    }

    if (reason === 'reload' && runtime.client) {
      await keepSessionAcrossReload(pi, runtime, ctx);
      return;
    }

    // startup, new, resume, fork (and a reload that had no session to keep):
    // archive whatever Happy session is still open, then create a new one.
    await shutdownActiveSession(runtime);
    bindUiManager(runtime, ctx);
    await connectNewSession(pi, runtime, ctx);
  } finally {
    drainPendingInbound(runtime);
  }
}

export default function piHappyExtension(pi: PiExtensionApiLike): void {
  const runtime = acquireProcessRuntime();
  runtime.pi = pi;
  const live = createLiveRefs(runtime);

  // ---------------------------------------------------------------------------
  // Flags: --happy (opt in), --no-happy (force off, wins over --happy)
  // ---------------------------------------------------------------------------
  pi.registerFlag('happy', {
    description: 'Sync this pi session with Happy (default: dormant; same as PI_HAPPY=1 or /happy-connect)',
    type: 'boolean',
    default: false,
  });
  pi.registerFlag('no-happy', {
    description: 'Disable Happy sync, even with --happy or PI_HAPPY=1',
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
      shutdownActiveSession: () => shutdownActiveSession(runtime, ctx),
      deferInboundMessage: (message, attachments) => deferInboundMessage(runtime, message, attachments),
      inboundSerializer: runtime.inboundSerializer,
      startedByDaemon: () => runtime.startedByDaemon === true,
      getClient: () => runtime.client,
      setClient: (c) => { runtime.client = c; },
      getSessionTicket: () => runtime.sessionTicket ?? null,
      getConfig: () => runtime.config,
      setConfig: (c) => { runtime.config = c; },
      getSettings: () => runtime.settings,
      setSettings: (s) => { runtime.settings = s; },
      getCredentials: () => runtime.credentials,
      setCredentials: (c) => { runtime.credentials = c; },
      setAuthenticated: (v) => { runtime.authenticated = v; },
      onClientReady: (client) => {
        client.on('error', error => {
          logger.error('Happy session client error', describeError(error));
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
        runtime.disabled,
        !runtime.enabled,
      );
    },
  });

  pi.registerCommand('happy-disconnect', {
    description: 'Disconnect from Happy without clearing credentials',
    handler: async (_args, ctx) => {
      if (!runtime.uiManager) {
        runtime.uiManager = new ConnectionUIManager(ctx.hasUI, ctx.ui);
      }

      const wasEnabled = runtime.enabled === true;
      await handleDisconnectCommand(buildConnectDeps(ctx), ctx);
      // Dormant again: nothing reconnects until /happy-connect. A pi that was never
      // opted in has nothing to show "Disconnected" about.
      runtime.enabled = false;
      runtime.userDisconnected ||= wasEnabled;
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

      bindUiManager(runtime, ctx);

      // From here on this process is opted in: /new, /resume, /fork and reload
      // connect their sessions too, until /happy-disconnect.
      runtime.enabled = true;
      runtime.userDisconnected = false;
      await handleConnectCommand(buildConnectDeps(ctx), ctx);
      // Only a live client needs a mapper, and an existing mapper may be in the
      // middle of a turn: replacing it would drop that turn and its open tool calls.
      if (runtime.client && !runtime.mapper) {
        runtime.mapper = new PiSessionMapper();
      }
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

    // --happy opts in once. Applying it on every session start would undo a
    // /happy-disconnect at the next /new.
    if (!runtime.flagApplied) {
      runtime.flagApplied = true;
      if (pi.getFlag('happy') === true) {
        runtime.enabled = true;
      }
    }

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
  // Sandbox awareness: independent of --happy, the opt-in and the connection
  // ---------------------------------------------------------------------------

  // before_agent_start runs for every prompt of every session of this process, and the
  // factory re-registers this on /new, /resume, /fork and reload, so the note is always
  // there. Read from the environment at call time; absent or invalid info adds nothing.
  pi.on('before_agent_start', event => {
    const info = readSandboxInfo();
    if (!info) {
      return;
    }
    const note = buildSandboxNote(info, process.env.HOME);
    const current = event.systemPrompt ?? '';
    if (current.includes(note)) {
      return;
    }
    return { systemPrompt: current ? `${current}\n\n${note}` : note };
  });

  // ---------------------------------------------------------------------------
  // Agent events
  // ---------------------------------------------------------------------------

  // One Happy turn spans one pi run (agent_start .. agent_end). pi's turn_start and
  // turn_end fire per LLM call, so a prompt that uses tools would otherwise show up
  // as several turns and several "ready" events in the app. Steer and follow-up
  // messages typed during a run are drained inside the same run.
  registerSafeHandler('agent_start', async (_event, _ctx) => {
    runtime.thinking = true;
    runtime.client?.keepAlive(true, 'local');

    if (runtime.mapper) {
      sendEnvelopes(runtime, runtime.mapper.startTurn());
    }
  });

  registerSafeHandler('agent_end', async (event, _ctx) => {
    runtime.thinking = false;
    runtime.client?.keepAlive(false, 'local');

    if (runtime.mapper) {
      sendEnvelopes(runtime, runtime.mapper.endTurn(inferRunEndStatus(event)));
    }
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

  registerSafeHandler('model_select', async (event, ctx) => {
    if (!runtime.client) {
      return;
    }

    // The event's model is authoritative: it is the one just selected.
    await syncModelMetadata(runtime.client, pi, {
      model: event.model,
      modelRegistry: ctx.modelRegistry,
      scopedModels: ctx.scopedModels,
    });
  });

  // A model switch also changes the supported levels and may clamp the level; the
  // user can change the level on its own. Both republish the whole model block.
  registerSafeHandler('thinking_level_select', async (_event, ctx) => {
    if (!runtime.client) {
      return;
    }

    await syncModelMetadata(runtime.client, pi, ctx);
  });

  // ---------------------------------------------------------------------------
  // Token usage -> phone (context window meter)
  // ---------------------------------------------------------------------------

  registerSafeHandler('message_end', async (event, ctx) => {
    if (!runtime.mapper || !isAssistantMessage(event.message)) {
      return;
    }

    const usage = usageFromPiMessage(event.message, contextWindowForMessage(event.message as { provider?: unknown; model?: unknown }, ctx));
    sendEnvelopes(runtime, runtime.mapper.mapAssistantUsage(usage));
  });
}
