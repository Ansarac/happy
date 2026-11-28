import type { UserMessage } from '@slopus/happy-wire';

import type { HappySessionClientLike } from './offline-stub';
import type { PiExtensionApiLike, PiHappyExtensionContext, PiHappyLiveRefs } from './types';

export function extractInboundUserText(message: UserMessage): string | null {
  if (message.role !== 'user' || message.content.type !== 'text') {
    return null;
  }

  const text = message.content.text.trim();
  return text.length > 0 ? text : null;
}

export type InboundMessageBridgeOptions = {
  onSuccess?: () => void;
  onError?: (error: unknown) => void;
  /**
   * A message arrived while there is no live pi (between a session_shutdown for
   * new/resume/fork/reload and the next session_start). The owner queues it and
   * delivers it once a pi is live again; without this hook it is reported as an error.
   */
  onDeferred?: (message: UserMessage) => void;
};

export function bridgeInboundUserMessage(
  message: UserMessage,
  pi: Pick<PiExtensionApiLike, 'sendUserMessage'>,
  ctx: Pick<PiHappyExtensionContext, 'hasUI' | 'isIdle' | 'ui'>,
): void {
  const text = extractInboundUserText(message);
  if (!text) {
    return;
  }

  if (ctx.isIdle()) {
    pi.sendUserMessage(text);
  } else {
    pi.sendUserMessage(text, { deliverAs: 'steer' });
  }

  if (ctx.hasUI) {
    ctx.ui.notify?.('📱 Message from Happy', 'info');
  }
}

/**
 * Route phone messages into pi. `live` is resolved per message so a bridge that
 * outlives a session replacement or reload never touches a stale pi or ctx.
 * Only the text goes to pi; `message.meta` (which carries the app's large
 * `appendSystemPrompt`, permission mode, ...) is never forwarded.
 */
export function registerInboundMessageBridge(
  client: HappySessionClientLike,
  live: PiHappyLiveRefs,
  options: InboundMessageBridgeOptions = {},
): void {
  client.onUserMessage(message => {
    if (options.onDeferred && !live.isLive()) {
      options.onDeferred(message);
      return;
    }

    try {
      bridgeInboundUserMessage(message, live.getPi(), live.getCtx());
      options.onSuccess?.();
    } catch (error) {
      options.onError?.(error);
    }
  });
}
