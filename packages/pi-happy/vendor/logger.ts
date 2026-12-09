import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

/**
 * pi owns the terminal: anything written to the console corrupts its TUI, and
 * the errors this package sees (axios, socket.io) can carry the bearer token.
 * So the logger is silent unless PI_HAPPY_DEBUG is set (generic DEBUG=* is not
 * honoured: it is set for unrelated tools). User-visible problems go through
 * ctx.ui.notify, never the console. Debug output goes to
 * $HAPPY_HOME_DIR/logs/pi-happy-<YYYY-MM-DD>.log, never to stdout or stderr.
 */
function debugEnabled(): boolean {
  const value = process.env.PI_HAPPY_DEBUG;
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

function redact(text: string): string {
  return text.replace(BEARER_PATTERN, 'Bearer [redacted]');
}

/**
 * Describe an error without its request: only the message and the response
 * status. An AxiosError (and anything shaped like one) holds the request config,
 * including the Authorization header, so it must never be logged as an object.
 */
export function describeError(error: unknown): string {
  if (error === undefined || error === null) {
    return String(error);
  }

  if (typeof error === 'string') {
    return redact(error);
  }

  if (typeof error === 'object') {
    const shaped = error as { message?: unknown; code?: unknown; response?: { status?: unknown } };
    const message = typeof shaped.message === 'string'
      ? shaped.message
      : typeof shaped.code === 'string' ? shaped.code : Object.prototype.toString.call(error);
    const status = shaped.response?.status;
    return redact(typeof status === 'number' ? `${message} (status ${status})` : message);
  }

  return redact(String(error));
}

function sanitizeArg(arg: unknown): unknown {
  if (arg === null || arg === undefined || typeof arg === 'number' || typeof arg === 'boolean') {
    return arg;
  }

  if (typeof arg === 'string') {
    return redact(arg);
  }

  if (typeof arg === 'object') {
    const shaped = arg as { isAxiosError?: unknown; config?: unknown; response?: unknown; request?: unknown };
    if (arg instanceof Error || shaped.isAxiosError || shaped.config || shaped.response || shaped.request) {
      return describeError(arg);
    }

    try {
      return JSON.parse(redact(JSON.stringify(arg)));
    } catch {
      return Object.prototype.toString.call(arg);
    }
  }

  return redact(String(arg));
}

/** Same resolution as extensions/config.ts; kept here so the logger depends on nothing else. */
function resolveHappyHomeDir(): string {
  if (process.env.HAPPY_HOME_DIR) {
    return process.env.HAPPY_HOME_DIR.replace(/^~/, homedir());
  }

  return join(homedir(), '.happy');
}

function logFilePath(now: Date): { dir: string; file: string } {
  // HAPPY_PI_LOG_DIR: a sandboxed pi cannot keep files under the happy home
  // directory, so the daemon may point the logs somewhere that persists.
  const dir = process.env.HAPPY_PI_LOG_DIR || join(resolveHappyHomeDir(), 'logs');
  return { dir, file: join(dir, `pi-happy-${now.toISOString().slice(0, 10)}.log`) };
}

function log(level: 'debug' | 'info' | 'warn' | 'error', message: string, args: unknown[]): void {
  if (!debugEnabled()) {
    return;
  }

  try {
    const now = new Date();
    const safe = args.map(arg => {
      const value = sanitizeArg(arg);
      return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
    });
    const line = [now.toISOString(), level.toUpperCase(), '[pi-happy]', redact(message), ...safe].join(' ');
    const { dir, file } = logFilePath(now);
    mkdirSync(dir, { recursive: true });
    appendFileSync(file, `${line}\n`);
  } catch {
    // Logging must never disturb pi.
  }
}

export function createLogger(): Logger {
  return {
    debug(message: string, ...args: unknown[]) {
      log('debug', message, args);
    },
    info(message: string, ...args: unknown[]) {
      log('info', message, args);
    },
    warn(message: string, ...args: unknown[]) {
      log('warn', message, args);
    },
    error(message: string, ...args: unknown[]) {
      log('error', message, args);
    },
  };
}

export const logger = createLogger();
