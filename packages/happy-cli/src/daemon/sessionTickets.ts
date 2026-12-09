/**
 * Single-use tickets that let a sandboxed pi obtain its Happy credentials.
 *
 * pi runs with ~/.happy hidden, so pi-happy cannot read access.key. The daemon
 * hands pi one ticket through its environment instead; pi-happy redeems it
 * over the loopback control server (POST /session-ticket) for the credentials
 * and for a report token, which authenticates only that spawn's
 * POST /session-started reports.
 *
 * Both secrets are looked up by their SHA-256 digest, so the comparison an
 * attacker can time is of digests they cannot steer. Neither is ever logged.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { Credentials } from '@/persistence';
import { encodeBase64 } from '@/api/encryption';

export const SESSION_TICKET_TTL_MS = 10 * 60 * 1000;

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');

interface Entry<S> {
  spawn: S;
  reportTokenDigest: string;
  reportToken: string;
  /** Digest of the ticket until it is redeemed or expires. */
  ticketDigest: string | null;
  ticketExpiresAt: number;
}

export interface SessionTicketRegistry<S extends object> {
  /** Register a spawn and mint its ticket and report token. */
  issue(spawn: S): { ticket: string; reportToken: string };
  /**
   * The spawn behind a ticket, and its report token. Any presentation of a
   * known ticket consumes it; unknown, used, expired and malformed all give null.
   */
  redeem(ticket: unknown): { spawn: S; reportToken: string } | null;
  /** The spawn a report token belongs to, or null. */
  spawnForReportToken(reportToken: unknown): S | null;
  /** Forget a spawn (its process exited, or it never started). */
  release(spawn: S): void;
}

export function createSessionTicketRegistry<S extends object>(
  options: { now?: () => number; ttlMs?: number } = {},
): SessionTicketRegistry<S> {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SESSION_TICKET_TTL_MS;
  const byTicket = new Map<string, Entry<S>>();
  const byReportToken = new Map<string, Entry<S>>();

  const drop = (entry: Entry<S>) => {
    if (entry.ticketDigest) byTicket.delete(entry.ticketDigest);
    byReportToken.delete(entry.reportTokenDigest);
  };
  // A spawn whose ticket expired unredeemed never started: forget it entirely.
  const purgeExpired = () => {
    for (const entry of byTicket.values()) {
      if (entry.ticketExpiresAt <= now()) drop(entry);
    }
  };

  return {
    issue(spawn) {
      purgeExpired();
      const ticket = randomBytes(32).toString('hex');
      const reportToken = randomBytes(32).toString('hex');
      const entry: Entry<S> = {
        spawn,
        reportToken,
        reportTokenDigest: digest(reportToken),
        ticketDigest: digest(ticket),
        ticketExpiresAt: now() + ttlMs,
      };
      byTicket.set(entry.ticketDigest!, entry);
      byReportToken.set(entry.reportTokenDigest, entry);
      return { ticket, reportToken };
    },

    redeem(ticket) {
      purgeExpired();
      if (typeof ticket !== 'string' || ticket.length === 0 || ticket.length > 256) return null;
      const entry = byTicket.get(digest(ticket));
      if (!entry) return null;
      byTicket.delete(entry.ticketDigest!);
      entry.ticketDigest = null;
      return { spawn: entry.spawn, reportToken: entry.reportToken };
    },

    spawnForReportToken(reportToken) {
      if (typeof reportToken !== 'string' || reportToken.length === 0 || reportToken.length > 256) return null;
      return byReportToken.get(digest(reportToken))?.spawn ?? null;
    },

    release(spawn) {
      for (const entry of [...byReportToken.values()]) {
        if (entry.spawn === spawn) drop(entry);
      }
    },
  };
}

/** Credentials in the on-disk access.key shape, which pi-happy's parser reads. */
export function credentialsToAccessKeyJson(credentials: Credentials): Record<string, unknown> {
  if (credentials.encryption.type === 'legacy') {
    return { secret: encodeBase64(credentials.encryption.secret), token: credentials.token };
  }
  return {
    encryption: {
      publicKey: encodeBase64(credentials.encryption.publicKey),
      machineKey: encodeBase64(credentials.encryption.machineKey),
    },
    token: credentials.token,
  };
}
