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

function mayReplaceSession(existing: TrackedSession, report: Metadata): boolean {
  if (report.flavor !== 'pi') {
    return false;
  }
  const tracked = existing.happySessionMetadataFromLocalWebhook;
  // For a daemon-spawned entry only the daemon's own record counts; a
  // self-reported flavor proves nothing.
  const trackedIsPi = existing.startedBy === 'daemon'
    ? existing.spawnedAgent === 'pi'
    : tracked?.flavor === 'pi';
  if (!trackedIsPi) {
    return false;
  }
  return !(tracked?.machineId && report.machineId && tracked.machineId !== report.machineId);
}

const defaultStore: SessionTrackingStore = { persistSession, removePersistedSession };

/**
 * Handle a session reporting itself over the daemon's local webhook.
 *
 * - Daemon-spawned PID: fill in the session and resolve the spawn awaiter. A
 *   reconnect child reserved for one session id rejects any other id.
 * - Unknown PID: track it as externally started.
 * - Tracked pi PID, daemon-spawned or not, reporting a different session id
 *   (pi replaces its Happy session on /new, /resume and /fork, keeping its
 *   PID): replace the tracked session id, metadata and encryption, keep
 *   `startedBy`, and forget what the daemon kept for the old session. The
 *   webhook is unauthenticated, so this is tightly gated: the report must be
 *   flavor 'pi'; a daemon-spawned entry must have been started as pi by the
 *   daemon itself (`spawnedAgent`, never a self-reported flavor); an external
 *   entry must itself be flavor 'pi'; and when both carry a machineId they must
 *   match. A daemon-spawned entry takes its first report whatever it says (it
 *   has no id yet), so a report that races the legitimate first one wins that
 *   slot; the legitimate report is then a replacement and is accepted only if
 *   its machineId matches.
 * - Any other tracked PID reporting a different session id: ignored.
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
  const isDaemonSpawned = existingSession?.startedBy === 'daemon';
  // A daemon-spawned entry has no id until its first report, which is not a
  // change; a reconnect child is reserved for one id before it reports in.
  const isSessionIdChange = !!existingSession
    && existingSession.happySessionId !== sessionId
    && (!isDaemonSpawned || !!existingSession.happySessionId);

  // A tracked PID reporting a different session id is replaced only by pi
  // (pi -> pi), whoever started it. Anything else is ignored: the webhook is
  // unauthenticated, so nobody else may take over a tracked PID, and a
  // reconnect child never accepts another id. Decide before persisting: an
  // ignored report must not leave its key on disk.
  if (isSessionIdChange && !mayReplaceSession(existingSession, sessionMetadata)) {
    logger.debug(`[DAEMON RUN] Ignoring webhook for session ${sessionId} from tracked PID ${pid} (session ${existingSession.happySessionId ?? 'unknown'}): replacement not allowed`);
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

  if (existingSession && isDaemonSpawned && !isSessionIdChange) {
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

  if (isSessionIdChange) {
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
