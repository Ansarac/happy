import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSessionTempDir, removeSessionTempDir, sessionTempDirOf } from './sessionTempDir';

describe('sessionTempDir', () => {
    it('creates a private directory under the OS temp dir and removes it with its files', () => {
        const dir = createSessionTempDir('hooks');
        const file = join(dir, 'a.json');
        writeFileSync(file, '{}', { mode: 0o600 });

        expect(dir.startsWith(tmpdir())).toBe(true);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(sessionTempDirOf(file)).toBe(dir);

        removeSessionTempDir(dir);
        expect(existsSync(dir)).toBe(false);
    });

    it('gives each call its own directory', () => {
        const a = createSessionTempDir('x');
        const b = createSessionTempDir('x');
        try {
            expect(a).not.toBe(b);
        } finally {
            removeSessionTempDir(a);
            removeSessionTempDir(b);
        }
    });

    it('refuses to remove a directory it did not create', () => {
        const other = mkdtempSync(join(tmpdir(), 'unrelated-'));
        try {
            removeSessionTempDir(other);
            removeSessionTempDir(tmpdir());
            removeSessionTempDir(undefined);
            expect(existsSync(other)).toBe(true);
            expect(sessionTempDirOf(join(other, 'f'))).toBeUndefined();
        } finally {
            rmSync(other, { recursive: true, force: true });
        }
    });
});
