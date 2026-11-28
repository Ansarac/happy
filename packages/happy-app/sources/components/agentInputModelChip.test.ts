import { describe, expect, it } from 'vitest';
import { shouldHideModelChip } from './agentInputModelChip';

describe('shouldHideModelChip', () => {
    it('hides the chip for a pi session with no models', () => {
        expect(shouldHideModelChip('pi', 0)).toBe(true);
    });

    it('keeps the (disabled) chip for rig and other non-pi sessions with no models', () => {
        for (const flavor of ['rig', 'claude', 'codex', 'gemini', 'openclaw', 'agy', null, undefined]) {
            expect(shouldHideModelChip(flavor, 0)).toBe(false);
        }
    });

    it('shows the chip for a pi session that publishes models', () => {
        expect(shouldHideModelChip('pi', 2)).toBe(false);
    });
});
