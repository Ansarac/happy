import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxConfig } from '@/persistence';
import type { SpawnSessionOptions } from '@/modules/common/registerCommonHandlers';

const { mockCheckSessionSandbox } = vi.hoisted(() => ({ mockCheckSessionSandbox: vi.fn() }));

vi.mock('@/sandbox/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/sandbox/session')>()),
  checkSessionSandbox: mockCheckSessionSandbox,
}));

import { SandboxUnavailableError } from '@/sandbox/session';
import { findSandboxOverride, sandboxAgentForSpawn, sandboxSpawnPreflight } from './sandboxPreflight';

const config = { enabled: true } as SandboxConfig;
const spawn = (extra: Partial<SpawnSessionOptions> = {}): SpawnSessionOptions => ({ directory: '/work', ...extra });

describe('sandboxAgentForSpawn', () => {
  it('maps the spawn agent to the launch path the daemon uses', () => {
    expect(sandboxAgentForSpawn(undefined)).toBe('claude-remote');
    expect(sandboxAgentForSpawn('claude')).toBe('claude-remote');
    expect(sandboxAgentForSpawn('codex')).toBe('codex');
    expect(sandboxAgentForSpawn('gemini')).toBe('gemini');
    expect(sandboxAgentForSpawn('agy')).toBe('agy');
    expect(sandboxAgentForSpawn('pi')).toBe('pi');
    expect(sandboxAgentForSpawn('openclaw')).toBeNull();
  });
});

describe('findSandboxOverride', () => {
  it('accepts an ordinary request', () => {
    expect(findSandboxOverride(spawn({ agent: 'claude', modelMode: 'opus', permissionMode: 'plan', effortLevel: 'high' }))).toBeNull();
  });

  it('rejects a sandbox option sent from the app', () => {
    expect(findSandboxOverride({ ...spawn(), noSandbox: true } as SpawnSessionOptions)).toMatch(/noSandbox/);
    expect(findSandboxOverride({ ...spawn(), 'no-sandbox': true } as unknown as SpawnSessionOptions)).toMatch(/no-sandbox/);
  });

  it('rejects flags smuggled through values that become argv entries', () => {
    expect(findSandboxOverride(spawn({ modelMode: '--no-sandbox' }))).toMatch(/modelMode/);
    expect(findSandboxOverride(spawn({ effortLevel: ' --no-sandbox' }))).toMatch(/effortLevel/);
    expect(findSandboxOverride(spawn({ permissionMode: '--no-sandbox' }))).toMatch(/permissionMode/);
    expect(findSandboxOverride(spawn({ resumeClaudeSessionId: '--no-sandbox' }))).toMatch(/resumeClaudeSessionId/);
    expect(findSandboxOverride(spawn({ resumeCodexThreadId: '--no-sandbox' }))).toMatch(/resumeCodexThreadId/);
  });
});

describe('sandboxSpawnPreflight', () => {
  beforeEach(() => {
    mockCheckSessionSandbox.mockReset();
    mockCheckSessionSandbox.mockResolvedValue(undefined);
  });

  it.each([
    [undefined, 'claude-remote'],
    ['claude', 'claude-remote'],
    ['codex', 'codex'],
    ['gemini', 'gemini'],
    ['agy', 'agy'],
  ] as const)('checks the %s launch path as %s', async (agent, expected) => {
    expect(await sandboxSpawnPreflight(spawn({ agent }), config)).toBeNull();
    expect(mockCheckSessionSandbox).toHaveBeenCalledWith(config, expected);
  });

  it('checks the pi launch path with the model chosen in the app', async () => {
    expect(await sandboxSpawnPreflight(spawn({ agent: 'pi', modelMode: 'pool/claude-opus-5-5' }), config)).toBeNull();
    expect(mockCheckSessionSandbox).toHaveBeenLastCalledWith(config, 'pi', undefined, { piModel: 'pool/claude-opus-5-5' });
    // a model the daemon would drop (invalid) or none: the default provider decides
    await sandboxSpawnPreflight(spawn({ agent: 'pi', modelMode: 'bad model!' }), config);
    expect(mockCheckSessionSandbox).toHaveBeenLastCalledWith(config, 'pi', undefined, { piModel: undefined });
    await sandboxSpawnPreflight(spawn({ agent: 'pi' }), config);
    expect(mockCheckSessionSandbox).toHaveBeenLastCalledWith(config, 'pi', undefined, { piModel: undefined });
  });

  it('returns the missing-credentials reason of pi to the app', async () => {
    mockCheckSessionSandbox.mockRejectedValue(new SandboxUnavailableError("pi's provider 'pool' needs POOL_API_KEY (models.json apiKey), which does not reach the sandbox", 'pi'));
    const result = await sandboxSpawnPreflight(spawn({ agent: 'pi' }), config);
    expect(result?.errorMessage).toContain('POOL_API_KEY');
  });

  it('returns the error for the app when the sandbox cannot be enforced', async () => {
    mockCheckSessionSandbox.mockRejectedValue(new SandboxUnavailableError('socat not installed', 'codex'));
    const result = await sandboxSpawnPreflight(spawn({ agent: 'codex' }), config);
    expect(result).toEqual({
      type: 'error',
      errorMessage: 'Sandbox is enabled but cannot be enforced for codex: socat not installed',
    });
  });

  it('refuses Claude remote while the sandbox is enabled', async () => {
    mockCheckSessionSandbox.mockRejectedValue(new SandboxUnavailableError('the claude-remote launch path cannot be sandboxed yet', 'claude-remote'));
    const result = await sandboxSpawnPreflight(spawn({ agent: 'claude' }), config);
    expect(result?.type).toBe('error');
    expect(result?.errorMessage).toContain('claude-remote');
  });

  it('refuses openclaw when the sandbox is enabled, allows it when disabled', async () => {
    const refused = await sandboxSpawnPreflight(spawn({ agent: 'openclaw' }), config);
    expect(refused?.errorMessage).toContain('openclaw');
    expect(await sandboxSpawnPreflight(spawn({ agent: 'openclaw' }), undefined)).toBeNull();
    expect(await sandboxSpawnPreflight(spawn({ agent: 'openclaw' }), { ...config, enabled: false })).toBeNull();
  });

  it('refuses a request that tries to disable the sandbox, before checking it', async () => {
    const result = await sandboxSpawnPreflight(spawn({ agent: 'claude', modelMode: '--no-sandbox' }), undefined);
    expect(result?.type).toBe('error');
    expect(mockCheckSessionSandbox).not.toHaveBeenCalled();
  });

  it('rethrows unexpected errors', async () => {
    mockCheckSessionSandbox.mockRejectedValue(new Error('boom'));
    await expect(sandboxSpawnPreflight(spawn({ agent: 'codex' }), config)).rejects.toThrow('boom');
  });
});
