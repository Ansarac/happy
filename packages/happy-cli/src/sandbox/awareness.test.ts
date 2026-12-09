import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    buildSandboxInfo,
    buildSandboxNote,
    parseSandboxInfo,
    sandboxEnvVars,
    serializeSandboxInfo,
} from './awareness';
import type { EnforcedSandbox } from './session';

const enforced: EnforcedSandbox = {
    enforced: true,
    platform: 'linux',
    networkMode: 'allowed',
    denyRead: ['/home/u/.ssh', '/home/u/.config/gh', '/var/run/docker.sock'],
    allowWrite: ['/home/u/work', '/tmp', '/home/u/.pi'],
    unixSocketsBlocked: true,
    allowEnv: ['PATH', 'COPILOT_TOKEN'],
    secretEnv: [],
};

describe('buildSandboxInfo', () => {
    it('is compact, names and paths only', () => {
        const info = buildSandboxInfo(enforced, { sessionIsolation: 'workspace' }, '/home/u/work');
        expect(info).toEqual({
            v: 1,
            platform: 'linux',
            networkMode: 'allowed',
            writable: ['/home/u/work', '/tmp', '/home/u/.pi'],
            deniedRead: ['/home/u/.ssh', '/home/u/.config/gh', '/var/run/docker.sock'],
            unixSocketsBlocked: true,
            sessionIsolation: 'workspace',
            workspaceRoot: '/home/u/work',
        });
        expect(JSON.stringify(info)).not.toContain('COPILOT_TOKEN');
    });

    it('prefers the configured workspaceRoot and carries secretEnv names when the sandbox has them', () => {
        const info = buildSandboxInfo({ ...enforced, secretEnv: ['GH_TOKEN'] } as EnforcedSandbox, { sessionIsolation: 'strict', workspaceRoot: '/ws' }, '/cwd');
        expect(info).toMatchObject({ workspaceRoot: '/ws', secretEnv: ['GH_TOKEN'], sessionIsolation: 'strict' });
    });

    it('cuts huge lists and keeps the JSON to a few KB', () => {
        const many = Array.from({ length: 500 }, (_, i) => `/home/u/${'deep/'.repeat(30)}path-${i}`);
        const info = buildSandboxInfo({ ...enforced, denyRead: many, allowWrite: many }, undefined, '/w');
        expect(serializeSandboxInfo(info).length).toBeLessThanOrEqual(4096);
        expect(info.deniedReadTotal).toBe(500);
        expect(info.writableTotal).toBe(500);
        expect(info.deniedRead.length).toBeLessThan(500);
        expect(buildSandboxNote(info)).toContain('more)');
    });
});

describe('env vars and parsing', () => {
    it('round-trips', () => {
        const info = buildSandboxInfo(enforced, { sessionIsolation: 'workspace' }, '/w');
        const vars = sandboxEnvVars(info);
        expect(vars.HAPPY_SANDBOX).toBe('1');
        expect(parseSandboxInfo(vars.HAPPY_SANDBOX_INFO)).toEqual(info);
    });

    it.each([
        undefined, '', 'not json', '[]', '{}', 'null',
        JSON.stringify({ v: 2 }),
        JSON.stringify({ ...buildSandboxInfo(enforced, undefined, '/w'), networkMode: 'x' }),
        JSON.stringify({ ...buildSandboxInfo(enforced, undefined, '/w'), writable: 'nope' }),
    ])('ignores invalid info %j', (raw) => {
        expect(parseSandboxInfo(raw)).toBeUndefined();
    });
});

describe('buildSandboxNote', () => {
    const info = buildSandboxInfo({ ...enforced, secretEnv: ['GH_TOKEN'] } as EnforcedSandbox, { sessionIsolation: 'workspace' }, '/home/u/work');
    const note = buildSandboxNote(info, '/home/u');

    it('says what is writable, unreadable and blocked, with ~ for the home directory', () => {
        expect(note).toContain('Happy sandbox (bubblewrap)');
        expect(note).toContain('Writable: ~/work, /tmp, ~/.pi. Everything else is read-only.');
        expect(note).toContain('Unreadable: ~/.ssh, ~/.config/gh, /var/run/docker.sock.');
        expect(note).toContain('Unix sockets are blocked: no Docker, tmux, ssh-agent, D-Bus, ocs.');
        expect(note).toContain('no controlling terminal');
        expect(note).toContain('Network: outbound allowed.');
        expect(note).toContain('GH_TOKEN');
        expect(note).toContain('do not try to work around the sandbox');
        expect(note.split('\n').length).toBeLessThanOrEqual(12);
    });

    it('adapts to the platform and network mode', () => {
        const mac = buildSandboxNote({ ...info, platform: 'macos', unixSocketsBlocked: false, networkMode: 'blocked', secretEnv: undefined });
        expect(mac).toContain('Seatbelt');
        expect(mac).not.toContain('Unix sockets');
        expect(mac).not.toContain('controlling terminal');
        expect(mac).toContain('Network: blocked.');
        expect(mac).not.toContain('credentials');
    });

    it('is identical to the copy in pi-happy', () => {
        const shared = (file: string) => {
            const text = readFileSync(file, 'utf8');
            return text.slice(text.indexOf('// --- Shared block'));
        };
        const here = shared(join(__dirname, 'awareness.ts'));
        expect(here).toContain('export function buildSandboxNote');
        expect(shared(join(__dirname, '../../../pi-happy/extensions/sandbox-note.ts'))).toBe(here);
    });
});
