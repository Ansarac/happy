import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger, describeError } from './logger';

const methods = ['debug', 'info', 'warn', 'error'] as const;

function tokenError(): Error {
  return Object.assign(new Error('Request failed with status code 401'), {
    isAxiosError: true,
    config: { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } },
    response: { status: 401, config: { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } } },
  });
}

describe('logger', () => {
  let output: string[];
  let home: string;
  const savedDebug = process.env.DEBUG;
  const savedHome = process.env.HAPPY_HOME_DIR;

  const logDir = () => join(home, 'logs');
  const readLog = (): string => {
    const files = existsSync(logDir()) ? readdirSync(logDir()) : [];
    return files.map(file => readFileSync(join(logDir(), file), 'utf8')).join('');
  };

  beforeEach(() => {
    delete process.env.PI_HAPPY_DEBUG;
    home = mkdtempSync(join(tmpdir(), 'pi-happy-logger-'));
    process.env.HAPPY_HOME_DIR = home;
    output = [];
    for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
      });
    }
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => {
        output.push(String(chunk));
        return true;
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PI_HAPPY_DEBUG;
    rmSync(home, { recursive: true, force: true });
    if (savedHome === undefined) {
      delete process.env.HAPPY_HOME_DIR;
    } else {
      process.env.HAPPY_HOME_DIR = savedHome;
    }
    if (savedDebug === undefined) {
      delete process.env.DEBUG;
    } else {
      process.env.DEBUG = savedDebug;
    }
  });

  it('is silent at every level by default and writes no file', () => {
    const logger = createLogger();
    for (const method of methods) {
      logger[method]('message', new Error('boom'));
    }

    expect(output).toEqual([]);
    expect(existsSync(logDir())).toBe(false);
  });

  it('does not honour a generic DEBUG variable', () => {
    process.env.DEBUG = '*';
    const logger = createLogger();
    for (const method of methods) {
      logger[method]('message');
    }

    expect(output).toEqual([]);
    expect(existsSync(logDir())).toBe(false);
  });

  it('appends to $HAPPY_HOME_DIR/logs/pi-happy-<date>.log when PI_HAPPY_DEBUG is set, and prints nothing', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    const logger = createLogger();
    logger.warn('hello');
    logger.debug('again');

    expect(output).toEqual([]);
    const files = readdirSync(logDir());
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^pi-happy-\d{4}-\d{2}-\d{2}\.log$/);
    const lines = readLog().trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z WARN \[pi-happy\] hello$/);
    expect(lines[1]).toMatch(/DEBUG \[pi-happy\] again$/);
  });

  it('writes to $HAPPY_PI_LOG_DIR instead of the happy home when it is set', () => {
    const override = mkdtempSync(join(tmpdir(), 'pi-happy-logdir-'));
    process.env.HAPPY_PI_LOG_DIR = override;
    try {
      process.env.PI_HAPPY_DEBUG = '1';
      createLogger().warn('hello');
      expect(readdirSync(override).some(file => /^pi-happy-\d{4}-\d{2}-\d{2}\.log$/.test(file))).toBe(true);
      expect(existsSync(logDir())).toBe(false);
    } finally {
      delete process.env.HAPPY_PI_LOG_DIR;
      rmSync(override, { recursive: true, force: true });
    }
  });

  it('creates the logs directory under a not yet existing HAPPY_HOME_DIR', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    process.env.HAPPY_HOME_DIR = join(home, 'nested', 'happy');
    createLogger().info('nested');

    expect(existsSync(join(home, 'nested', 'happy', 'logs'))).toBe(true);
  });

  it('never throws when the log cannot be written', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    // A file where the logs directory should be.
    writeFileSync(join(home, 'logs'), 'not a directory');

    expect(() => createLogger().error('cannot write')).not.toThrow();
    expect(output).toEqual([]);
  });

  it('never writes an error object that carries a bearer token', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    const logger = createLogger();
    for (const method of methods) {
      logger[method](`failed with Bearer SECRET-TOKEN-123`, tokenError(), { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } });
    }

    const written = readLog();
    expect(output).toEqual([]);
    expect(written.trim().split('\n')).toHaveLength(4);
    expect(written).not.toContain('SECRET-TOKEN-123');
    expect(written).toContain('Request failed with status code 401 (status 401)');
  });

  it('describeError gives message and response status only', () => {
    expect(describeError(tokenError())).toBe('Request failed with status code 401 (status 401)');
    expect(describeError(new Error('plain'))).toBe('plain');
    expect(describeError({ code: 'ECONNREFUSED' })).toBe('ECONNREFUSED');
    expect(describeError('Bearer abc.def')).toBe('Bearer [redacted]');
  });
});
