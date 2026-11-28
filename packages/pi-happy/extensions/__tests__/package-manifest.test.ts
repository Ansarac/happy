import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

describe('pi-happy package manifest', () => {
  it('declares the pi package manifest, runtime dependencies, and peer dependencies', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {
      keywords?: string[];
      pi?: { extensions?: string[] };
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };

    expect(packageJson.keywords).toContain('pi-package');
    expect(packageJson.pi?.extensions).toEqual(['./extensions']);

    expect(packageJson.dependencies).toMatchObject({
      '@paralleldrive/cuid2': '^2.2.2',
      '@slopus/happy-wire': 'workspace:*',
      axios: '^1.13.2',
      'happy-agent': 'workspace:*',
      'socket.io-client': '^4.8.1',
      zod: '3.25.76',
    });

    expect(packageJson.dependencies).not.toHaveProperty('tweetnacl');
    expect(packageJson.peerDependencies).toEqual({
      '@earendil-works/pi-coding-agent': '*',
    });
  });
});
