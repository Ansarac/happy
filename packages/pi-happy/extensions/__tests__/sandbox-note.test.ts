import { afterEach, describe, expect, it } from 'vitest';

import piHappyExtension from '../index';
import {
  buildSandboxNote,
  parseSandboxInfo,
  readSandboxInfo,
  sandboxMetadataFromInfo,
  type SandboxInfo,
} from '../sandbox-note';
import { buildSessionMetadata } from '../session-lifecycle';

const info: SandboxInfo = {
  v: 1,
  platform: 'linux',
  networkMode: 'allowed',
  writable: ['/home/u/work', '/tmp', '/home/u/.pi'],
  deniedRead: ['/home/u/.ssh', '/home/u/.config/gh'],
  unixSocketsBlocked: true,
  secretEnv: ['GH_TOKEN'],
  sessionIsolation: 'workspace',
  workspaceRoot: '/home/u/work',
};

describe('buildSandboxNote', () => {
  const note = buildSandboxNote(info, '/home/u');

  it('describes the sandbox from the info, in at most 12 lines', () => {
    expect(note).toContain('You are running inside the Happy sandbox (bubblewrap).');
    expect(note).toContain('Writable: ~/work, /tmp, ~/.pi. Everything else is read-only.');
    expect(note).toContain('Unreadable: ~/.ssh, ~/.config/gh.');
    expect(note).toContain('Unix sockets are blocked: no Docker, tmux, ssh-agent, D-Bus, ocs.');
    expect(note).toContain('Network: outbound allowed.');
    expect(note).toContain('GH_TOKEN');
    expect(note).toContain('do not try to work around the sandbox');
    expect(note.split('\n').length).toBeLessThanOrEqual(12);
  });

  it('leaves out what does not apply', () => {
    const plain = buildSandboxNote({ ...info, unixSocketsBlocked: false, secretEnv: undefined, deniedRead: [], networkMode: 'blocked' });
    expect(plain).not.toContain('Unix sockets');
    expect(plain).not.toContain('Unreadable');
    expect(plain).not.toContain('credentials');
    expect(plain).toContain('Network: blocked.');
  });
});

describe('parseSandboxInfo / readSandboxInfo', () => {
  it('accepts valid info and ignores everything else', () => {
    expect(parseSandboxInfo(JSON.stringify(info))).toEqual(info);
    for (const raw of [undefined, '', '{not json', '[]', 'null', '{"v":2}', JSON.stringify({ ...info, networkMode: 'x' }), JSON.stringify({ ...info, writable: [1] })]) {
      expect(parseSandboxInfo(raw)).toBeUndefined();
    }
    expect(readSandboxInfo({})).toBeUndefined();
    expect(readSandboxInfo({ HAPPY_SANDBOX_INFO: 'garbage' })).toBeUndefined();
    expect(readSandboxInfo({ HAPPY_SANDBOX_INFO: JSON.stringify(info) })).toEqual(info);
  });
});

describe('sandbox metadata', () => {
  const config = { serverUrl: 'http://x', happyHomeDir: '/h', privateKeyFile: '', settingsFile: '', daemonStateFile: '' };
  const build = (sandbox?: SandboxInfo) =>
    buildSessionMetadata({ cwd: '/w' }, config, { machineId: 'm' }, '1.0.0', { tools: [], slashCommands: [] }, false, undefined, sandbox);

  it('has the shape the apps read (enabled, sessionIsolation, networkMode, workspaceRoot)', () => {
    expect(build(info).sandbox).toEqual({
      enforced: true,
      platform: 'linux',
      networkMode: 'allowed',
      denyRead: ['/home/u/.ssh', '/home/u/.config/gh'],
      allowWrite: ['/home/u/work', '/tmp', '/home/u/.pi'],
      unixSocketsBlocked: true,
      secretEnv: ['GH_TOKEN'],
      enabled: true,
      sessionIsolation: 'workspace',
      workspaceRoot: '/home/u/work',
    });
    expect(sandboxMetadataFromInfo({ ...info, sessionIsolation: undefined })).not.toHaveProperty('sessionIsolation');
  });

  it('stays null without sandbox info', () => {
    expect(build().sandbox).toBeNull();
  });
});

describe('system prompt injection (before_agent_start)', () => {
  const original = process.env.HAPPY_SANDBOX_INFO;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.HAPPY_SANDBOX_INFO;
    } else {
      process.env.HAPPY_SANDBOX_INFO = original;
    }
  });

  function load(): (event: { systemPrompt?: string }) => unknown {
    let handler: ((event: { systemPrompt?: string }) => unknown) | undefined;
    const flags: Record<string, unknown> = {};
    piHappyExtension({
      on(name: string, h: never) {
        if (name === 'before_agent_start') handler = h;
      },
      registerFlag: (name: string, options: { default?: unknown }) => { flags[name] = options.default; },
      getFlag: (name: string) => flags[name],
      registerCommand() {},
      sendUserMessage() {},
      getAllTools: () => [],
      getCommands: () => [],
    } as never);
    expect(handler).toBeTypeOf('function');
    return handler!;
  }

  it('appends the note to the prompt, with no Happy connection (dormant pi-happy)', () => {
    process.env.HAPPY_SANDBOX_INFO = JSON.stringify(info);
    const result = load()({ systemPrompt: 'BASE PROMPT' }) as { systemPrompt: string };
    expect(result.systemPrompt.startsWith('BASE PROMPT\n\n')).toBe(true);
    expect(result.systemPrompt).toContain('Happy sandbox');
  });

  it('does not add it twice and survives the factory running again (/new, reload)', () => {
    process.env.HAPPY_SANDBOX_INFO = JSON.stringify(info);
    const first = (load()({ systemPrompt: 'BASE' }) as { systemPrompt: string }).systemPrompt;
    expect(load()({ systemPrompt: first })).toBeUndefined();
    expect((load()({ systemPrompt: 'BASE' }) as { systemPrompt: string }).systemPrompt).toBe(first);
  });

  it('adds nothing without info or with invalid info', () => {
    delete process.env.HAPPY_SANDBOX_INFO;
    expect(load()({ systemPrompt: 'BASE' })).toBeUndefined();
    process.env.HAPPY_SANDBOX_INFO = '{oops';
    expect(load()({ systemPrompt: 'BASE' })).toBeUndefined();
  });
});
