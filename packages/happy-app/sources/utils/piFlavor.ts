/**
 * Sessions made by the pi-happy extension carry `metadata.flavor === 'pi'` and
 * `metadata.version` = the pi-happy package version, which is not a happy-cli
 * version. The app cannot start them (no daemon spawn) and pi owns its model
 * and permissions, so the composer sends plain text and the Claude-shaped
 * defaults, overrides and CLI-version gates must not apply. Every place that
 * has to treat pi differently asks here instead of comparing strings.
 */
export const PI_FLAVOR = 'pi';

export function isPiFlavor(flavor: string | null | undefined): boolean {
    return flavor === PI_FLAVOR;
}
