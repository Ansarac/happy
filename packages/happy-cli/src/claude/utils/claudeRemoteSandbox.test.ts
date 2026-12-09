import { describe, expect, it } from 'vitest';
import type { SandboxConfig } from '@/persistence';
import { SandboxUnavailableError } from '@/sandbox/session';
import { CLAUDE_REMOTE_SANDBOX_REASON, claudeRemoteSandboxError } from './claudeRemoteSandbox';

describe('claudeRemoteSandboxError', () => {
    it('allows remote mode when the sandbox is disabled or unset', () => {
        expect(claudeRemoteSandboxError(undefined)).toBeNull();
        expect(claudeRemoteSandboxError({ enabled: false } as SandboxConfig)).toBeNull();
    });

    it('refuses remote mode when the sandbox is enabled', () => {
        const error = claudeRemoteSandboxError({ enabled: true } as SandboxConfig);
        expect(error).toBeInstanceOf(SandboxUnavailableError);
        expect(error?.reason).toBe(CLAUDE_REMOTE_SANDBOX_REASON);
        expect(error?.reason).toContain('use local mode or disable the sandbox');
        expect(error?.agent).toBe('claude-remote');
    });
});
