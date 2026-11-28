import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Metadata } from '@/api/types';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), debugLargeJson: vi.fn(), warn: vi.fn() } }));

import { encodeBase64 } from '@/api/encryption';
import {
  EXTERNALLY_STARTED_SESSION_LABEL,
  onHappySessionWebhook,
  type SessionTrackingStore,
} from '../sessionTracking';
import type { SessionEncryptionData, TrackedSession } from '../types';

function createMetadata(overrides: Partial<Metadata> = {}): Metadata {
  return {
    path: '/workspace/project',
    host: 'test-host',
    homeDir: '/Users/test',
    happyHomeDir: '/Users/test/.happy',
    happyLibDir: '/Users/test/.happy/lib',
    happyToolsDir: '/Users/test/.happy/tools',
    startedBy: 'terminal',
    hostPid: 4242,
    ...overrides,
  };
}

function createPiMetadata(overrides: Partial<Metadata> = {}): Metadata {
  return createMetadata({ flavor: 'pi', ...overrides });
}

function createEncryption(fill: number, overrides: Partial<SessionEncryptionData> = {}): SessionEncryptionData {
  return {
    encryptionKey: new Uint8Array(32).fill(fill),
    encryptionVariant: 'dataKey',
    seq: 7,
    metadataVersion: 2,
    agentStateVersion: 3,
    ...overrides,
  };
}

describe('daemon session tracking', () => {
  let pidToTrackedSession: Map<number, TrackedSession>;
  let pidToAwaiter: Map<number, (session: TrackedSession) => void>;
  let store: { persistSession: ReturnType<typeof vi.fn>; removePersistedSession: ReturnType<typeof vi.fn> };
  let options: { store: SessionTrackingStore; registeringPids: Set<number>; sessionIdToFinishedSession: Map<string, TrackedSession> };

  beforeEach(() => {
    pidToTrackedSession = new Map();
    pidToAwaiter = new Map();
    store = { persistSession: vi.fn(), removePersistedSession: vi.fn() };
    options = {
      store: store as unknown as SessionTrackingStore,
      registeringPids: new Set(),
      sessionIdToFinishedSession: new Map(),
    };
  });

  const webhook = (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData) =>
    onHappySessionWebhook(pidToTrackedSession, pidToAwaiter, sessionId, metadata, encryption, options);

  it('replaces externally-started pi sessions when the same pid reports a different session id', () => {
    const firstMetadata = createPiMetadata({ machineId: 'machine-a' });
    const secondMetadata = createPiMetadata({ machineId: 'machine-a', name: 'switched-session' });

    webhook('session-1', firstMetadata);
    webhook('session-2', secondMetadata);

    expect(pidToTrackedSession.size).toBe(1);
    expect(pidToTrackedSession.get(4242)).toEqual({
      startedBy: EXTERNALLY_STARTED_SESSION_LABEL,
      happySessionId: 'session-2',
      happySessionMetadataFromLocalWebhook: secondMetadata,
      encryption: undefined,
      pid: 4242,
    });
  });

  describe('same-pid replacement is pi-only', () => {
    const notReplaced = (tracked: TrackedSession | undefined, id: string, metadata: Metadata) => {
      expect(pidToTrackedSession.get(4242)).toBe(tracked);
      expect(tracked?.happySessionId).toBe(id);
      expect(tracked?.happySessionMetadataFromLocalWebhook).toBe(metadata);
    };

    it.each(['claude', 'codex', 'gemini', 'rig', undefined])('ignores a different session id from %s on a tracked external pid', (flavor) => {
      const firstMetadata = createMetadata({ flavor });
      webhook('session-1', firstMetadata, createEncryption(1));
      const tracked = pidToTrackedSession.get(4242);

      webhook('session-2', createMetadata({ flavor, name: 'hijack' }), createEncryption(2));

      notReplaced(tracked, 'session-1', firstMetadata);
      expect(tracked?.encryption?.encryptionKey[0]).toBe(1);
      expect(store.removePersistedSession).not.toHaveBeenCalled();
    });

    it('ignores a pi report against a tracked non-pi external pid', () => {
      const firstMetadata = createMetadata({ flavor: 'claude' });
      webhook('session-1', firstMetadata);
      const tracked = pidToTrackedSession.get(4242);

      webhook('session-2', createPiMetadata());

      notReplaced(tracked, 'session-1', firstMetadata);
      expect(store.removePersistedSession).not.toHaveBeenCalled();
    });

    it('ignores a non-pi report against a tracked pi external pid', () => {
      const firstMetadata = createPiMetadata();
      webhook('session-1', firstMetadata);
      const tracked = pidToTrackedSession.get(4242);

      webhook('session-2', createMetadata({ flavor: 'claude' }));

      notReplaced(tracked, 'session-1', firstMetadata);
      expect(store.removePersistedSession).not.toHaveBeenCalled();
    });

    it('ignores a pi report with a different machineId against an external pi pid', () => {
      const firstMetadata = createPiMetadata({ machineId: 'machine-a' });
      webhook('session-1', firstMetadata);
      const tracked = pidToTrackedSession.get(4242);

      webhook('session-2', createPiMetadata({ machineId: 'machine-b' }), createEncryption(2));

      notReplaced(tracked, 'session-1', firstMetadata);
      expect(store.persistSession).not.toHaveBeenCalled();
      expect(store.removePersistedSession).not.toHaveBeenCalled();
    });

    it('still replaces when both the report and the tracked entry are pi', () => {
      webhook('session-1', createPiMetadata());
      const secondMetadata = createPiMetadata({ name: 'next' });
      webhook('session-2', secondMetadata);

      expect(pidToTrackedSession.get(4242)?.happySessionId).toBe('session-2');
      expect(pidToTrackedSession.get(4242)?.happySessionMetadataFromLocalWebhook).toBe(secondMetadata);
      expect(store.removePersistedSession).toHaveBeenCalledWith('session-1');
    });

    describe('daemon-spawned pid', () => {
      const daemonPi = (overrides: Partial<TrackedSession> = {}): TrackedSession => {
        const tracked: TrackedSession = {
          startedBy: 'daemon', pid: 4242, happySessionId: 'daemon-session', spawnedAgent: 'pi',
          happySessionMetadataFromLocalWebhook: createPiMetadata(), ...overrides,
        };
        pidToTrackedSession.set(4242, tracked);
        return tracked;
      };

      it('replaces a daemon pi session when the same pid reports a new pi session, forgetting the old one', () => {
        const tracked = daemonPi({ encryption: createEncryption(1) });
        options.sessionIdToFinishedSession.set('daemon-session', { startedBy: 'persisted', happySessionId: 'daemon-session', pid: 0 });
        const nextMetadata = createPiMetadata({ name: 'after /new' });
        const nextEncryption = createEncryption(2);

        webhook('next-session', nextMetadata, nextEncryption);

        expect(pidToTrackedSession.get(4242)).toBe(tracked);
        expect(tracked.startedBy).toBe('daemon');
        expect(tracked.happySessionId).toBe('next-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(nextMetadata);
        expect(tracked.encryption).toBe(nextEncryption);
        expect(store.persistSession).toHaveBeenCalledWith('next-session', expect.objectContaining({ metadata: nextMetadata }));
        expect(store.removePersistedSession).toHaveBeenCalledWith('daemon-session');
        expect(options.sessionIdToFinishedSession.has('daemon-session')).toBe(false);
      });

      it('does not carry the old key over when the replacement report has no encryption', () => {
        const tracked = daemonPi({ encryption: createEncryption(1) });
        webhook('next-session', createPiMetadata());
        expect(tracked.encryption).toBeUndefined();
      });

      it('ignores a non-pi report against a daemon pi entry', () => {
        const tracked = daemonPi();
        const metadata = tracked.happySessionMetadataFromLocalWebhook;

        webhook('other-session', createMetadata({ flavor: 'claude' }), createEncryption(2));

        expect(tracked.happySessionId).toBe('daemon-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(metadata);
        expect(store.persistSession).not.toHaveBeenCalled();
        expect(store.removePersistedSession).not.toHaveBeenCalled();
      });

      it('ignores a forged pi report against a daemon claude entry', () => {
        const metadata = createMetadata({ flavor: 'claude' });
        const tracked = daemonPi({ spawnedAgent: undefined, happySessionMetadataFromLocalWebhook: metadata });

        webhook('other-session', createPiMetadata(), createEncryption(2));

        expect(tracked.happySessionId).toBe('daemon-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(metadata);
        expect(store.persistSession).not.toHaveBeenCalled();
        expect(store.removePersistedSession).not.toHaveBeenCalled();
      });

      it('ignores a pi report against a daemon entry that merely self-reported flavor pi (no spawnedAgent)', () => {
        const metadata = createPiMetadata();
        const tracked = daemonPi({ spawnedAgent: undefined, happySessionMetadataFromLocalWebhook: metadata });

        webhook('other-session', createPiMetadata(), createEncryption(2));

        expect(tracked.happySessionId).toBe('daemon-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(metadata);
        expect(store.persistSession).not.toHaveBeenCalled();
        expect(store.removePersistedSession).not.toHaveBeenCalled();
      });

      it('ignores a different claude session id reported for a daemon claude entry', () => {
        const metadata = createMetadata({ flavor: 'claude' });
        const tracked = daemonPi({ spawnedAgent: undefined, happySessionMetadataFromLocalWebhook: metadata });

        webhook('other-session', createMetadata({ flavor: 'claude', name: 'hijack' }), createEncryption(2));

        expect(tracked.happySessionId).toBe('daemon-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(metadata);
        expect(store.persistSession).not.toHaveBeenCalled();
        expect(store.removePersistedSession).not.toHaveBeenCalled();
      });

      it('ignores a pi report with a different machineId against a daemon pi entry', () => {
        const metadata = createPiMetadata({ machineId: 'machine-a' });
        const tracked = daemonPi({ happySessionMetadataFromLocalWebhook: metadata });

        webhook('other-session', createPiMetadata({ machineId: 'machine-b' }), createEncryption(2));

        expect(tracked.happySessionId).toBe('daemon-session');
        expect(tracked.happySessionMetadataFromLocalWebhook).toBe(metadata);
        expect(store.persistSession).not.toHaveBeenCalled();
      });

      it('accepts a pi replacement when only one side carries a machineId', () => {
        const tracked = daemonPi({ happySessionMetadataFromLocalWebhook: createPiMetadata() });
        webhook('next-session', createPiMetadata({ machineId: 'machine-a' }));
        expect(tracked.happySessionId).toBe('next-session');
      });

      // Documents the residual race: a daemon entry has no id before its first
      // report, so whichever report arrives first fills it (the webhook cannot
      // tell a forgery from the real session). The legitimate report then counts
      // as a replacement: accepted when machineIds agree, ignored when the
      // forgery carried a different one.
      describe('racing pi report before the legitimate first report', () => {
        const pending = () => {
          const tracked = daemonPi({ happySessionId: undefined, happySessionMetadataFromLocalWebhook: undefined });
          const awaiter = vi.fn();
          pidToAwaiter.set(4242, awaiter);
          return { tracked, awaiter };
        };

        it('takes the racing report as the first report; the legitimate report then replaces it when machineIds agree', () => {
          const { tracked, awaiter } = pending();

          webhook('forged-session', createPiMetadata({ machineId: 'machine-a' }));
          expect(tracked.happySessionId).toBe('forged-session');
          expect(awaiter).toHaveBeenCalledWith(tracked);

          webhook('real-session', createPiMetadata({ machineId: 'machine-a' }));
          expect(tracked.happySessionId).toBe('real-session');
          expect(store.removePersistedSession).toHaveBeenCalledWith('forged-session');
          expect(awaiter).toHaveBeenCalledTimes(1);
        });

        it('keeps the racing report when the legitimate one has a different machineId', () => {
          const { tracked } = pending();

          webhook('forged-session', createPiMetadata({ machineId: 'machine-x' }));
          webhook('real-session', createPiMetadata({ machineId: 'machine-a' }));

          expect(tracked.happySessionId).toBe('forged-session');
        });
      });

      it('ignores a pi report against a reconnect child that has no metadata yet', () => {
        const tracked = daemonPi({ spawnedAgent: undefined, happySessionMetadataFromLocalWebhook: undefined });
        webhook('other-session', createPiMetadata(), createEncryption(2));
        expect(tracked.happySessionId).toBe('daemon-session');
        expect(store.persistSession).not.toHaveBeenCalled();
      });

      it('lets the first report resolve the spawn awaiter, then replaces on a later new session', () => {
        const tracked = daemonPi({ happySessionId: undefined, happySessionMetadataFromLocalWebhook: undefined });
        const awaiter = vi.fn();
        pidToAwaiter.set(4242, awaiter);

        webhook('first-session', createPiMetadata());
        expect(awaiter).toHaveBeenCalledTimes(1);
        expect(awaiter).toHaveBeenCalledWith(tracked);
        expect(tracked.happySessionId).toBe('first-session');
        expect(store.removePersistedSession).not.toHaveBeenCalled();

        webhook('second-session', createPiMetadata({ name: 'next' }));
        expect(awaiter).toHaveBeenCalledTimes(1);
        expect(tracked.happySessionId).toBe('second-session');
        expect(store.removePersistedSession).toHaveBeenCalledWith('first-session');
      });
    });
  });

  it('keeps the tracked object, so a lookup by the new session id finds it and the old id no longer does', () => {
    webhook('session-1', createPiMetadata());
    const tracked = pidToTrackedSession.get(4242);
    webhook('session-2', createPiMetadata({ name: 'next' }));

    const byId = (id: string) => [...pidToTrackedSession.values()].find((s) => s.happySessionId === id);
    expect(byId('session-2')).toBe(tracked);
    expect(byId('session-1')).toBeUndefined();
  });

  it('ignores a repeated webhook for the same pid and session id', () => {
    const metadata = createMetadata();
    webhook('session-1', metadata);
    const tracked = pidToTrackedSession.get(4242);
    webhook('session-1', createMetadata({ name: 'renamed' }));

    expect(pidToTrackedSession.get(4242)).toBe(tracked);
    expect(tracked?.happySessionMetadataFromLocalWebhook).toBe(metadata);
    expect(store.removePersistedSession).not.toHaveBeenCalled();
  });

  it('ignores a webhook without hostPid', () => {
    webhook('session-1', createMetadata({ hostPid: undefined }), createEncryption(1));
    expect(pidToTrackedSession.size).toBe(0);
    expect(store.persistSession).not.toHaveBeenCalled();
  });

  it('still updates daemon-spawned sessions and resolves pending awaiters', () => {
    const childProcess = { kill: vi.fn() } as unknown as NonNullable<TrackedSession['childProcess']>;
    const trackedSession: TrackedSession = { startedBy: 'daemon', pid: 5150, childProcess };
    pidToTrackedSession.set(5150, trackedSession);
    const awaiter = vi.fn();
    pidToAwaiter.set(5150, awaiter);
    options.registeringPids.add(5150);
    const metadata = createMetadata({ hostPid: 5150, machineId: 'daemon-machine' });

    webhook('daemon-session-1', metadata);

    expect(trackedSession.happySessionId).toBe('daemon-session-1');
    expect(trackedSession.happySessionMetadataFromLocalWebhook).toEqual(metadata);
    expect(trackedSession.startedBy).toBe('daemon');
    expect(awaiter).toHaveBeenCalledWith(trackedSession);
    expect(pidToAwaiter.has(5150)).toBe(false);
    expect(options.registeringPids.has(5150)).toBe(false);
  });

  describe('encryption', () => {
    it('persists encryption in the saved-session format and tracks it for a new external session', () => {
      const encryption = createEncryption(9);
      const metadata = createMetadata();
      webhook('session-1', metadata, encryption);

      expect(pidToTrackedSession.get(4242)?.encryption).toBe(encryption);
      expect(store.persistSession).toHaveBeenCalledTimes(1);
      expect(store.persistSession).toHaveBeenCalledWith('session-1', expect.objectContaining({
        encryptionKey: encodeBase64(encryption.encryptionKey),
        encryptionVariant: 'dataKey',
        seq: 7,
        metadataVersion: 2,
        agentStateVersion: 3,
        metadata,
        savedAt: expect.any(Number),
        lastAliveAt: expect.any(Number),
      }));
    });

    it('persists nothing when the webhook carries no encryption', () => {
      webhook('session-1', createMetadata());
      expect(store.persistSession).not.toHaveBeenCalled();
    });

    it('merges encryption into a daemon-spawned session, keeping the reserved one when the webhook has none', () => {
      const reserved = createEncryption(1);
      const trackedSession: TrackedSession = { startedBy: 'daemon', pid: 5150, encryption: reserved };
      pidToTrackedSession.set(5150, trackedSession);
      const metadata = createMetadata({ hostPid: 5150 });

      webhook('daemon-session-1', metadata);
      expect(trackedSession.encryption).toBe(reserved);

      const fresh = createEncryption(2);
      webhook('daemon-session-1', metadata, fresh);
      expect(trackedSession.encryption).toBe(fresh);
    });

    it('rejects a mismatched session id from a reconnect pid before persisting anything', () => {
      const reserved = createEncryption(1);
      const trackedSession: TrackedSession = {
        startedBy: 'daemon', pid: 5150, happySessionId: 'old-session', encryption: reserved,
      };
      pidToTrackedSession.set(5150, trackedSession);
      options.registeringPids.add(5150);
      const awaiter = vi.fn();
      pidToAwaiter.set(5150, awaiter);

      webhook('wrong-session', createMetadata({ hostPid: 5150 }), createEncryption(2));

      expect(store.persistSession).not.toHaveBeenCalled();
      expect(trackedSession.happySessionId).toBe('old-session');
      expect(trackedSession.encryption).toBe(reserved);
      expect(options.registeringPids.has(5150)).toBe(true);
      expect(awaiter).not.toHaveBeenCalled();
    });

    it.each([
      ['non-pi', createMetadata({ flavor: 'claude' }), createMetadata({ flavor: 'claude', name: 'forged' })],
      ['pi report against non-pi entry', createMetadata({ flavor: 'claude' }), createPiMetadata({ name: 'forged' })],
      ['non-pi report against pi entry', createPiMetadata(), createMetadata({ flavor: 'claude', name: 'forged' })],
    ])('persists nothing for an ignored different-id webhook with encryption (%s)', (_label, first, forged) => {
      webhook('session-1', first);
      const tracked = pidToTrackedSession.get(4242);

      webhook('session-2', forged, createEncryption(2));

      expect(store.persistSession).not.toHaveBeenCalled();
      expect(store.removePersistedSession).not.toHaveBeenCalled();
      expect(pidToTrackedSession.get(4242)).toBe(tracked);
      expect(tracked?.happySessionId).toBe('session-1');
    });

    it('does not carry the old session key over to a replacement session', () => {
      webhook('session-1', createPiMetadata(), createEncryption(1));
      webhook('session-2', createPiMetadata({ name: 'next' }));
      expect(pidToTrackedSession.get(4242)?.encryption).toBeUndefined();
    });

    it('replaces tracked encryption and persists the new session, then forgets the old one', () => {
      const secondEncryption = createEncryption(2);
      const secondMetadata = createPiMetadata({ name: 'next' });
      webhook('session-1', createPiMetadata(), createEncryption(1));
      webhook('session-2', secondMetadata, secondEncryption);

      expect(pidToTrackedSession.get(4242)?.encryption).toBe(secondEncryption);
      expect(store.persistSession).toHaveBeenLastCalledWith('session-2', expect.objectContaining({
        encryptionKey: encodeBase64(secondEncryption.encryptionKey),
        metadata: secondMetadata,
      }));
      expect(store.persistSession).toHaveBeenCalledTimes(2);
      expect(store.removePersistedSession).toHaveBeenCalledTimes(1);
      expect(store.removePersistedSession).toHaveBeenCalledWith('session-1');
      expect(store.persistSession.mock.invocationCallOrder[1]).toBeLessThan(store.removePersistedSession.mock.invocationCallOrder[0]);
    });

    it('also drops the old session from the finished-session cache', () => {
      webhook('session-1', createPiMetadata());
      options.sessionIdToFinishedSession.set('session-1', { startedBy: 'persisted', happySessionId: 'session-1', pid: 0 });
      options.sessionIdToFinishedSession.set('other', { startedBy: 'persisted', happySessionId: 'other', pid: 0 });

      webhook('session-2', createPiMetadata());

      expect([...options.sessionIdToFinishedSession.keys()]).toEqual(['other']);
    });
  });
});
