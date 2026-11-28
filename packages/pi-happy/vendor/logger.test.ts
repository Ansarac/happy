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
  const savedDebug = process.env.DEBUG;

  beforeEach(() => {
    delete process.env.PI_HAPPY_DEBUG;
    output = [];
    for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        output.push(args.map(arg => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
      });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PI_HAPPY_DEBUG;
    if (savedDebug === undefined) {
      delete process.env.DEBUG;
    } else {
      process.env.DEBUG = savedDebug;
    }
  });

  it('is silent at every level by default', () => {
    const logger = createLogger();
    for (const method of methods) {
      logger[method]('message', new Error('boom'));
    }

    expect(output).toEqual([]);
  });

  it('does not honour a generic DEBUG variable', () => {
    process.env.DEBUG = '*';
    const logger = createLogger();
    for (const method of methods) {
      logger[method]('message');
    }

    expect(output).toEqual([]);
  });

  it('logs when PI_HAPPY_DEBUG is set', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    createLogger().warn('hello');

    expect(output).toEqual(['[pi-happy] hello']);
  });

  it('never prints an error object that carries a bearer token', () => {
    process.env.PI_HAPPY_DEBUG = '1';
    const logger = createLogger();
    for (const method of methods) {
      logger[method](`failed with Bearer SECRET-TOKEN-123`, tokenError(), { headers: { Authorization: 'Bearer SECRET-TOKEN-123' } });
    }

    expect(output).toHaveLength(4);
    expect(output.join('\n')).not.toContain('SECRET-TOKEN-123');
    expect(output.join('\n')).toContain('Request failed with status code 401 (status 401)');
  });

  it('describeError gives message and response status only', () => {
    expect(describeError(tokenError())).toBe('Request failed with status code 401 (status 401)');
    expect(describeError(new Error('plain'))).toBe('plain');
    expect(describeError({ code: 'ECONNREFUSED' })).toBe('ECONNREFUSED');
    expect(describeError('Bearer abc.def')).toBe('Bearer [redacted]');
  });
});
