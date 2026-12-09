import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLocalLauncher, mockRemoteLauncher } = vi.hoisted(() => ({
    mockLocalLauncher: vi.fn(),
    mockRemoteLauncher: vi.fn(),
}));

vi.mock('./claudeLocalLauncher', () => ({ claudeLocalLauncher: mockLocalLauncher }));
vi.mock('./claudeRemoteLauncher', () => ({ claudeRemoteLauncher: mockRemoteLauncher }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), logFilePath: '/tmp/log' } }));
vi.mock('@/lib', () => ({}));

import { loop } from './loop';

const sandboxConfig = { enabled: true } as any;

function loopOptions(extra: Record<string, unknown> = {}) {
    const client = { sendSessionEvent: vi.fn(), keepAlive: vi.fn() };
    const onModeChange = vi.fn();
    return {
        client,
        onModeChange,
        opts: {
            path: '/tmp/project',
            onModeChange,
            mcpServers: {},
            session: client,
            api: {},
            messageQueue: {},
            hookSettingsPath: '/tmp/hook.json',
            // Stops the session's keep-alive timer.
            onSessionReady: (session: { cleanup: () => void }) => session.cleanup(),
            ...extra,
        } as any,
    };
}

describe('loop with the sandbox enabled', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('does not start remote mode as the starting mode', async () => {
        const { opts, client } = loopOptions({ startingMode: 'remote', sandboxConfig });

        await expect(loop(opts)).resolves.toBe(1);

        expect(mockRemoteLauncher).not.toHaveBeenCalled();
        expect(mockLocalLauncher).not.toHaveBeenCalled();
        expect(client.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Claude remote mode cannot be sandboxed yet'),
        });
    });

    it('does not switch from local to remote', async () => {
        mockLocalLauncher.mockResolvedValue({ type: 'switch' });
        const { opts, client, onModeChange } = loopOptions({ sandboxConfig });

        await expect(loop(opts)).resolves.toBe(1);

        expect(mockRemoteLauncher).not.toHaveBeenCalled();
        expect(onModeChange).not.toHaveBeenCalled();
        expect(client.sendSessionEvent).toHaveBeenCalledTimes(1);
    });

    it('still switches to remote when the sandbox is disabled', async () => {
        mockLocalLauncher.mockResolvedValue({ type: 'switch' });
        mockRemoteLauncher.mockResolvedValue('exit');
        const { opts, onModeChange } = loopOptions({ sandboxConfig: { enabled: false } });

        await expect(loop(opts)).resolves.toBe(0);

        expect(onModeChange).toHaveBeenCalledWith('remote');
        expect(mockRemoteLauncher).toHaveBeenCalledTimes(1);
    });
});
