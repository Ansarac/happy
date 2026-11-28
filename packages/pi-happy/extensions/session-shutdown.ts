import { describeError, logger } from '../vendor/logger';
import type { HappySessionClientLike } from './offline-stub';
import { ConnectionState, type PiHappyExtensionContext } from './types';

/**
 * Longest a shutdown may spend telling the server the session is over. pi awaits
 * extension handlers without a timeout, so quit, /new and /resume would hang for
 * as long as an unreachable server leaves an acknowledgement or a flush pending.
 */
export const SHUTDOWN_BUDGET_MS = 4_000;

/**
 * Archive a Happy session, send its death event, flush, and close the client.
 * The archive + death + flush part shares one budget; closing always happens.
 * A client that is not connected cannot acknowledge anything, so it skips the
 * waits and closes at once. Never throws.
 */
export async function archiveAndCloseClient(
  client: HappySessionClientLike,
  budgetMs: number = SHUTDOWN_BUDGET_MS,
): Promise<void> {
  // Before the first await: a recovery racing this shutdown must see the stub as closed.
  client.markClosing?.();

  let connected = false;
  try {
    connected = client.getConnectionState() === ConnectionState.Connected;
  } catch {
    connected = false;
  }

  if (!connected) {
    try {
      client.sendSessionDeath();
    } catch (error) {
      logger.debug('failed to send Happy session death event', describeError(error));
    }
    try {
      await client.close();
    } catch (error) {
      logger.debug('failed to close Happy session client', describeError(error));
    }
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      logger.debug('Happy shutdown budget exhausted; closing without waiting further');
      resolve();
    }, budgetMs);
    timer.unref?.();
  });

  const bounded = async (what: string, step: () => Promise<void>): Promise<void> => {
    try {
      await Promise.race([step(), deadline]);
    } catch (error) {
      logger.debug(`failed to ${what}`, describeError(error));
    }
  };

  try {
    await bounded('archive Happy session metadata', () => client.updateLifecycleState('archived'));

    try {
      client.sendSessionDeath();
    } catch (error) {
      logger.debug('failed to send Happy session death event', describeError(error));
    }

    await bounded('flush Happy session client', () => client.flush());
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  try {
    await client.close();
  } catch (error) {
    logger.debug('failed to close Happy session client', describeError(error));
  }
}

/** How long pi gets to exit after abort + shutdown before the process is sent SIGTERM. */
export const KILL_EXIT_GRACE_MS = 10_000;

/**
 * The phone's killSession. Interactive pi honours `ctx.shutdown()` only once the
 * agent is idle, so a running turn (a long tool call, a streaming reply) would
 * delay the exit until it ended on its own: abort it first. A tool that ignores
 * the abort would still keep pi alive, so after {@link KILL_EXIT_GRACE_MS} the
 * process gets SIGTERM, which pi handles by shutting down gracefully. The timer
 * is unref'd: it never keeps an exiting process up, and it simply never fires
 * when pi has exited by then.
 */
export function killPiSession(
  ctx: Pick<PiHappyExtensionContext, 'isIdle' | 'abort' | 'shutdown'>,
  graceMs: number = KILL_EXIT_GRACE_MS,
): void {
  try {
    if (!ctx.isIdle()) {
      ctx.abort();
    }
  } catch (error) {
    logger.debug('failed to abort the running turn before shutdown', describeError(error));
  }

  const fallback = setTimeout(() => {
    logger.warn('pi did not exit after killSession; sending SIGTERM to the process');
    try {
      process.kill(process.pid, 'SIGTERM');
    } catch (error) {
      logger.debug('failed to SIGTERM the pi process', describeError(error));
    }
  }, graceMs);
  fallback.unref?.();

  try {
    ctx.shutdown();
  } catch (error) {
    clearTimeout(fallback);
    throw error;
  }
}
