/**
 * Starting pi from the app on Windows, where there is no tmux.
 *
 * pi is a TUI and needs a terminal, so on Windows it opens in a console window
 * of its own (`start`), visible on the desktop like a tmux window one can
 * attach to. `start` returns before pi runs, and pi's launcher runs pi as a
 * grandchild, so the spawn yields no pid: the daemon matches pi's first
 * webhook by directory instead (see run.ts).
 */
import { spawn } from 'child_process';
import { win32 } from 'path';

export function piRunsInConsole(): boolean {
  return process.platform === 'win32';
}

/** Title of the console window pi opens in. */
export const PI_CONSOLE_TITLE = 'pi (Happy)';

/**
 * The cmd.exe line that opens pi in a new console window. Every value is
 * double-quoted; a value containing a double quote is refused (none is legal in
 * a Windows path, and pi's model and thinking values are pattern-checked).
 * The window runs pi through `cmd /c` so that a missing `pi` prints an error in
 * the window instead of raising a Windows dialog.
 */
export function buildPiConsoleCommand(directory: string, piArgs: string[]): string {
  for (const value of [directory, ...piArgs]) {
    if (value.includes('"')) {
      throw new Error(`cannot pass a value containing a double quote to pi: ${value}`);
    }
  }
  const quoted = piArgs.map((arg) => /^[A-Za-z0-9._:/@+=-]+$/.test(arg) ? arg : `"${arg}"`);
  return `start "${PI_CONSOLE_TITLE}" /D "${directory}" cmd /d /c pi ${quoted.join(' ')}`;
}

/** Opens the console window. Resolves once `start` has handed pi to Windows. */
export function startPiConsole(
  directory: string,
  piArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ success: true } | { success: false; error: string }> {
  let command: string;
  try {
    command = buildPiConsoleCommand(directory, piArgs);
  } catch (error) {
    return Promise.resolve({ success: false, error: error instanceof Error ? error.message : String(error) });
  }
  return new Promise((resolve) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.once('error', (error) => resolve({ success: false, error: error.message }));
    child.once('exit', (code) => resolve(code === 0
      ? { success: true }
      : { success: false, error: `start exited with code ${code}` }));
    child.unref();
  });
}

/** Whether pi's reported cwd is the directory the app asked for (case-insensitive, as Windows is). */
export function isSamePiDirectory(reported: string, requested: string): boolean {
  return win32.resolve(reported).toLowerCase() === win32.resolve(requested).toLowerCase();
}
