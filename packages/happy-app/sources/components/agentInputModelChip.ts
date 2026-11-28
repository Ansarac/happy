import { isPiFlavor } from '@/utils/piFlavor';

/**
 * A pi session that publishes no models has nothing to show or pick, so it gets
 * no model chip. Every other flavor keeps its chip even with an empty list: it
 * renders disabled, which holds the layout steady for rig sessions until their
 * model catalog arrives.
 */
export function shouldHideModelChip(
    flavor: string | null | undefined,
    availableModelCount: number,
): boolean {
    return isPiFlavor(flavor) && availableModelCount === 0;
}
