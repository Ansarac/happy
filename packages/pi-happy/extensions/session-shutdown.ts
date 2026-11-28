import { describeError, logger } from '../vendor/logger';
import type { HappySessionClientLike } from './offline-stub';
import { ConnectionState } from './types';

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
