import { describe, expect, it, vi } from 'vitest';

import { OfflineHappySessionStub } from '../offline-stub';
import { archiveAndCloseClient, SHUTDOWN_BUDGET_MS } from '../session-shutdown';
import { ConnectionState } from '../types';
import type { HappySessionClientLike } from '../offline-stub';

function fakeClient(state: ConnectionState): HappySessionClientLike & {
  updateLifecycleState: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  sendSessionDeath: ReturnType<typeof vi.fn>;
} {
  const never = () => new Promise<void>(() => undefined);
  return {
    getConnectionState: () => state,
    updateLifecycleState: vi.fn(never),
    flush: vi.fn(never),
    close: vi.fn(async () => undefined),
    sendSessionDeath: vi.fn(),
  } as never;
}

describe('archiveAndCloseClient', () => {
  it.each([ConnectionState.Disconnected, ConnectionState.Offline, ConnectionState.Connecting])(
    'closes at once without waiting when the client is %s',
    async state => {
      const client = fakeClient(state);
      const startedAt = Date.now();

      await archiveAndCloseClient(client);

      expect(Date.now() - startedAt).toBeLessThan(500);
      expect(client.updateLifecycleState).not.toHaveBeenCalled();
      expect(client.flush).not.toHaveBeenCalled();
      expect(client.close).toHaveBeenCalledTimes(1);
    },
  );

  it('closes an offline stub at once and marks it closing', async () => {
    const stub = new OfflineHappySessionStub('tag', {} as never);
    const startedAt = Date.now();

    await archiveAndCloseClient(stub);

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(stub.isClosed()).toBe(true);
  });

  it('keeps waiting up to the budget when connected', async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient(ConnectionState.Connected);
      let done = false;
      void archiveAndCloseClient(client).then(() => { done = true; });

      await vi.advanceTimersByTimeAsync(SHUTDOWN_BUDGET_MS - 100);
      expect(done).toBe(false);
      expect(client.updateLifecycleState).toHaveBeenCalledWith('archived');

      await vi.advanceTimersByTimeAsync(200);
      expect(done).toBe(true);
      expect(client.sendSessionDeath).toHaveBeenCalledTimes(1);
      expect(client.flush).toHaveBeenCalledTimes(1);
      expect(client.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
