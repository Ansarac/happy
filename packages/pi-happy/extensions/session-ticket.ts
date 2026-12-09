/**
 * Credentials for a sandboxed pi, from a single-use ticket instead of files.
 *
 * The daemon starts such a pi with HAPPY_SESSION_TICKET and HAPPY_DAEMON_PORT
 * and hides the happy home directory from it. In this "ticket mode" pi-happy
 * reads nothing under that directory: it trades the ticket for the credentials
 * (POST /session-ticket on the daemon's loopback control port) and reports
 * sessions with the returned report token. A failed exchange is an error, never
 * a reason to look for files.
 */
import axios from 'axios';

import { parseCredentials, type PiHappyCredentials } from './credentials';

export const SESSION_TICKET_ENV = 'HAPPY_SESSION_TICKET';
export const DAEMON_PORT_ENV = 'HAPPY_DAEMON_PORT';
export const REPORT_TOKEN_HEADER = 'x-happy-report-token';

const EXCHANGE_TIMEOUT_MS = 10_000;

export type SessionTicketConnection = {
  credentials: PiHappyCredentials;
  serverUrl: string;
  machineId?: string;
  reportToken: string;
  daemonPort: number;
  /** The pid the daemon tracks for this spawn; pi's own pid is namespaced inside a sandbox. */
  hostPid?: number;
};

export type SessionTicketState = {
  /** Dropped as soon as the exchange starts; the ticket is single-use. */
  ticket: string | undefined;
  daemonPort: number | undefined;
  /** The one exchange attempt; it fails or succeeds once for the whole process. */
  exchange?: Promise<SessionTicketConnection>;
};

/** Failure to obtain credentials from the daemon. The message is safe to show and log. */
export class SessionTicketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionTicketError';
  }
}

/**
 * Take the ticket out of the environment. Synchronous and the first thing the
 * extension does: pi's tools and nested processes inherit process.env, so the
 * ticket must not outlive extension load there. Null when there is no ticket
 * (a terminal `pi --happy`), which means the file-based flow.
 */
export function claimSessionTicket(env: NodeJS.ProcessEnv = process.env): SessionTicketState | null {
  const ticket = env[SESSION_TICKET_ENV];
  if (ticket === undefined) {
    return null;
  }
  const rawPort = env[DAEMON_PORT_ENV];
  delete env[SESSION_TICKET_ENV];
  delete env[DAEMON_PORT_ENV];

  const port = Number(rawPort);
  return {
    ticket: ticket || undefined,
    daemonPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined,
  };
}

/** Trade the ticket for credentials. Runs at most once; later calls share the outcome. */
export function exchangeSessionTicket(state: SessionTicketState): Promise<SessionTicketConnection> {
  state.exchange ??= doExchange(state);
  return state.exchange;
}

async function doExchange(state: SessionTicketState): Promise<SessionTicketConnection> {
  const { ticket, daemonPort } = state;
  state.ticket = undefined;

  if (!ticket) {
    throw new SessionTicketError('the daemon gave this pi an empty session ticket');
  }
  if (!daemonPort) {
    throw new SessionTicketError(`${DAEMON_PORT_ENV} is missing or invalid`);
  }

  let data: unknown;
  try {
    const response = await axios.post(`http://127.0.0.1:${daemonPort}/session-ticket`, { ticket }, {
      timeout: EXCHANGE_TIMEOUT_MS,
      // Loopback must not go through a sandbox or corporate proxy.
      proxy: false,
      maxRedirects: 0,
    });
    data = response.data;
  } catch (error) {
    // Never keep the error object: it carries the request, and so the ticket.
    const status = (error as { response?: { status?: number } })?.response?.status;
    throw new SessionTicketError(status === 401
      ? 'the daemon refused the session ticket (already used, expired, or the daemon restarted)'
      : `could not reach the Happy daemon on port ${daemonPort}${status ? ` (HTTP ${status})` : ''}`);
  }

  const body = (data ?? {}) as Record<string, unknown>;
  const credentials = parseCredentials(JSON.stringify(body.credentials ?? null));
  if (!credentials) {
    throw new SessionTicketError('the daemon returned credentials pi-happy cannot read');
  }
  if (typeof body.reportToken !== 'string' || !body.reportToken) {
    throw new SessionTicketError('the daemon returned no report token');
  }
  if (typeof body.serverUrl !== 'string' || !body.serverUrl) {
    throw new SessionTicketError('the daemon returned no server URL');
  }

  return {
    credentials,
    serverUrl: body.serverUrl,
    machineId: typeof body.machineId === 'string' && body.machineId ? body.machineId : undefined,
    reportToken: body.reportToken,
    daemonPort,
    hostPid: typeof body.hostPid === 'number' && Number.isInteger(body.hostPid) && body.hostPid > 0 ? body.hostPid : undefined,
  };
}
