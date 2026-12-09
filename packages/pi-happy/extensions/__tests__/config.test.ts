import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_HAPPY_SERVER_URL, loadConfig } from '../config';

describe('loadConfig', () => {
  const originalHappyServerUrl = process.env.HAPPY_SERVER_URL;
  const originalHappyHomeDir = process.env.HAPPY_HOME_DIR;

  afterEach(() => {
    if (originalHappyServerUrl === undefined) {
      delete process.env.HAPPY_SERVER_URL;
    } else {
      process.env.HAPPY_SERVER_URL = originalHappyServerUrl;
    }

    if (originalHappyHomeDir === undefined) {
      delete process.env.HAPPY_HOME_DIR;
    } else {
      process.env.HAPPY_HOME_DIR = originalHappyHomeDir;
    }
  });

  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const tempDirs: string[] = [];

  function makeHome(settings?: unknown | string): string {
    const dir = mkdtempSync(join(tmpdir(), 'pi-happy-config-'));
    tempDirs.push(dir);
    if (settings !== undefined) {
      writeFileSync(join(dir, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
    }
    return dir;
  }

  afterEach(() => {
    for (const [key, value] of [['HOME', originalHome], ['USERPROFILE', originalUserProfile]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it('uses the happy-cli defaults when env vars are not set', () => {
    delete process.env.HAPPY_SERVER_URL;
    delete process.env.HAPPY_HOME_DIR;
    // An empty fake home keeps the real ~/.happy/settings.json out of the test.
    const fakeHome = makeHome();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    const config = loadConfig();
    const expectedHomeDir = join(homedir(), '.happy');
    expect(homedir()).toBe(fakeHome);

    expect(config).toEqual({
      serverUrl: DEFAULT_HAPPY_SERVER_URL,
      happyHomeDir: expectedHomeDir,
      privateKeyFile: join(expectedHomeDir, 'access.key'),
      settingsFile: join(expectedHomeDir, 'settings.json'),
      daemonStateFile: join(expectedHomeDir, 'daemon.control.json'),
      legacyDaemonStateFile: join(expectedHomeDir, 'daemon.state.json'),
    });
  });

  it('resolves HAPPY_SERVER_URL and expands a leading ~ in HAPPY_HOME_DIR', () => {
    process.env.HAPPY_SERVER_URL = 'https://staging.cluster-fluster.com';
    process.env.HAPPY_HOME_DIR = '~/Library/Application Support/happy';

    const config = loadConfig();
    const expectedHomeDir = join(homedir(), 'Library/Application Support/happy');

    expect(config.serverUrl).toBe('https://staging.cluster-fluster.com');
    expect(config.happyHomeDir).toBe(expectedHomeDir);
    expect(config.privateKeyFile).toBe(join(expectedHomeDir, 'access.key'));
    expect(config.settingsFile).toBe(join(expectedHomeDir, 'settings.json'));
    expect(config.daemonStateFile).toBe(join(expectedHomeDir, 'daemon.control.json'));
    expect(config.legacyDaemonStateFile).toBe(join(expectedHomeDir, 'daemon.state.json'));
  });

  it('uses HAPPY_HOME_DIR verbatim when it does not start with ~', () => {
    process.env.HAPPY_HOME_DIR = '/tmp/custom-happy-home';

    const config = loadConfig();

    expect(config.happyHomeDir).toBe('/tmp/custom-happy-home');
    expect(config.privateKeyFile).toBe('/tmp/custom-happy-home/access.key');
  });

  describe('server URL precedence', () => {
    it('reads serverUrl from $HAPPY_HOME_DIR/settings.json when the env var is not set', () => {
      delete process.env.HAPPY_SERVER_URL;
      process.env.HAPPY_HOME_DIR = makeHome({ serverUrl: 'https://self-hosted.example', machineId: 'm' });

      expect(loadConfig().serverUrl).toBe('https://self-hosted.example');
    });

    it('lets HAPPY_SERVER_URL win over settings.json', () => {
      process.env.HAPPY_SERVER_URL = 'https://from-env.example';
      process.env.HAPPY_HOME_DIR = makeHome({ serverUrl: 'https://self-hosted.example' });

      expect(loadConfig().serverUrl).toBe('https://from-env.example');
    });

    it('treats an empty HAPPY_SERVER_URL as unset', () => {
      process.env.HAPPY_SERVER_URL = '';
      process.env.HAPPY_HOME_DIR = makeHome({ serverUrl: 'https://self-hosted.example' });

      expect(loadConfig().serverUrl).toBe('https://self-hosted.example');
    });

    it.each([
      ['missing file', undefined],
      ['invalid JSON', '{not json'],
      ['no serverUrl key', { machineId: 'm' }],
      ['empty serverUrl', { serverUrl: '' }],
      ['non-string serverUrl', { serverUrl: 42 }],
    ])('falls back to the upstream default for %s', (_name, settings) => {
      delete process.env.HAPPY_SERVER_URL;
      process.env.HAPPY_HOME_DIR = makeHome(settings as never);

      expect(loadConfig().serverUrl).toBe(DEFAULT_HAPPY_SERVER_URL);
    });

    it('resolves settings.json inside a ~-expanded HAPPY_HOME_DIR', () => {
      delete process.env.HAPPY_SERVER_URL;
      const fakeHome = makeHome();
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
      mkdirSync(join(fakeHome, 'hh'));
      writeFileSync(join(fakeHome, 'hh', 'settings.json'), JSON.stringify({ serverUrl: 'https://tilde.example' }));
      process.env.HAPPY_HOME_DIR = '~/hh';

      expect(loadConfig().serverUrl).toBe('https://tilde.example');
    });
  });
});
