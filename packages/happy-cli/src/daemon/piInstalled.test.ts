import { beforeEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile }));

import { isPiHappyInstalled } from './piInstalled';

describe('isPiHappyInstalled', () => {
  beforeEach(() => {
    execFile.mockReset();
  });

  const answer = (error: Error | null, stdout = '') =>
    execFile.mockImplementation((_cmd, _args, _options, callback) => callback(error, stdout, ''));

  it('runs `pi list` with a short timeout', async () => {
    answer(null, '');
    await isPiHappyInstalled();
    expect(execFile).toHaveBeenCalledWith('pi', ['list'], expect.objectContaining({ timeout: 5_000 }), expect.any(Function));
  });

  it('is true when the list names pi-happy, whatever the source', async () => {
    answer(null, 'User packages:\n  git:github.com/Ansarac/pi-happy\n    /home/me/.pi/agent/git/github.com/Ansarac/pi-happy\n');
    expect(await isPiHappyInstalled()).toBe(true);
  });

  it('is false when the list does not', async () => {
    answer(null, 'User packages:\n  npm:pi-web-access\n    /home/me/.pi/agent/npm/node_modules/pi-web-access\n');
    expect(await isPiHappyInstalled()).toBe(false);
    answer(null, 'No packages installed.\n');
    expect(await isPiHappyInstalled()).toBe(false);
  });

  it('is undefined when pi is missing, fails or times out', async () => {
    answer(Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' }));
    expect(await isPiHappyInstalled()).toBeUndefined();
    answer(Object.assign(new Error('timed out'), { killed: true }), 'pi-happy');
    expect(await isPiHappyInstalled()).toBeUndefined();
  });
});
