import { execFile } from 'child_process';

/** Where users get the pi-happy extension; named in every error that says it is missing. */
export const PI_HAPPY_INSTALL_COMMAND = 'pi install git:github.com/Ansarac/pi-happy';

const PI_LIST_TIMEOUT_MS = 5_000;

/**
 * Whether `pi list` shows the pi-happy package. undefined when that cannot be
 * told (pi not on the daemon's PATH, `pi list` failed or timed out): the caller
 * then starts pi anyway and lets the webhook timeout report a missing extension.
 */
export function isPiHappyInstalled(): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile('pi', ['list'], { timeout: PI_LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) {
        resolve(undefined);
        return;
      }
      resolve(/pi-happy/i.test(stdout));
    });
  });
}
