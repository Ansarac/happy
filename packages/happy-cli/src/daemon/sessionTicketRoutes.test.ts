import { expect, it, vi } from 'vitest';
import { createDaemonControlServer } from './controlServer';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

const exchange = { credentials: { token: 'tok', secret: 'AQID' }, serverUrl: 'http://s', reportToken: 'r'.repeat(64), machineId: 'm1' };

function setup() {
  const callbacks = {
    getChildren: vi.fn(() => []), stopSession: vi.fn(), onHappySessionWebhook: vi.fn(),
    spawnSession: vi.fn(async () => ({ type: 'success' as const, sessionId: 'test' })),
    requestShutdown: vi.fn(),
    exchangeSessionTicket: vi.fn(async (ticket: string) => ticket === 'good-ticket' ? exchange : null),
    isReportToken: vi.fn((token: string) => token === exchange.reportToken),
    onReportedSession: vi.fn(() => true),
    issueTerminalSessionTicket: vi.fn(() => ({ ticket: 't'.repeat(64), daemonPort: 4321 })),
  };
  return { callbacks, ...createDaemonControlServer(callbacks) };
}
const report = { sessionId: 's1', metadata: { hostPid: 2, flavor: 'pi' } };

it('/session-ticket needs no bearer; the ticket alone authenticates it', async () => {
  const { app, callbacks } = setup();
  try {
    const ok = await app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'good-ticket' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual(exchange);

    const bad = await app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'used-or-unknown' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toEqual({ error: 'Invalid ticket' });
    expect(callbacks.exchangeSessionTicket).toHaveBeenCalledTimes(2);
  } finally { await app.close(); }
});

it('/session-ticket passes the spawn pid through as hostPid when the daemon has it', async () => {
  const { app, callbacks } = setup();
  try {
    callbacks.exchangeSessionTicket.mockResolvedValueOnce({ ...exchange, hostPid: 777 } as typeof exchange);
    const res = await app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'good-ticket' } });
    expect(res.json()).toEqual({ ...exchange, hostPid: 777 });
  } finally { await app.close(); }
});

it('answers every ticket failure the same, and 401 when the daemon has no ticket support', async () => {
  const { app, callbacks } = setup();
  try {
    callbacks.exchangeSessionTicket.mockResolvedValueOnce(null);
    const a = await app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'expired' } });
    const b = await app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'unknown' } });
    expect([a.statusCode, a.body]).toEqual([b.statusCode, b.body]);
  } finally { await app.close(); }
  const bare = createDaemonControlServer({ getChildren: () => [], stopSession: vi.fn(), spawnSession: vi.fn() as any, requestShutdown: vi.fn(), onHappySessionWebhook: vi.fn() });
  try {
    expect((await bare.app.inject({ method: 'POST', url: '/session-ticket', payload: { ticket: 'x' } })).statusCode).toBe(401);
  } finally { await bare.app.close(); }
});

it('GET and other methods on /session-ticket stay behind the bearer', async () => {
  const { app } = setup();
  try {
    expect((await app.inject({ method: 'GET', url: '/session-ticket' })).statusCode).toBe(401);
  } finally { await app.close(); }
});

it('a report token admits /session-started only, and the report is matched by token', async () => {
  const { app, callbacks } = setup();
  const headers = { 'x-happy-report-token': exchange.reportToken };
  try {
    const ok = await app.inject({ method: 'POST', url: '/session-started', headers, payload: report });
    expect(ok.statusCode).toBe(200);
    expect(callbacks.onReportedSession).toHaveBeenCalledWith(exchange.reportToken, 's1', report.metadata, undefined);
    expect(callbacks.onHappySessionWebhook).not.toHaveBeenCalled();

    for (const url of ['/status', '/list', '/stop', '/spawn-session', '/stop-session']) {
      const r = await app.inject({ method: 'POST', url, headers, payload: { directory: '.', sessionId: 'x' } });
      expect(r.statusCode).toBe(401);
    }
    expect(callbacks.spawnSession).not.toHaveBeenCalled();
    expect(callbacks.stopSession).not.toHaveBeenCalled();
    expect(callbacks.requestShutdown).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('rejects an unknown report token, and a known one the daemon cannot match to a spawn', async () => {
  const { app, callbacks } = setup();
  try {
    const unknown = await app.inject({ method: 'POST', url: '/session-started', headers: { 'x-happy-report-token': 'nope' }, payload: report });
    expect(unknown.statusCode).toBe(401);
    callbacks.onReportedSession.mockReturnValueOnce(false);
    const unmatched = await app.inject({ method: 'POST', url: '/session-started', headers: { 'x-happy-report-token': exchange.reportToken }, payload: report });
    expect(unmatched.statusCode).toBe(401);
    expect(callbacks.onHappySessionWebhook).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('a bearer caller keeps pid matching even when it also sends a report token', async () => {
  const { app, controlToken, callbacks } = setup();
  try {
    const r = await app.inject({
      method: 'POST', url: '/session-started',
      headers: { authorization: `Bearer ${controlToken}`, 'x-happy-report-token': exchange.reportToken }, payload: report,
    });
    expect(r.statusCode).toBe(200);
    expect(callbacks.onHappySessionWebhook).toHaveBeenCalledWith('s1', report.metadata, undefined);
    expect(callbacks.onReportedSession).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('/issue-session-ticket needs the control token: no bearer, a wrong one, and a report token are refused', async () => {
  const { app, callbacks } = setup();
  const payload = { directory: '/work', pid: 4242 };
  try {
    expect((await app.inject({ method: 'POST', url: '/issue-session-ticket', payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/issue-session-ticket', payload, headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    const viaReport = await app.inject({ method: 'POST', url: '/issue-session-ticket', payload, headers: { 'x-happy-report-token': exchange.reportToken } });
    expect(viaReport.statusCode).toBe(401);
    expect(callbacks.issueTerminalSessionTicket).not.toHaveBeenCalled();
  } finally { await app.close(); }
});

it('/issue-session-ticket registers the pid and directory and returns the ticket and the port', async () => {
  const { app, controlToken, callbacks } = setup();
  try {
    const res = await app.inject({
      method: 'POST', url: '/issue-session-ticket',
      headers: { authorization: `Bearer ${controlToken}` }, payload: { directory: '/work', pid: 4242 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ ticket: 't'.repeat(64), daemonPort: 4321 });
    expect(callbacks.issueTerminalSessionTicket).toHaveBeenCalledWith({ directory: '/work', pid: 4242 });
  } finally { await app.close(); }
});

it('/issue-session-ticket rejects a bad body, a pid the daemon refuses, and a daemon without ticket support', async () => {
  const { app, controlToken, callbacks } = setup();
  const headers = { authorization: `Bearer ${controlToken}` };
  try {
    for (const payload of [{}, { directory: '/work' }, { directory: '/work', pid: 0 }, { directory: '/work', pid: 'x' }, { directory: '', pid: 1 }]) {
      expect((await app.inject({ method: 'POST', url: '/issue-session-ticket', headers, payload })).statusCode).toBe(400);
    }
    callbacks.issueTerminalSessionTicket.mockReturnValueOnce(null as never);
    expect((await app.inject({ method: 'POST', url: '/issue-session-ticket', headers, payload: { directory: '/work', pid: 4242 } })).statusCode).toBe(409);
  } finally { await app.close(); }
  const bare = createDaemonControlServer({ getChildren: () => [], stopSession: vi.fn(), spawnSession: vi.fn() as any, requestShutdown: vi.fn(), onHappySessionWebhook: vi.fn() });
  try {
    const res = await bare.app.inject({ method: 'POST', url: '/issue-session-ticket', headers: { authorization: `Bearer ${bare.controlToken}` }, payload: { directory: '/work', pid: 4242 } });
    expect(res.statusCode).toBe(501);
  } finally { await bare.app.close(); }
});
