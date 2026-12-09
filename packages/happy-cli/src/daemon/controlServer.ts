/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { decodeBase64 } from '@/api/encryption';
import { TrackedSession, SessionEncryptionData } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';

export interface SessionTicketExchange {
  credentials: Record<string, unknown>;
  serverUrl: string;
  reportToken: string;
  machineId?: string;
  /** The pid the daemon tracks for this spawn, when it already knows it. */
  hostPid?: number;
}

export const REPORT_TOKEN_HEADER = 'x-happy-report-token';

export function createDaemonControlServer({
  getChildren,
  stopSession,
  spawnSession,
  requestShutdown,
  onHappySessionWebhook,
  getConnectionStatus,
  exchangeSessionTicket,
  isReportToken,
  onReportedSession,
  issueTerminalSessionTicket,
}: {
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData) => void;
  getConnectionStatus?: () => { machineId: string; cliVersion: string; serverUrl: string; connected: boolean };
  /**
   * Redeems a single-use session ticket (see sessionTickets.ts); null when it is
   * unknown, used or expired. Backs POST /session-ticket, which is authenticated
   * by the ticket alone.
   */
  exchangeSessionTicket?: (ticket: string) => Promise<SessionTicketExchange | null>;
  /** Whether a report token belongs to a live spawn. Admits it to POST /session-started only. */
  isReportToken?: (reportToken: string) => boolean;
  /** A /session-started report authenticated by a report token; false when it cannot be matched to its spawn. */
  onReportedSession?: (reportToken: string, sessionId: string, metadata: Metadata, encryption?: SessionEncryptionData) => boolean;
  /**
   * Registers a pi the user started from a terminal under `happy sandbox exec`
   * (tracked pid = that process) and mints its ticket. Null when the daemon
   * refuses the pid (not alive, or already tracked). Backs POST /issue-session-ticket.
   */
  issueTerminalSessionTicket?: (request: { directory: string; pid: number }) => { ticket: string; daemonPort: number } | null;
}) {
  const controlToken = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${controlToken}`);
  const app = fastify({ logger: false });
  // Requests admitted by a report token rather than the control token.
  const reportTokenRequests = new WeakMap<object, string>();
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    // The ticket in the body is this route's only credential.
    if (request.method === 'POST' && path === '/session-ticket') {
      return;
    }
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return;
    }
    // A sandboxed pi has no control token; its report token admits it to
    // /session-started and nowhere else.
    const reportToken = request.headers[REPORT_TOKEN_HEADER];
    if (request.method === 'POST' && path === '/session-started'
      && typeof reportToken === 'string' && isReportToken?.(reportToken)) {
      reportTokenRequests.set(request, reportToken);
      return;
    }
    return reply.code(401).send({ error: 'Unauthorized' });
  });
  app.register(async (app) => {

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    typed.post('/status', async () => getConnectionStatus?.() ?? { machineId: null, connected: false });

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any(),
          encryption: z.object({
            encryptionKey: z.string(),
            encryptionVariant: z.enum(['legacy', 'dataKey']),
            seq: z.number(),
            metadataVersion: z.number(),
            agentStateVersion: z.number(),
          }).optional()
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          }),
          401: z.object({ error: z.string() })
        }
      }
    }, async (request, reply) => {
      const { sessionId, metadata, encryption } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);

      let encryptionData: SessionEncryptionData | undefined;
      if (encryption) {
        encryptionData = {
          encryptionKey: decodeBase64(encryption.encryptionKey),
          encryptionVariant: encryption.encryptionVariant,
          seq: encryption.seq,
          metadataVersion: encryption.metadataVersion,
          agentStateVersion: encryption.agentStateVersion,
        };
      }

      const reportToken = reportTokenRequests.get(request);
      if (reportToken === undefined) {
        onHappySessionWebhook(sessionId, metadata, encryptionData);
      } else if (!onReportedSession?.(reportToken, sessionId, metadata, encryptionData)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      return { status: 'ok' as const };
    });

    // A sandboxed pi trades its single-use ticket for credentials. The body
    // ticket is the only authentication; every failure looks the same.
    typed.post('/session-ticket', {
      schema: {
        body: z.object({ ticket: z.string() }),
        response: {
          200: z.object({
            credentials: z.record(z.string(), z.any()),
            serverUrl: z.string(),
            reportToken: z.string(),
            machineId: z.string().optional(),
            hostPid: z.number().int().positive().optional(),
          }),
          401: z.object({ error: z.string() }),
        }
      }
    }, async (request, reply) => {
      const exchange = await exchangeSessionTicket?.(request.body.ticket);
      if (!exchange) {
        return reply.code(401).send({ error: 'Invalid ticket' });
      }
      reply.header('cache-control', 'no-store');
      return exchange;
    });

    // `happy sandbox exec` asks (bearer only: the control token stays on the host)
    // for the ticket of a pi it is about to start. The ticket goes to that pi's
    // environment, never to a log or a response header.
    typed.post('/issue-session-ticket', {
      schema: {
        body: z.object({ directory: z.string().min(1), pid: z.number().int().positive() }),
        response: {
          200: z.object({ ticket: z.string(), daemonPort: z.number().int().positive() }),
          409: z.object({ error: z.string() }),
          501: z.object({ error: z.string() }),
        }
      }
    }, async (request, reply) => {
      if (!issueTerminalSessionTicket) {
        return reply.code(501).send({ error: 'Session tickets are not supported by this daemon' });
      }
      const issued = issueTerminalSessionTicket(request.body);
      if (!issued) {
        return reply.code(409).send({ error: 'The daemon cannot track that pid' });
      }
      reply.header('cache-control', 'no-store');
      return issued;
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional(),
          agent: z.enum(['claude', 'codex', 'gemini', 'openclaw', 'agy', 'pi']).optional(),
          permissionMode: z.string().optional(),
          modelMode: z.string().optional(),
          effortLevel: z.string().optional(),
          environmentVariables: z.record(z.string(), z.string()).optional(),
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}, agent=${agent || 'default'}`);
      const result = await spawnSession({ directory, sessionId, agent, permissionMode, modelMode, effortLevel, environmentVariables });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

  });
  return { app, controlToken };
}

export async function startDaemonControlServer(options: Parameters<typeof createDaemonControlServer>[0]) {
  const { app, controlToken } = createDaemonControlServer(options);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(new URL(address).port);
  logger.debug(`[CONTROL SERVER] Started on port ${port}`);
  return { port, controlToken, stop: () => app.close() };
}
