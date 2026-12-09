/**
 * Generate temporary settings file with Claude hooks for session tracking
 * 
 * Creates a settings.json file that configures Claude's SessionStart hook
 * to notify our HTTP server when sessions change (new session, resume, compact, etc.)
 */

import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { projectPath } from '@/projectPath';
import { createSessionTempDir, sessionTempDirOf, removeSessionTempDir } from '@/sandbox/sessionTempDir';

/**
 * Generate a temporary settings file with SessionStart hook configuration
 * 
 * @param port - The port where Happy server is listening
 * @param opts.sandboxed - Claude runs inside the sandbox, where the Happy home is read-denied:
 *   the file goes into a private per-session temp dir instead (removed by cleanupHookSettingsFile).
 * @returns Path to the generated settings file
 */
export function generateHookSettingsFile(port: number, opts: { sandboxed?: boolean } = {}): string {
    // Unique filename per process to avoid conflicts
    const filename = `session-hook-${process.pid}.json`;
    let filepath: string;
    if (opts.sandboxed) {
        filepath = join(createSessionTempDir('hooks'), filename);
    } else {
        const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
        mkdirSync(hooksDir, { recursive: true });
        filepath = join(hooksDir, filename);
    }

    // Path to the hook forwarder script
    const forwarderScript = resolve(projectPath(), 'scripts', 'session_hook_forwarder.cjs');
    const hookCommand = `node "${forwarderScript}" ${port}`;

    const settings = {
        hooks: {
            SessionStart: [
                {
                    matcher: "*",
                    hooks: [
                        {
                            type: "command",
                            command: hookCommand
                        }
                    ]
                }
            ]
        }
    };

    writeFileSync(filepath, JSON.stringify(settings, null, 2), { mode: 0o600 });
    logger.debug(`[generateHookSettings] Created hook settings file: ${filepath}`);

    return filepath;
}

/**
 * Clean up the temporary hook settings file
 * 
 * @param filepath - Path to the settings file to remove
 */
export function cleanupHookSettingsFile(filepath: string): void {
    try {
        const tempDir = sessionTempDirOf(filepath);
        if (tempDir) {
            removeSessionTempDir(tempDir);
            logger.debug(`[generateHookSettings] Cleaned up hook settings dir: ${tempDir}`);
            return;
        }
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[generateHookSettings] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[generateHookSettings] Failed to cleanup hook settings file: ${error}`);
    }
}

