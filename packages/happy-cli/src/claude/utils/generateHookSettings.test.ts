import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const home = mkdtempSync(join(tmpdir(), 'happy-hooks-home-'));
vi.mock('@/configuration', () => ({ configuration: { happyHomeDir: home } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));

const { generateHookSettingsFile, cleanupHookSettingsFile } = await import('./generateHookSettings');

describe('generateHookSettingsFile', () => {
    const made: string[] = [];
    afterEach(() => {
        made.splice(0).forEach(cleanupHookSettingsFile);
    });

    it('writes under the Happy home when not sandboxed', () => {
        const path = generateHookSettingsFile(4321);
        made.push(path);

        expect(path.startsWith(join(home, 'tmp', 'hooks'))).toBe(true);
        expect(JSON.parse(readFileSync(path, 'utf8')).hooks.SessionStart[0].hooks[0].command).toMatch(/session_hook_forwarder\.cjs" 4321$/);
        cleanupHookSettingsFile(path);
        expect(existsSync(path)).toBe(false);
        expect(existsSync(join(home, 'tmp', 'hooks'))).toBe(true);
    });

    it('writes a private file outside the Happy home when sandboxed, and removes its directory', () => {
        const path = generateHookSettingsFile(4321, { sandboxed: true });

        expect(path.startsWith(home)).toBe(false);
        expect(path.startsWith(tmpdir())).toBe(true);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
        expect(JSON.parse(readFileSync(path, 'utf8')).hooks.SessionStart).toHaveLength(1);

        cleanupHookSettingsFile(path);

        expect(existsSync(dirname(path))).toBe(false);
    });
});

process.on('exit', () => rmSync(home, { recursive: true, force: true }));
