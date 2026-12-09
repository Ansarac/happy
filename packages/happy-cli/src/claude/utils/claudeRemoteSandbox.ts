import type { SandboxConfig } from '@/persistence';
import { SandboxUnavailableError } from '@/sandbox/session';

export const CLAUDE_REMOTE_SANDBOX_REASON =
    'Claude remote mode cannot be sandboxed yet; use local mode or disable the sandbox';

/**
 * Claude remote mode runs the Agent SDK inside the Happy process itself, where no OS sandbox
 * applies. With the sandbox enabled it is therefore refused, never run unsandboxed.
 * Returns the error to report, or null when remote mode is allowed.
 */
export function claudeRemoteSandboxError(config: SandboxConfig | undefined): SandboxUnavailableError | null {
    return config?.enabled ? new SandboxUnavailableError(CLAUDE_REMOTE_SANDBOX_REASON, 'claude-remote') : null;
}
