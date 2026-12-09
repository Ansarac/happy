import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const { mockReadSettings, mockExec, mockSpawn } = vi.hoisted(() => ({
    mockReadSettings: vi.fn(),
    mockExec: vi.fn(),
    mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: mockSpawn }));
vi.mock('@/persistence', () => ({ readSettings: mockReadSettings }));
vi.mock('./sandbox', () => ({ handleSandboxExec: mockExec }));

import { handlePiCommand } from './pi';

describe('handlePiCommand', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('runs pi --happy through sandbox exec in the current directory when the sandbox is enabled', async () => {
        mockReadSettings.mockResolvedValue({ sandboxConfig: { enabled: true } });
        await handlePiCommand(['-p', 'hi']);
        expect(mockExec).toHaveBeenCalledWith(['--agent', 'pi', '--cwd', process.cwd(), '--', 'pi', '--happy', '-p', 'hi']);
        expect(mockSpawn).not.toHaveBeenCalled();
    });

    it.each([
        ['the sandbox is disabled', { sandboxConfig: { enabled: false } }, ['a']],
        ['no sandbox is configured', {}, ['a']],
        ['--no-sandbox is given', { sandboxConfig: { enabled: true } }, ['--no-sandbox', 'a']],
    ])('runs plain pi --happy when %s', async (_name, settings, args) => {
        mockReadSettings.mockResolvedValue(settings);
        const child = new EventEmitter();
        mockSpawn.mockReturnValue(child);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        await handlePiCommand(args);
        child.emit('close', 5, null);
        expect(mockSpawn).toHaveBeenCalledWith('pi', ['--happy', 'a'], { stdio: 'inherit' });
        expect(mockExec).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledWith(5);
        exit.mockRestore();
    });
});
