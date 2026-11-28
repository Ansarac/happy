// Compile-time check only (not a vitest test): proves the extension factory
// accepts the real pi ExtensionAPI structurally. Run through `tsc --noEmit`.
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import piHappyExtension from '../extensions/index';

declare const pi: ExtensionAPI;

piHappyExtension(pi);
