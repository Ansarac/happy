import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionEnvelope, UserMessage } from '@slopus/happy-wire';
import {
  decodeBase64,
  decrypt,
  decryptBoxBundle,
  deriveBlobKey,
  deriveContentKeyPair,
  encodeBase64,
  encrypt,
  encryptBlob,
  getRandomBytes,
} from 'happy-agent/encryption';

import type {
  PiHappyCredentials,
  PiHappyDataKeyCredentials,
  PiHappyLegacyCredentials,
} from '../credentials';
import {
  HappySessionClient,
  type HappySession,
  type HappySessionAgentState,
  type HappySessionMetadata,
} from '../happy-session-client';
import { OfflineHappySessionStub } from '../offline-stub';
import { archiveAndCloseClient } from '../session-shutdown';
import { ConnectionState } from '../types';

const { mockIo, mockAxiosGet, mockAxiosPost } = vi.hoisted(() => ({
  mockIo: vi.fn(),
  mockAxiosGet: vi.fn(),
  mockAxiosPost: vi.fn(),
}));

vi.mock('socket.io-client', () => ({
  io: mockIo,
}));

vi.mock('axios', () => {
  const axiosLike = {
    get: mockAxiosGet,
    post: mockAxiosPost,
    isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: unknown })?.isAxiosError),
  };

  return {
    default: axiosLike,
  };
});

type Handler = (...args: any[]) => void;

function createMockSocket() {
  const handlers: Record<string, Handler[]> = {};
  const managerHandlers: Record<string, Handler[]> = {};

  const socket = {
    connected: false,
    connect: vi.fn(() => {
      socket.connected = true;
    }),
    on: vi.fn((event: string, handler: Handler) => {
      handlers[event] ??= [];
      handlers[event].push(handler);
      return socket;
    }),
    emit: vi.fn((event: string, ...args: unknown[]) => {
      if (event === 'ping') {
        const callback = args[0];
        if (typeof callback === 'function') {
          callback();
        }
      }
    }),
    emitWithAck: vi.fn(async () => ({ result: 'error' as const })),
    timeout: vi.fn((_ms: number) => socket),
    close: vi.fn(() => {
      socket.connected = false;
    }),
    volatile: {
      emit: vi.fn(),
    },
    io: {
      on: vi.fn((event: string, handler: Handler) => {
        managerHandlers[event] ??= [];
        managerHandlers[event].push(handler);
      }),
    },
  };

  return {
    socket,
    emit(event: string, ...args: unknown[]) {
      for (const handler of handlers[event] ?? []) {
        handler(...args);
      }
    },
    emitManager(event: string, ...args: unknown[]) {
      for (const handler of managerHandlers[event] ?? []) {
        handler(...args);
      }
    },
  };
}

async function waitFor(check: () => void, timeoutMs: number = 2_000): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      check();
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  throw lastError;
}

function makeLegacyCredentials(): PiHappyLegacyCredentials {
  const secret = getRandomBytes(32);
  return {
    token: 'test-token',
    encryption: {
      type: 'legacy',
      secret,
    },
    contentKeyPair: deriveContentKeyPair(secret),
  };
}

function makeDataKeyCredentials(): {
  credentials: PiHappyDataKeyCredentials;
  contentKeyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
} {
  const secret = getRandomBytes(32);
  const contentKeyPair = deriveContentKeyPair(secret);
  return {
    credentials: {
      token: 'test-token',
      encryption: {
        type: 'dataKey',
        publicKey: contentKeyPair.publicKey,
        machineKey: getRandomBytes(32),
      },
    },
    contentKeyPair,
  };
}

function makeMetadata(overrides: Partial<HappySessionMetadata> = {}): HappySessionMetadata {
  return {
    path: '/tmp/project',
    host: 'localhost',
    homeDir: '/Users/steve',
    happyHomeDir: '/Users/steve/.happy',
    happyLibDir: '',
    happyToolsDir: '',
    ...overrides,
  };
}

function makeSession(overrides: Partial<HappySession> = {}): HappySession {
  return {
    id: 'session-123',
    seq: 0,
    encryptionKey: getRandomBytes(32),
    encryptionVariant: 'legacy',
    metadata: makeMetadata(),
    metadataVersion: 1,
    agentState: null,
    agentStateVersion: 0,
    ...overrides,
  };
}

function encryptContent(
  session: HappySession,
  content: unknown,
): string {
  return encodeBase64(encrypt(session.encryptionKey, session.encryptionVariant, content));
}

describe('HappySessionClient', () => {
  let socketControl: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    socketControl = createMockSocket();
    mockIo.mockReturnValue(socketControl.socket);
  });

  afterEach(async () => {
    vi.useRealTimers();
  });

  it('creates a session with encrypted metadata and data-key session key', async () => {
    const { credentials, contentKeyPair } = makeDataKeyCredentials();
    const metadata = makeMetadata({ name: 'pi session' });
    const state: HappySessionAgentState = { controlledByUser: false };

    mockAxiosPost.mockImplementationOnce(async (_url: string, body: any) => ({
      data: {
        session: {
          id: 'created-session',
          seq: 7,
          metadata: body.metadata,
          metadataVersion: 2,
          agentState: body.agentState,
          agentStateVersion: 3,
        },
      },
    }));

    const client = await HappySessionClient.create(credentials, {
      serverUrl: 'https://server.test',
      cwd: '/tmp/project',
    }, 'tag-123', metadata, state);

    expect(client).toBeInstanceOf(HappySessionClient);
    expect(mockAxiosPost).toHaveBeenCalledWith(
      'https://server.test/v1/sessions',
      expect.objectContaining({
        tag: 'tag-123',
        metadata: expect.any(String),
        agentState: expect.any(String),
        dataEncryptionKey: expect.any(String),
      }),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );

    const requestBody = mockAxiosPost.mock.calls[0][1];
    const decryptedSessionKey = decryptBoxBundle(
      decodeBase64(requestBody.dataEncryptionKey).slice(1),
      contentKeyPair.secretKey,
    );

    expect(decryptedSessionKey).toEqual((client as any).encryptionKey);
    expect((client as any).encryptionVariant).toBe('dataKey');
    expect(client?.getMetadata()).toMatchObject(metadata);
    expect(client?.getAgentState()).toEqual(state);

    await client?.close();
  });

  it('registers the transcribe RPC next to abort and killSession', () => {
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {
      cwd: '/tmp/project',
    });

    for (const method of ['transcribe', 'abort', 'killSession']) {
      expect(client.rpcHandlerManager.hasHandler(method)).toBe(true);
    }
  });

  it('answers transcribe with the key from getTranscribeToken when DATABRICKS_TOKEN is unset', async () => {
    const saved = process.env.DATABRICKS_TOKEN;
    delete process.env.DATABRICKS_TOKEN;
    try {
      const session = makeSession();
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', session, {
        cwd: '/tmp/project',
        getTranscribeToken: async () => 'pi-key',
      });
      mockAxiosPost.mockResolvedValueOnce({
        status: 200,
        data: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }),
      });

      const response = await client.rpcHandlerManager.handleRequest({
        method: `${session.id}:transcribe`,
        params: encryptContent(session, { audio: Buffer.from('audio').toString('base64'), mimeType: 'audio/mp4' }),
      });

      expect(decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(response))).toMatchObject({
        success: true,
        text: 'hello',
      });
      expect(mockAxiosPost.mock.calls[0]![2].headers.Authorization).toBe('Bearer pi-key');
    } finally {
      if (saved === undefined) delete process.env.DATABRICKS_TOKEN;
      else process.env.DATABRICKS_TOKEN = saved;
    }
  });

  it('encrypts outbound session protocol messages and routes fetched user messages', async () => {
    const credentials = makeLegacyCredentials();
    const session = makeSession();
    const client = new HappySessionClient(credentials, 'https://server.test', session, {
      cwd: '/tmp/project',
    });

    const envelope: SessionEnvelope = {
      id: 'env-1',
      time: Date.now(),
      role: 'agent',
      turn: 'turn-1',
      ev: { t: 'text', text: 'hello from pi' },
    };

    mockAxiosPost.mockResolvedValueOnce({
      data: {
        messages: [{ id: 'msg-1', seq: 1, localId: 'local-1', createdAt: 1, updatedAt: 1 }],
      },
    });

    client.sendSessionProtocolMessage(envelope);

    await waitFor(() => {
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
    });

    const postedMessage = mockAxiosPost.mock.calls[0][1].messages[0];
    const decryptedOutgoing = decrypt(
      session.encryptionKey,
      session.encryptionVariant,
      decodeBase64(postedMessage.content),
    );

    expect(decryptedOutgoing).toEqual({
      role: 'session',
      content: envelope,
      meta: { sentFrom: 'cli' },
    });

    const receivedUserMessage: UserMessage = {
      role: 'user',
      content: {
        type: 'text',
        text: 'hello from mobile',
      },
    };
    const onUserMessage = vi.fn();
    client.onUserMessage(onUserMessage);

    mockAxiosGet.mockResolvedValueOnce({
      data: {
        messages: [{
          id: 'msg-2',
          seq: 2,
          content: {
            t: 'encrypted',
            c: encryptContent(session, receivedUserMessage),
          },
          localId: null,
          createdAt: 2,
          updatedAt: 2,
        }],
        hasMore: false,
      },
    });

    (client as any).lastSeq = 1;
    await (client as any).fetchMessages();

    expect(onUserMessage).toHaveBeenCalledWith(receivedUserMessage);
    expect((client as any).lastSeq).toBe(2);

    await client.close();
  });

  it('flushes the outbox in batches of at most 50 messages with latest batches first', async () => {
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {
      cwd: '/tmp/project',
    });

    (client as any).pendingOutbox = Array.from({ length: 55 }, (_, index) => ({
      content: `encrypted-${index}`,
      localId: `local-${index}`,
    }));

    mockAxiosPost
      .mockResolvedValueOnce({
        data: {
          messages: Array.from({ length: 50 }, (_, index) => ({
            id: `msg-${index + 6}`,
            seq: index + 6,
            localId: `local-${index + 5}`,
            createdAt: index + 6,
            updatedAt: index + 6,
          })),
        },
      })
      .mockResolvedValueOnce({
        data: {
          messages: Array.from({ length: 5 }, (_, index) => ({
            id: `msg-${index + 1}`,
            seq: index + 1,
            localId: `local-${index}`,
            createdAt: index + 1,
            updatedAt: index + 1,
          })),
        },
      });

    await (client as any).flushOutbox();

    expect(mockAxiosPost).toHaveBeenCalledTimes(2);
    expect(mockAxiosPost.mock.calls[0][1].messages).toHaveLength(50);
    expect(mockAxiosPost.mock.calls[1][1].messages).toHaveLength(5);
    expect(mockAxiosPost.mock.calls[0][1].messages[0].localId).toBe('local-5');
    expect(mockAxiosPost.mock.calls[1][1].messages[0].localId).toBe('local-0');
    expect((client as any).pendingOutbox).toHaveLength(0);
    // Our own seqs must not move the receive cursor (it would skip phone messages in between).
    expect((client as any).lastSeq).toBe(0);

    await client.close();
  });

  it('does not route a fetched message twice when the socket delivered it while the fetch was in flight', async () => {
    const session = makeSession();
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', session, {
      cwd: '/tmp/project',
    });
    const onUserMessage = vi.fn();
    client.onUserMessage(onUserMessage);

    const enc = (text: string) => encryptContent(session, { role: 'user', content: { type: 'text', text } });
    const row = (seq: number, text: string) => ({
      id: `msg-${seq}`, seq, content: { t: 'encrypted', c: enc(text) }, localId: null, createdAt: seq, updatedAt: seq,
    });

    // Cursor at 1 (message 1 already seen); fetch asks after_seq=1.
    (client as any).lastSeq = 1;
    let resolveGet!: (value: unknown) => void;
    mockAxiosGet.mockReturnValueOnce(new Promise(resolve => {
      resolveGet = resolve;
    }));
    const fetching = (client as any).fetchMessages();
    await waitFor(() => expect(mockAxiosGet).toHaveBeenCalledTimes(1));
    expect(mockAxiosGet.mock.calls[0][1].params.after_seq).toBe(1);

    // Socket delivers seq 2 while the request is in flight: routed once, cursor -> 2.
    socketControl.emit('update', {
      id: 'upd-2', seq: 2, createdAt: 2,
      body: { t: 'new-message', sid: session.id, message: row(2, 'from socket') },
    });
    expect(onUserMessage).toHaveBeenCalledTimes(1);
    expect((client as any).lastSeq).toBe(2);

    // The HTTP response contains seq 2 again plus a new seq 3.
    resolveGet({ data: { messages: [row(2, 'from socket'), row(3, 'only in fetch')], hasMore: false } });
    await fetching;

    expect(onUserMessage.mock.calls.map(call => call[0].content.text)).toEqual(['from socket', 'only in fetch']);
    expect((client as any).lastSeq).toBe(3);

    await client.close();
  });

  it('does not skip a phone message when our own post reports higher seqs', async () => {
    const session = makeSession();
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', session, {
      cwd: '/tmp/project',
    });
    const onUserMessage = vi.fn();
    client.onUserMessage(onUserMessage);

    (client as any).lastSeq = 4;
    (client as any).pendingOutbox = [{ content: 'x', localId: 'l' }];
    // The phone wrote seq 5 while our own message got seq 6.
    mockAxiosPost.mockResolvedValueOnce({ data: { messages: [{ id: 'm6', seq: 6, localId: 'l', createdAt: 6, updatedAt: 6 }] } });
    await (client as any).flushOutbox();
    expect((client as any).lastSeq).toBe(4);

    const phone = { id: 'm5', seq: 5, content: { t: 'encrypted', c: encryptContent(session, { role: 'user', content: { type: 'text', text: 'steer' } }) }, localId: null, createdAt: 5, updatedAt: 5 };
    mockAxiosGet.mockResolvedValueOnce({ data: { messages: [phone], hasMore: false } });
    await (client as any).fetchMessages();

    expect(onUserMessage).toHaveBeenCalledTimes(1);

    await client.close();
  });

  it('emits keepalive pings over the socket', async () => {
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {
      cwd: '/tmp/project',
    });

    client.keepAlive(true, 'remote');

    expect(socketControl.socket.volatile.emit).toHaveBeenCalledWith(
      'session-alive',
      expect.objectContaining({
        sid: 'session-123',
        thinking: true,
        mode: 'remote',
      }),
    );

    await client.close();
  });

  it('returns an offline stub when startup happens without network connectivity', async () => {
    const metadata = makeMetadata();
    mockAxiosPost.mockRejectedValueOnce({ code: 'ECONNREFUSED' });

    const client = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
      serverUrl: 'https://server.test',
      cwd: '/tmp/project',
      initialReconnectDelayMs: 60_000,
    }, 'offline-tag', metadata, null);

    expect(client).toBeInstanceOf(OfflineHappySessionStub);
    expect(client.sessionId).toBe('offline-offline-tag');
    expect(client.getConnectionState()).toBe(ConnectionState.Offline);

    await expect(client.updateLifecycleState('archived')).resolves.toBeUndefined();
    expect(client.getMetadata()).toMatchObject({ lifecycleState: 'archived' });

    await client.close();
  });

  it('swaps in a real client when offline reconnection succeeds later and preserves offline metadata/state changes', async () => {
    vi.useFakeTimers();

    const metadata = makeMetadata();
    const onSessionSwap = vi.fn();

    mockAxiosPost
      .mockRejectedValueOnce({ code: 'ECONNREFUSED' })
      .mockImplementationOnce(async (_url: string, body: any) => ({
        data: {
          session: {
            id: 'reconnected-session',
            seq: 1,
            metadata: body.metadata,
            metadataVersion: 1,
            agentState: body.agentState,
            agentStateVersion: body.agentState ? 1 : 0,
          },
        },
      }));

    const client = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
      serverUrl: 'https://server.test',
      cwd: '/tmp/project',
      initialReconnectDelayMs: 100,
      healthCheck: vi.fn(async () => undefined),
      onSessionSwap,
    }, 'reconnect-tag', metadata, null);

    expect(client).toBeInstanceOf(OfflineHappySessionStub);

    await client.updateLifecycleState('archived');
    await client.updateAgentState(() => ({ controlledByUser: true }));

    await vi.advanceTimersByTimeAsync(100);
    await waitFor(() => {
      expect(onSessionSwap).toHaveBeenCalledTimes(1);
      expect(onSessionSwap.mock.calls[0][0]).toBeInstanceOf(HappySessionClient);
    });

    const recovered = onSessionSwap.mock.calls[0][0] as HappySessionClient;
    expect(recovered.getMetadata()).toMatchObject({ lifecycleState: 'archived' });
    expect(recovered.getAgentState()).toEqual({ controlledByUser: true });

    await client.close();
  });

  it('retains the recovered live client even when onSessionSwap is omitted', async () => {
    vi.useFakeTimers();

    mockAxiosPost
      .mockRejectedValueOnce({ code: 'ECONNREFUSED' })
      .mockImplementationOnce(async (_url: string, body: any) => ({
        data: {
          session: {
            id: 'reconnected-session',
            seq: 1,
            metadata: body.metadata,
            metadataVersion: 1,
            agentState: body.agentState,
            agentStateVersion: body.agentState ? 1 : 0,
          },
        },
      }));

    const client = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
      serverUrl: 'https://server.test',
      cwd: '/tmp/project',
      initialReconnectDelayMs: 100,
      healthCheck: vi.fn(async () => undefined),
    }, 'reconnect-tag', makeMetadata(), null);

    expect(client).toBeInstanceOf(OfflineHappySessionStub);
    expect(client.sessionId).toBe('offline-reconnect-tag');

    await vi.advanceTimersByTimeAsync(100);
    await waitFor(() => {
      expect(client.sessionId).toBe('reconnected-session');
      expect(client.getConnectionState()).toBe(ConnectionState.Connecting);
    });

    socketControl.socket.emit.mockClear();
    client.sendSessionDeath();
    expect(socketControl.socket.emit).toHaveBeenCalledWith(
      'session-end',
      expect.objectContaining({ sid: 'reconnected-session' }),
    );

    await client.close();
  });

  it('tracks connection state across connect, disconnect, and reconnect attempts', async () => {
    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {
      cwd: '/tmp/project',
    });

    const seenStates: ConnectionState[] = [];
    client.on('connectionState', state => {
      seenStates.push(state);
    });

    expect(client.getConnectionState()).toBe(ConnectionState.Connecting);

    socketControl.emit('connect');
    expect(client.getConnectionState()).toBe(ConnectionState.Connected);

    socketControl.emit('disconnect', 'transport close');
    expect(client.getConnectionState()).toBe(ConnectionState.Disconnected);

    socketControl.emitManager('reconnect_attempt');
    expect(client.getConnectionState()).toBe(ConnectionState.Connecting);

    socketControl.emit('connect');
    expect(client.getConnectionState()).toBe(ConnectionState.Connected);

    expect(seenStates).toEqual([
      ConnectionState.Connected,
      ConnectionState.Disconnected,
      ConnectionState.Connecting,
      ConnectionState.Connected,
    ]);

    await client.close();
  });
  describe('outbox (finding 1)', () => {
    it('keeps the batch when the POST fails and sends the same messages once on retry', async () => {
      const session = makeSession();
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', session, {
        cwd: '/tmp/project',
      });

      mockAxiosPost
        .mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }))
        .mockResolvedValue({ data: { messages: [] } });

      client.sendSessionProtocolMessage({ id: 'e1', time: 1, role: 'user', ev: { t: 'text', text: 'one' } } as SessionEnvelope);
      client.sendSessionProtocolMessage({ id: 'e2', time: 2, role: 'user', ev: { t: 'text', text: 'two' } } as SessionEnvelope);

      // The InvalidateSync backoff retries on its own (250-1000 ms).
      await waitFor(() => expect(mockAxiosPost.mock.calls.length).toBeGreaterThanOrEqual(2), 4_000);
      await waitFor(() => expect((client as any).pendingOutbox).toHaveLength(0), 4_000);

      const batches = mockAxiosPost.mock.calls.map(call => call[1].messages as Array<{ content: string; localId: string }>);
      expect(batches).toHaveLength(2);
      // The first POST (only 'one' was queued yet) failed. The retry carries the
      // same entry with the same localId (the server deduplicates on it), plus 'two'.
      expect(batches[0]).toHaveLength(1);
      expect(batches[1]).toHaveLength(2);
      expect(batches[1]).toContainEqual(batches[0]![0]);

      const decrypted = batches[1]!.map(message =>
        (decrypt(session.encryptionKey, session.encryptionVariant, decodeBase64(message.content)) as any).content.ev.text);
      expect(decrypted.sort()).toEqual(['one', 'two']);

      await client.close();
    });

    it('leaves the outbox untouched when a POST rejects', async () => {
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});
      (client as any).pendingOutbox = [{ content: 'a', localId: 'l-a' }, { content: 'b', localId: 'l-b' }];
      mockAxiosPost.mockRejectedValueOnce(new Error('down'));

      await expect((client as any).flushOutbox()).rejects.toThrow('down');
      expect((client as any).pendingOutbox).toEqual([{ content: 'a', localId: 'l-a' }, { content: 'b', localId: 'l-b' }]);

      await client.close();
    });
  });

  describe('offline detection and create timeout (finding 10)', () => {
    it.each([
      ['ECONNABORTED', Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' })],
      ['EAI_AGAIN', Object.assign(new Error('getaddrinfo EAI_AGAIN server.test'), { code: 'EAI_AGAIN' })],
      ['ERR_NETWORK', Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' })],
      ['a timeout without a code', new Error('timeout of 10000ms exceeded')],
    ])('treats %s as offline and returns a stub that retries', async (_name, error) => {
      mockAxiosPost.mockRejectedValueOnce(error);

      const client = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
        serverUrl: 'https://server.test',
        initialReconnectDelayMs: 60_000,
      }, 'tag', makeMetadata(), null);

      expect(client).toBeInstanceOf(OfflineHappySessionStub);
      await client.close();
    });

    it('does not treat an unrelated error as offline', async () => {
      mockAxiosPost.mockRejectedValueOnce(new Error('schema mismatch'));

      await expect(HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
        serverUrl: 'https://server.test',
      }, 'tag', makeMetadata(), null)).rejects.toThrow('schema mismatch');
    });

    it('creates sessions with a 10 second timeout', async () => {
      mockAxiosPost.mockRejectedValueOnce({ code: 'ECONNREFUSED' });

      const client = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
        serverUrl: 'https://server.test',
        initialReconnectDelayMs: 60_000,
      }, 'tag', makeMetadata(), null);

      expect(mockAxiosPost.mock.calls[0]![2]).toMatchObject({ timeout: 10_000 });
      await client.close();
    });
  });

  describe('recovery racing a shutdown (finding 4)', () => {
    it('archives the session the server created after the stub was marked closing, before closing it', async () => {
      vi.useFakeTimers();
      let finishCreate!: (value: unknown) => void;
      mockAxiosPost
        .mockRejectedValueOnce({ code: 'ECONNREFUSED' })
        .mockImplementationOnce((_url: string, body: any) => new Promise(resolve => {
          finishCreate = () => resolve({
            data: {
              session: {
                id: 'late-session',
                seq: 1,
                metadata: body.metadata,
                metadataVersion: 1,
                agentState: null,
                agentStateVersion: 0,
              },
            },
          });
        }));
      const onSessionSwap = vi.fn();

      const stub = await HappySessionClient.createWithOfflineFallback(makeLegacyCredentials(), {
        serverUrl: 'https://server.test',
        initialReconnectDelayMs: 100,
        healthCheck: vi.fn(async () => undefined),
        onSessionSwap,
      }, 'race-tag', makeMetadata(), null);

      // The create request is in flight when the user quits or switches session.
      await vi.advanceTimersByTimeAsync(100);
      expect(finishCreate).toBeTypeOf('function');
      (stub as OfflineHappySessionStub).markClosing();

      finishCreate(undefined);
      await vi.advanceTimersByTimeAsync(10);

      expect(onSessionSwap).not.toHaveBeenCalled();
      const updateCall = (socketControl.socket.emitWithAck.mock.calls as unknown as unknown[][]).find(call => call[0] === 'update-metadata');
      expect(updateCall).toBeDefined();
      expect(socketControl.socket.emit).toHaveBeenCalledWith('session-end', expect.objectContaining({ sid: 'late-session' }));
      expect(socketControl.socket.close).toHaveBeenCalledTimes(1);
      expect(socketControl.socket.emit.mock.invocationCallOrder.at(-1)!)
        .toBeLessThan(socketControl.socket.close.mock.invocationCallOrder[0]!);
    });
  });

  describe('shutdown against a disconnected socket (finding 5)', () => {
    it('asks for acks with a timeout and finishes within the shutdown budget', async () => {
      vi.useFakeTimers();
      // Never answers: a disconnected socket buffers the packet.
      socketControl.socket.emitWithAck.mockImplementation(() => new Promise(() => undefined) as never);
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});
      // Still reported as connected, but the server no longer acknowledges anything.
      socketControl.emit('connect');
      expect(client.getConnectionState()).toBe(ConnectionState.Connected);
      socketControl.socket.connected = false;

      let done = false;
      void archiveAndCloseClient(client).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(3_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);

      expect(done).toBe(true);
      expect(socketControl.socket.timeout).toHaveBeenCalledWith(10_000);
      expect(socketControl.socket.close).toHaveBeenCalledTimes(1);
      expect(socketControl.socket.emit).toHaveBeenCalledWith('session-end', expect.objectContaining({ sid: 'session-123' }));
    });

    it('closes at once, without waiting, when the client is not connected', async () => {
      vi.useFakeTimers();
      socketControl.socket.emitWithAck.mockImplementation(() => new Promise(() => undefined) as never);
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});
      socketControl.emit('connect');
      socketControl.emit('disconnect', 'transport close');
      expect(client.getConnectionState()).toBe(ConnectionState.Disconnected);

      let done = false;
      void archiveAndCloseClient(client).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(0);

      expect(done).toBe(true);
      expect(socketControl.socket.emitWithAck).not.toHaveBeenCalled();
      expect(socketControl.socket.close).toHaveBeenCalledTimes(1);
    });

    it('stops retrying a timed-out metadata update once the client is closed', async () => {
      vi.useFakeTimers();
      socketControl.socket.emitWithAck.mockRejectedValue(new Error('operation has timed out'));
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});

      const update = client.updateLifecycleState('archived');
      await vi.advanceTimersByTimeAsync(2_000);
      const attemptsWhileOpen = socketControl.socket.emitWithAck.mock.calls.length;
      expect(attemptsWhileOpen).toBeGreaterThan(1);

      await client.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(update).resolves.toBeUndefined();
      expect(socketControl.socket.emitWithAck.mock.calls.length).toBeLessThanOrEqual(attemptsWhileOpen + 1);
    });

    it('a budgeted metadata update gives up at the budget and its retry loop stops', async () => {
      vi.useFakeTimers();
      // Disconnected socket: every ack rejects after its timeout.
      let timeoutMs = 0;
      socketControl.socket.timeout.mockImplementation((ms: number) => {
        timeoutMs = ms;
        return socketControl.socket;
      });
      socketControl.socket.emitWithAck.mockImplementation(() => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('operation has timed out')), timeoutMs);
      }) as never);
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});
      socketControl.socket.connected = false;

      let done = false;
      void client.updateMetadata(m => ({ ...m, tools: ['x'] }), { budgetMs: 4_000 }).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(3_900);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(done).toBe(true);

      // No ack waits longer than what was left of the budget.
      expect(socketControl.socket.timeout.mock.calls.every(([ms]) => ms <= 4_000)).toBe(true);

      // The loop is not still retrying in the background.
      await vi.advanceTimersByTimeAsync(5_000);
      const attempts = socketControl.socket.emitWithAck.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(socketControl.socket.emitWithAck.mock.calls.length).toBe(attempts);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('a budgeted metadata update does not queue the archive behind a dead retry loop', async () => {
      vi.useFakeTimers();
      socketControl.socket.emitWithAck.mockRejectedValue(new Error('operation has timed out'));
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});

      await Promise.all([
        client.updateMetadata(m => m, { budgetMs: 1_000 }),
        vi.advanceTimersByTimeAsync(1_000),
      ]);
      await vi.advanceTimersByTimeAsync(2_000);
      const before = socketControl.socket.emitWithAck.mock.calls.length;

      // The lock is free again: an unbudgeted update starts at once.
      socketControl.socket.emitWithAck.mockResolvedValue({ result: 'success', version: 2, metadata: '' } as never);
      void client.updateMetadata(m => m).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(socketControl.socket.emitWithAck.mock.calls.length).toBe(before + 1);
      await client.close();
    });

    it('flush leaves no timer behind', async () => {
      vi.useFakeTimers();
      socketControl.socket.connected = true;
      const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', makeSession(), {});
      socketControl.socket.connected = true;

      await client.flush();

      expect(vi.getTimerCount()).toBe(0);
      await client.close();
    });
  });

  it('claims preceding file events per user message and sends Bearer only to same-origin download URLs', async () => {
    const session = makeSession({ seq: 1, encryptionVariant: 'dataKey' });
    const blobKey = deriveBlobKey(session.encryptionKey, 'dataKey');
    const plainA = new Uint8Array([10, 20, 30]);
    const plainB = new Uint8Array([40, 50]);
    const encA = encryptBlob(plainA, blobKey);
    const encB = encryptBlob(plainB, blobKey);

    mockAxiosPost.mockImplementation(async (url: string, body: any) => {
      if (url.endsWith('/attachments/request-download')) {
        if (body.ref === 'ref-s3') {
          return { data: { downloadUrl: 'https://s3.example.com/bucket/ref-s3?sig=1' } };
        }
        return { data: { downloadUrl: 'https://server.test/v1/blobs/ref-local' } };
      }
      throw new Error(`unexpected post ${url}`);
    });
    const getHeaders: Record<string, Record<string, string>> = {};
    mockAxiosGet.mockImplementation(async (url: string, config: any) => {
      getHeaders[url] = config?.headers ?? {};
      const buf = url.includes('ref-s3') ? encA : encB;
      return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    });

    const client = new HappySessionClient(makeLegacyCredentials(), 'https://server.test', session, {});
    (client as any).lastSeq = 1;
    const received: Array<{ text: string; outcomes: unknown[] }> = [];
    client.onUserMessage(async (msg, attachments) => {
      received.push({ text: msg.content.text, outcomes: await Promise.all(attachments ?? []) });
    });

    const emitMsg = (seq: number, payload: unknown) => {
      socketControl.emit('update', {
        id: `u-${seq}`,
        seq,
        body: {
          t: 'new-message',
          sid: session.id,
          message: {
            id: `m-${seq}`,
            seq,
            localId: null,
            content: { t: 'encrypted', c: encryptContent(session, payload) },
            createdAt: seq,
            updatedAt: seq,
          },
        },
        createdAt: seq,
      });
    };

    emitMsg(2, {
      role: 'session',
      content: { type: 'session', data: { id: 'f1', time: 1, role: 'user', ev: { t: 'file', ref: 'ref-s3', name: 'a.bin', size: 3 } } },
    });
    emitMsg(3, { role: 'user', content: { type: 'text', text: 'first' } });
    emitMsg(4, {
      role: 'session',
      content: { type: 'session', data: { id: 'f2', time: 2, role: 'user', ev: { t: 'file', ref: 'ref-local', name: 'b.bin', size: 2 } } },
    });
    emitMsg(5, { role: 'user', content: { type: 'text', text: 'second' } });

    await waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]).toEqual({
      text: 'first',
      outcomes: [{ ok: true, name: 'a.bin', data: plainA, mimeType: undefined }],
    });
    expect(received[1]).toEqual({
      text: 'second',
      outcomes: [{ ok: true, name: 'b.bin', data: plainB, mimeType: undefined }],
    });
    expect(getHeaders['https://s3.example.com/bucket/ref-s3?sig=1']).toEqual({});
    expect(getHeaders['https://server.test/v1/blobs/ref-local']).toEqual({ Authorization: 'Bearer test-token' });
    await client.close();
  });
});
