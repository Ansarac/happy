import type { Metadata } from '@/api/types';
import { encodeBase64 } from '@/api/encryption';
import { persistSession, removePersistedSession } from '@/persistence';
import { logger } from '@/ui/logger';

import type { SessionEncryptionData, TrackedSession } from './types';

export const EXTERNALLY_STARTED_SESSION_LABEL = 'happy directly - likely by user from terminal';

/** Where the webhook saves and forgets per-session key material (injectable for tests). */
export interface SessionTrackingStore {
  persistSession: typeof persistSession;
  removePersistedSession: typeof removePersistedSession;
}

export interface SessionWebhookOptions {
  /** PIDs of reconnect children that have not reported in yet; cleared on their first webhook. */
  registeringPids?: Set<number>;
  /** Exited or persisted sessions kept for resume, keyed by Happy session id. */
  sessionIdToFinishedSession?: Map<string, TrackedSession>;
  store?: SessionTrackingStore;
}

const defaultStore: SessionTrackingStore = { persistSession, removePersistedSession };

/**
 * Handle a session reporting itself over the daemon's local webhook.
 *
 * - Daemon-spawned PID: fill in the session and resolve the spawn awaiter. A
 *   reconnect child reserved for one session id rejects any other id.
 * - Unknown PID: track it as externally started.
 * - Externally started pi PID reporting a different session id (pi replaces its
 *   Happy session on /new, /resume and /fork, keeping its PID): replace the
 *   tracked session id, metadata and encryption, and forget what the daemon
 *   kept for the old session. Both the report and the tracked entry must be
 *   flavor 'pi'; the webhook is unauthenticated, so no other flavor can take
 *   over a tracked PID this way.
 * - Any other externally started PID reporting a different session id: ignored.
 * - Externally started PID repeating its session id: tracking is unchanged.
 *
 * When `encryption` is given it is persisted for the reported session.
 */
export function onHappySessionWebhook(
  pidToTrackedSession: Map<number, TrackedSession>,
  pidToAwaiter: Map<number, (session: TrackedSession) => void>,
  sessionId: string,
  sessionMetadata: Metadata,
  encryption?: SessionEncryptionData,
  options: SessionWebhookOptions = {},
): void {
  const store = options.store ?? defaultStore;
  logger.debugLargeJson(`[DAEMON RUN] Session reported`, sessionMetadata);

  const pid = sessionMetadata.hostPid;
  if (!pid) {
    logger.debug(`[DAEMON RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
    return;
  }

  logger.debug(`[DAEMON RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}, hasEncryption: ${!!encryption}`);
  logger.debug(`[DAEMON RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

  const existingSession = pidToTrackedSession.get(pid);
  // A reconnect child is reserved for one identity before it reports in.
  // Reject mismatches before persisting any metadata or key material.
  // A daemon-spawned PID never accepts a replacement id, which blocks anyone
  // posting to the unauthenticated webhook from hijacking it. Daemon-spawned pi
  // (later work) would need this narrowed to registeringPids.
  if (existingSession?.startedBy === 'daemon' && existingSession.happySessionId && existingSession.happySessionId !== sessionId) {
    logger.debug(`[DAEMON RUN] Ignoring webhook for unexpected session ${sessionId} from reconnect PID ${pid}`);
    return;
  }

  // A tracked external PID reporting a different session id is replaced only
  // by pi (pi -> pi). Anything else, including a pi report against a non-pi
  // entry, is ignored. Decide before persisting: the webhook is
  // unauthenticated, so an ignored report must not leave its key on disk.
  const isExternalSessionIdChange = !!existingSession
    && existingSession.startedBy !== 'daemon'
    && existingSession.happySessionId !== sessionId;
  if (isExternalSessionIdChange
    && (sessionMetadata.flavor !== 'pi' || existingSession.happySessionMetadataFromLocalWebhook?.flavor !== 'pi')) {
    logger.debug(`[DAEMON RUN] Ignoring webhook for session ${sessionId} from tracked external PID ${pid} (session ${existingSession.happySessionId ?? 'unknown'}): replacement is pi-only`);
    return;
  }

  // Persist encryption data to disk so it survives daemon restarts
  if (encryption) {
    store.persistSession(sessionId, {
      encryptionKey: encodeBase64(encryption.encryptionKey),
      encryptionVariant: encryption.encryptionVariant,
      seq: encryption.seq,
      metadataVersion: encryption.metadataVersion,
      agentStateVersion: encryption.agentStateVersion,
      metadata: sessionMetadata,
      savedAt: Date.now(),
      lastAliveAt: Date.now(),
    });
  }

  if (existingSession && existingSession.startedBy === 'daemon') {
    // Update daemon-spawned session with reported data
    existingSession.happySessionId = sessionId;
    existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
    existingSession.encryption = encryption ?? existingSession.encryption;
    options.registeringPids?.delete(pid);
    logger.debug(`[DAEMON RUN] Updated daemon-spawned session ${sessionId} with metadata`);

    const awaiter = pidToAwaiter.get(pid);
    if (awaiter) {
      pidToAwaiter.delete(pid);
      awaiter(existingSession);
      logger.debug(`[DAEMON RUN] Resolved session awaiter for PID ${pid}`);
    }
    return;
  }

  if (!existingSession) {
    pidToTrackedSession.set(pid, {
      startedBy: EXTERNALLY_STARTED_SESSION_LABEL,
      happySessionId: sessionId,
      happySessionMetadataFromLocalWebhook: sessionMetadata,
      encryption,
      pid,
    });
    logger.debug(`[DAEMON RUN] Registered externally-started session ${sessionId}`);
    return;
  }

  if (existingSession.happySessionId !== sessionId) {
    const previousSessionId = existingSession.happySessionId;
    existingSession.happySessionId = sessionId;
    existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
    // The old key belongs to the old session; never carry it over.
    existingSession.encryption = encryption;
    logger.debug(`[DAEMON RUN] Replaced tracked session for PID ${pid}: ${previousSessionId ?? 'unknown'} → ${sessionId}`);

    if (previousSessionId) {
      // The old session was archived by its owner, so it can no longer be
      // resumed: drop its saved key and finished-session entry.
      options.sessionIdToFinishedSession?.delete(previousSessionId);
      store.removePersistedSession(previousSessionId);
    }
    return;
  }

  logger.debug(`[DAEMON RUN] Ignoring duplicate webhook for PID ${pid} and session ${sessionId}`);
}
