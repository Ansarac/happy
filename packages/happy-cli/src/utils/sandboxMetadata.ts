import type { SandboxConfig } from '@/persistence';
import type { EnforcedSandbox } from '@/sandbox/session';

/**
 * Session metadata `sandbox`: what is ENFORCED for the session. It stays null
 * until a SessionSandbox was actually started, so the apps never show
 * "sandboxed" for a session that runs without one.
 *
 * Backward compatible with the app readers (iOS SessionDetails/ModelModeOptions,
 * Android SessionInfo/ComposerPickers), which read `enabled`, `sessionIsolation`,
 * `networkMode` and `workspaceRoot`; `enforced` and the rest are additions.
 */
export type SessionSandboxMetadata = EnforcedSandbox & {
    enabled: true;
    sessionIsolation?: SandboxConfig['sessionIsolation'];
    workspaceRoot: string;
};

export function sessionSandboxMetadata(
    enforced: EnforcedSandbox,
    config: SandboxConfig | undefined,
    sessionPath: string,
): SessionSandboxMetadata {
    return {
        ...enforced,
        enabled: true,
        ...(config?.sessionIsolation ? { sessionIsolation: config.sessionIsolation } : {}),
        workspaceRoot: config?.workspaceRoot ?? sessionPath,
    };
}
