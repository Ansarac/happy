import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { OfflineHappySessionStub } from '../offline-stub';
import { archiveAndCloseClient, KILL_EXIT_GRACE_MS, killPiSession, SHUTDOWN_BUDGET_MS } from '../session-shutdown';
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

describe('killPiSession', () => {
  let kill: MockInstance<typeof process.kill>;

  beforeEach(() => {
    vi.useFakeTimers();
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });

  afterEach(() => {
    kill.mockRestore();
    vi.useRealTimers();
  });

  it('aborts a running turn first, then shuts down', () => {
    const calls: string[] = [];
    killPiSession({
      isIdle: () => false,
      abort: () => { calls.push('abort'); },
      shutdown: () => { calls.push('shutdown'); },
    });
    expect(calls).toEqual(['abort', 'shutdown']);
  });

  it('only shuts down when idle', () => {
    const abort = vi.fn();
    const shutdown = vi.fn();
    killPiSession({ isIdle: () => true, abort, shutdown });
    expect(abort).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('still shuts down when abort throws', () => {
    const shutdown = vi.fn();
    killPiSession({ isIdle: () => false, abort: () => { throw new Error('boom'); }, shutdown });
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('sends SIGTERM to its own process when pi has not exited within the grace period', () => {
    killPiSession({ isIdle: () => false, abort: vi.fn(), shutdown: vi.fn() });

    vi.advanceTimersByTime(KILL_EXIT_GRACE_MS - 1);
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
  });

  it('honours a custom grace period', () => {
    killPiSession({ isIdle: () => true, abort: vi.fn(), shutdown: vi.fn() }, 500);
    vi.advanceTimersByTime(500);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM');
  });

  it('unrefs the fallback timer so it never keeps the process alive', () => {
    const unref = vi.fn();
    const original = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      const timer = original(fn, ms) as unknown as { unref?: () => unknown };
      const realUnref = timer.unref?.bind(timer);
      timer.unref = () => { unref(); return realUnref?.(); };
      return timer;
    }) as never);
    try {
      killPiSession({ isIdle: () => true, abort: vi.fn(), shutdown: vi.fn() });
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not send SIGTERM when shutdown itself throws', () => {
    expect(() => killPiSession({ isIdle: () => true, abort: vi.fn(), shutdown: () => { throw new Error('stale'); } })).toThrow('stale');
    vi.advanceTimersByTime(KILL_EXIT_GRACE_MS * 2);
    expect(kill).not.toHaveBeenCalled();
  });
});
