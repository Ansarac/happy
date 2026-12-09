import type { SandboxConfig } from '@/persistence';
import type { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { checkSessionSandbox, SandboxUnavailableError, type SandboxAgent } from '@/sandbox/session';

/**
 * The launch path a daemon spawn request will use. The daemon starts Claude in
 * remote mode, and anything it does not know falls back to Claude like the
 * spawn handler does. Returns null for openclaw: it has no sandbox launch path.
 */
export function sandboxAgentForSpawn(agent: SpawnSessionOptions['agent']): SandboxAgent | null {
  switch (agent) {
    case 'codex': return 'codex';
    case 'gemini': return 'gemini';
    case 'agy': return 'agy';
    case 'pi': return 'pi';
    case 'openclaw': return null;
    default: return 'claude-remote';
  }
}

/** Model ids the daemon passes to pi as `--model` (anything else is dropped). */
export const PI_MODEL_PATTERN = /^[A-Za-z0-9._:/@+-]{1,200}$/;

/** Option values that become argv entries of the spawned CLI. */
const ARGV_OPTION_KEYS = [
  'permissionMode',
  'modelMode',
  'effortLevel',
  'resumeClaudeSessionId',
  'resumeCodexThreadId',
] as const;

/**
 * The app must never switch the sandbox off. The spawned CLI honours
 * `--no-sandbox`, so reject any request that names it as an option, or smuggles
 * a flag through a value that is placed on the command line (`--model --no-sandbox`).
 * Returns the reason, or null when the request is clean.
 */
export function findSandboxOverride(options: SpawnSessionOptions): string | null {
  for (const key of Object.keys(options)) {
    if (/sandbox/i.test(key)) {
      return `the option "${key}" cannot be set from the app`;
    }
  }
  for (const key of ARGV_OPTION_KEYS) {
    const value = (options as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trimStart().startsWith('-')) {
      return `the option "${key}" cannot start with "-"`;
    }
  }
  return null;
}

/**
 * Runs before the daemon starts ANY agent process. Returns an error result for
 * the app (and starts nothing) when the request tries to turn the sandbox off,
 * or the sandbox is enabled and cannot be enforced for the agent. Null means go ahead.
 */
export async function sandboxSpawnPreflight(
  options: SpawnSessionOptions,
  config: SandboxConfig | undefined,
): Promise<Extract<SpawnSessionResult, { type: 'error' }> | null> {
  const override = findSandboxOverride(options);
  if (override) {
    return { type: 'error', errorMessage: `Refusing to spawn session: ${override}.` };
  }
  try {
    const agent = sandboxAgentForSpawn(options.agent);
    if (agent === null) {
      if (config?.enabled) {
        throw new SandboxUnavailableError('the openclaw launch path cannot be sandboxed yet');
      }
      return null;
    }
    if (agent === 'pi') {
      // The model chosen in the app (`--model`, only when buildPiDefaultArgs would pass it) decides whose credentials matter.
      const piModel = typeof options.modelMode === 'string' && PI_MODEL_PATTERN.test(options.modelMode) ? options.modelMode : undefined;
      await checkSessionSandbox(config, agent, undefined, { piModel });
    } else {
      await checkSessionSandbox(config, agent);
    }
    return null;
  } catch (error) {
    if (error instanceof SandboxUnavailableError) {
      return { type: 'error', errorMessage: error.message };
    }
    throw error;
  }
}
