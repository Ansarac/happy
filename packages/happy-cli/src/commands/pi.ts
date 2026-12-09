import { spawn } from 'node:child_process';
import { readSettings } from '@/persistence';
import { extractNoSandboxFlag } from '@/utils/sandboxFlags';
import { handleSandboxExec } from './sandbox';

/**
 * `happy pi [--no-sandbox] [pi args...]` - `pi --happy <args>` in the current directory:
 * inside the sandbox (`happy sandbox exec --agent pi`, which also gets the pi its daemon
 * ticket) when sandboxConfig.enabled, plain otherwise or with --no-sandbox.
 */
export async function handlePiCommand(args: string[]): Promise<void> {
    const { noSandbox, args: piArgs } = extractNoSandboxFlag(args);
    const command = ['pi', '--happy', ...piArgs];

    const settings = await readSettings();
    if (settings.sandboxConfig?.enabled && !noSandbox) {
        await handleSandboxExec(['--agent', 'pi', '--cwd', process.cwd(), '--', ...command]);
        return;
    }

    const child = spawn(command[0], command.slice(1), { stdio: 'inherit' });
    child.on('error', (error) => {
        console.error(`failed to start pi: ${error.message}`);
        process.exit(127);
    });
    child.on('close', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
