/**
 * Per-session private directory for files an agent must read inside the
 * sandbox (Claude --settings, Codex image inputs).
 *
 * The Happy home is read-denied in every sandbox, so such files cannot live
 * there. They go into a fresh directory under os.tmpdir() instead: mode 0700,
 * files 0600, removed at session end. Nothing under the Happy home is re-allowed.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const SESSION_TEMP_DIR_PREFIX = 'happy-session-';

/** Creates the directory (0700) and returns its absolute path. */
export function createSessionTempDir(label: string): string {
    const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = mkdtempSync(join(tmpdir(), `${SESSION_TEMP_DIR_PREFIX}${safeLabel}-`));
    chmodSync(dir, 0o700);
    return dir;
}

function isSessionTempDir(dir: string): boolean {
    const abs = resolve(dir);
    return dirname(abs) === resolve(tmpdir()) && basename(abs).startsWith(SESSION_TEMP_DIR_PREFIX);
}

/** Removes a directory made by createSessionTempDir; refuses any other path. Never throws. */
export function removeSessionTempDir(dir: string | undefined): void {
    if (!dir || !isSessionTempDir(dir)) {
        return;
    }
    try {
        rmSync(dir, { recursive: true, force: true });
    } catch {
        // best effort
    }
}

/** True when `path` is a directory or file inside a session temp dir. */
export function sessionTempDirOf(path: string): string | undefined {
    const parent = dirname(resolve(path));
    return isSessionTempDir(parent) ? parent : undefined;
}
