import { describe, expect, it } from 'vitest';
import { createSessionTicketRegistry, credentialsToAccessKeyJson, SESSION_TICKET_TTL_MS } from './sessionTickets';

const setup = () => {
  let time = 1_000;
  const registry = createSessionTicketRegistry<{ name: string }>({ now: () => time });
  return { registry, advance: (ms: number) => { time += ms; } };
};

describe('session ticket registry', () => {
  it('redeems a ticket exactly once, returning the spawn and its report token', () => {
    const { registry } = setup();
    const spawn = { name: 'a' };
    const { ticket, reportToken } = registry.issue(spawn);
    expect(ticket).toMatch(/^[0-9a-f]{64}$/);
    expect(reportToken).toMatch(/^[0-9a-f]{64}$/);
    expect(reportToken).not.toBe(ticket);
    expect(registry.redeem(ticket)).toEqual({ spawn, reportToken });
    expect(registry.redeem(ticket)).toBeNull();
    // Redeeming does not end the spawn's report token.
    expect(registry.spawnForReportToken(reportToken)).toBe(spawn);
  });

  it('answers unknown, malformed and used tickets alike', () => {
    const { registry } = setup();
    const { ticket } = registry.issue({ name: 'a' });
    registry.redeem(ticket);
    for (const bad of [ticket, '0'.repeat(64), '', 'x'.repeat(1000), undefined, null, 42, {}]) {
      expect(registry.redeem(bad)).toBeNull();
    }
  });

  it('expires an unredeemed ticket and forgets that spawn', () => {
    const { registry, advance } = setup();
    const { ticket, reportToken } = registry.issue({ name: 'a' });
    advance(SESSION_TICKET_TTL_MS);
    expect(registry.redeem(ticket)).toBeNull();
    expect(registry.spawnForReportToken(reportToken)).toBeNull();
  });

  it('honours a ticket until its expiry', () => {
    const { registry, advance } = setup();
    const { ticket } = registry.issue({ name: 'a' });
    advance(SESSION_TICKET_TTL_MS - 1);
    expect(registry.redeem(ticket)).not.toBeNull();
  });

  it('keeps a redeemed spawn reportable past the ticket expiry until released', () => {
    const { registry, advance } = setup();
    const spawn = { name: 'a' };
    const { ticket, reportToken } = registry.issue(spawn);
    registry.redeem(ticket);
    advance(SESSION_TICKET_TTL_MS * 10);
    registry.issue({ name: 'b' }); // triggers a purge
    expect(registry.spawnForReportToken(reportToken)).toBe(spawn);
    registry.release(spawn);
    expect(registry.spawnForReportToken(reportToken)).toBeNull();
  });

  it('ties each report token to its own spawn and rejects non-tokens', () => {
    const { registry } = setup();
    const a = { name: 'a' };
    const b = { name: 'b' };
    const ta = registry.issue(a);
    const tb = registry.issue(b);
    expect(registry.spawnForReportToken(ta.reportToken)).toBe(a);
    expect(registry.spawnForReportToken(tb.reportToken)).toBe(b);
    // The ticket is not a report token.
    expect(registry.spawnForReportToken(ta.ticket)).toBeNull();
    for (const bad of ['', undefined, null, 'x'.repeat(1000)]) expect(registry.spawnForReportToken(bad)).toBeNull();
  });
});

describe('credentialsToAccessKeyJson', () => {
  it('writes the legacy and data-key shapes of access.key', () => {
    expect(credentialsToAccessKeyJson({ token: 't', encryption: { type: 'legacy', secret: new Uint8Array([1, 2, 3]) } }))
      .toEqual({ secret: 'AQID', token: 't' });
    expect(credentialsToAccessKeyJson({ token: 't', encryption: { type: 'dataKey', publicKey: new Uint8Array([1]), machineKey: new Uint8Array([2]) } }))
      .toEqual({ token: 't', encryption: { publicKey: 'AQ==', machineKey: 'Ag==' } });
  });
});
