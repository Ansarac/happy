import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ post: vi.fn(), fsCalls: [] as string[] }));

vi.mock('axios', () => ({ default: { post: mocks.post } }));

// Ticket mode must not touch the filesystem for configuration. Any read of the
// happy home directory goes through one of these, and is recorded and refused.
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, readFile: vi.fn(async (path: unknown) => { mocks.fsCalls.push(`readFile ${String(path)}`); throw new Error('ENOENT'); }) };
});
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    readFileSync: vi.fn((path: unknown) => { mocks.fsCalls.push(`readFileSync ${String(path)}`); throw new Error('ENOENT'); }),
    existsSync: vi.fn((path: unknown) => { mocks.fsCalls.push(`existsSync ${String(path)}`); return false; }),
  };
});

import { encodeBase64 } from 'happy-agent/encryption';

import { loadConnectionInputs } from '../connection';
import { claimSessionTicket, exchangeSessionTicket, SessionTicketError } from '../session-ticket';

const TICKET = 'c3'.repeat(32);
const answer = {
  credentials: { token: 'tok', secret: encodeBase64(new Uint8Array(32).fill(7)) },
  serverUrl: 'https://server.example',
  machineId: 'machine-1',
  reportToken: 'd4'.repeat(32),
};

beforeEach(() => {
  mocks.post.mockReset();
  mocks.fsCalls.length = 0;
});

describe('claimSessionTicket', () => {
  it('takes the ticket and the port out of the environment, synchronously', () => {
    const env: NodeJS.ProcessEnv = { HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321', OTHER: 'x' };
    const state = claimSessionTicket(env);
    expect(state).toEqual({ ticket: TICKET, daemonPort: 4321 });
    expect(env).toEqual({ OTHER: 'x' });
  });

  it('is null without a ticket, and leaves the port alone (file mode)', () => {
    const env: NodeJS.ProcessEnv = { HAPPY_DAEMON_PORT: '4321' };
    expect(claimSessionTicket(env)).toBeNull();
    expect(env.HAPPY_DAEMON_PORT).toBe('4321');
  });

  it.each(['', 'abc', '0', '70000', '12.5'])('keeps ticket mode but drops an invalid port %j', port => {
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: port });
    expect(state?.daemonPort).toBeUndefined();
  });
});

describe('exchangeSessionTicket', () => {
  it('posts the ticket to the loopback daemon without a proxy and returns the connection', async () => {
    mocks.post.mockResolvedValue({ data: answer });
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' })!;
    const connection = await exchangeSessionTicket(state);

    expect(mocks.post).toHaveBeenCalledWith('http://127.0.0.1:4321/session-ticket', { ticket: TICKET }, expect.objectContaining({ proxy: false }));
    expect(connection).toMatchObject({
      serverUrl: 'https://server.example', machineId: 'machine-1', reportToken: answer.reportToken, daemonPort: 4321,
      credentials: { token: 'tok', encryption: { type: 'legacy' } },
    });
    expect(state.ticket).toBeUndefined();
  });

  it('takes hostPid from the daemon when it is a positive integer, else leaves it out', async () => {
    const connect = async (hostPid: unknown) => {
      mocks.post.mockResolvedValue({ data: { ...answer, hostPid } });
      return exchangeSessionTicket(claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' })!);
    };
    expect((await connect(777)).hostPid).toBe(777);
    for (const bad of [undefined, null, 0, -3, 1.5, '777']) {
      expect((await connect(bad)).hostPid).toBeUndefined();
    }
  });

  it('runs once: a second call shares the outcome and never posts the ticket again', async () => {
    mocks.post.mockResolvedValue({ data: answer });
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' })!;
    const [a, b] = await Promise.all([exchangeSessionTicket(state), exchangeSessionTicket(state)]);
    expect(a).toBe(b);
    await exchangeSessionTicket(state);
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it('a failure is final too (the ticket is spent), and the error never carries the ticket', async () => {
    mocks.post.mockRejectedValue(Object.assign(new Error(`failed with ${TICKET}`), { response: { status: 401 }, config: { data: JSON.stringify({ ticket: TICKET }) } }));
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' })!;
    const error = await exchangeSessionTicket(state).catch(e => e);
    expect(error).toBeInstanceOf(SessionTicketError);
    expect(error.message).toContain('refused');
    expect(JSON.stringify([error.message, error.stack])).not.toContain(TICKET);
    await expect(exchangeSessionTicket(state)).rejects.toBe(error);
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an unreachable daemon', () => mocks.post.mockRejectedValue(new Error('ECONNREFUSED')), 'could not reach'],
    ['unreadable credentials', () => mocks.post.mockResolvedValue({ data: { ...answer, credentials: { token: 'x' } } }), 'cannot read'],
    ['a missing report token', () => mocks.post.mockResolvedValue({ data: { ...answer, reportToken: undefined } }), 'report token'],
    ['a missing server url', () => mocks.post.mockResolvedValue({ data: { ...answer, serverUrl: '' } }), 'server URL'],
  ])('fails on %s', async (_name, arrange, message) => {
    arrange();
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' })!;
    await expect(exchangeSessionTicket(state)).rejects.toThrow(message);
  });

  it('fails without posting when the port is missing', async () => {
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET })!;
    await expect(exchangeSessionTicket(state)).rejects.toThrow('HAPPY_DAEMON_PORT');
    expect(mocks.post).not.toHaveBeenCalled();
  });
});

describe('loadConnectionInputs', () => {
  it('ticket mode reads no file at all', async () => {
    process.env.HAPPY_HOME_DIR = '/denied-home';
    try {
      mocks.post.mockResolvedValue({ data: answer });
      const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' });
      const inputs = await loadConnectionInputs(state);

      expect(inputs.config).toMatchObject({ serverUrl: 'https://server.example', ticket: { daemonPort: 4321, reportToken: answer.reportToken } });
      expect(inputs.settings).toEqual({ machineId: 'machine-1' });
      expect(inputs.credentials?.token).toBe('tok');
      expect(mocks.fsCalls).toEqual([]);
    } finally {
      delete process.env.HAPPY_HOME_DIR;
    }
  });

  it('ticket mode throws on a failed exchange instead of falling back to the files', async () => {
    mocks.post.mockRejectedValue(new Error('down'));
    const state = claimSessionTicket({ HAPPY_SESSION_TICKET: TICKET, HAPPY_DAEMON_PORT: '4321' });
    await expect(loadConnectionInputs(state)).rejects.toBeInstanceOf(SessionTicketError);
    expect(mocks.fsCalls).toEqual([]);
  });

  it('without a ticket it reads the happy home files as before', async () => {
    await loadConnectionInputs(null);
    expect(mocks.fsCalls.length).toBeGreaterThan(0);
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
