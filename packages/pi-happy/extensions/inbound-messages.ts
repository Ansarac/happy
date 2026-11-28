import type { UserMessage } from '@slopus/happy-wire';

import { describeError, logger } from '../vendor/logger';
import { clampThinkingLevel, findModelByCode, isThinkingLevel, modelCode } from './model-info';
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
  /**
   * Model and thinking-level requests that already failed, keyed by what was asked
   * for. One terminal notice per request, not one per message: the app sends the
   * same selection with every message.
   */
  warned?: Set<string>;
  /**
   * Orders delivery. Bridges that share a serializer (every bridge of a pi
   * process, and the drain of messages deferred between sessions) keep phone
   * messages in the order they arrived, even across an awaited model switch.
   */
  serializer?: InboundSerializer;
};

type InboundPi = Pick<PiExtensionApiLike, 'sendUserMessage' | 'setModel' | 'getThinkingLevel' | 'setThinkingLevel'>;
type InboundCtx = Pick<PiHappyExtensionContext, 'hasUI' | 'isIdle' | 'ui' | 'model' | 'modelRegistry'>;

/** Thrown when pi was replaced while a model switch was awaited; the message is deferred instead. */
class NoLivePiError extends Error {}

function requestedModelCode(message: UserMessage): string | undefined {
  const model = message.meta?.model;
  return typeof model === 'string' && model.length > 0 ? model : undefined;
}

function requestedEffort(message: UserMessage): string | undefined {
  const effort = message.meta?.effort;
  return typeof effort === 'string' && effort.length > 0 ? effort : undefined;
}

/** Most distinct model/effort requests remembered as already reported. */
export const MAX_WARNED_REQUESTS = 50;
const MAX_SHOWN_CODE_LENGTH = 80;

/** The phone supplies the model code; it ends up in the terminal, so no control characters (escape sequences, newlines). */
function printable(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '');
  return clean.length > MAX_SHOWN_CODE_LENGTH ? `${clean.slice(0, MAX_SHOWN_CODE_LENGTH)}…` : clean;
}

function warnOnce(ctx: Pick<PiHappyExtensionContext, 'hasUI' | 'ui'>, warned: Set<string>, key: string, text: string): void {
  logger.debug(`inbound request ignored: ${key}`);
  if (warned.has(key)) {
    return;
  }

  warned.add(key);
  if (warned.size > MAX_WARNED_REQUESTS) {
    // The oldest request is forgotten; the set cannot grow with phone input.
    warned.delete(warned.values().next().value as string);
  }
  if (ctx.hasUI) {
    try {
      ctx.ui.notify?.(text, 'warning');
    } catch (error) {
      logger.debug('failed to show an inbound request warning', describeError(error));
    }
  }
}

/**
 * Switch to the model the phone picked (`meta.model`, a `provider/id` code).
 * Returns a promise only when a switch is needed. A model that is unknown, not
 * available, whose provider has no auth, or whose lookup or switch throws leaves
 * the current model in place and is reported once in the terminal; it never
 * throws, so the message is delivered either way.
 *
 * pi accepts a model change while a run is streaming: `setModel` only writes the
 * agent state, and the loop reads the model again before its next request, so the
 * change takes effect at the next LLM call of the run. It is applied at once.
 */
function applyRequestedModel(
  message: UserMessage,
  pi: InboundPi,
  ctx: InboundCtx,
  warned: Set<string>,
): Promise<void> | void {
  const code = requestedModelCode(message);
  if (!code) {
    return;
  }

  const shown = printable(code);
  const key = `model:${shown}`;
  const text = `📱 Happy: model ${shown} is not available here; keeping the current model`;
  const fail = (what: string, error: unknown) => {
    logger.debug(`${what} for an inbound phone message`, describeError(error));
    warnOnce(ctx, warned, key, text);
  };

  let switching: Promise<boolean> | undefined;
  try {
    if (modelCode(ctx.model) === code) {
      return;
    }

    const available = ctx.modelRegistry?.getAvailable();
    const target = available ? findModelByCode(available, code) : undefined;
    if (!target || !pi.setModel) {
      warnOnce(ctx, warned, key, text);
      return;
    }

    switching = Promise.resolve(pi.setModel(target));
  } catch (error) {
    fail('model lookup or setModel threw', error);
    return;
  }

  return switching.then(
    switched => {
      if (!switched) {
        warnOnce(ctx, warned, key, text);
      }
    },
    error => fail('setModel failed', error),
  );
}

/**
 * `meta.effort` -> thinking level. Runs after a model switch (which resets the
 * level). pi clamps the request to what the current model supports, so it is
 * compared in its clamped form: a message repeating a selection pi already
 * honours does not call `setThinkingLevel` again. Never throws.
 */
function applyRequestedEffort(message: UserMessage, pi: InboundPi, ctx: InboundCtx, warned: Set<string>): void {
  const effort = requestedEffort(message);
  if (!effort) {
    return;
  }

  if (!isThinkingLevel(effort)) {
    logger.debug(`inbound effort ignored: unknown level ${effort}`);
    return;
  }

  if (!pi.setThinkingLevel) {
    return;
  }

  try {
    const model = ctx.model;
    const effective = model ? clampThinkingLevel(model, effort) : effort;
    if (pi.getThinkingLevel?.() === effective) {
      return;
    }

    pi.setThinkingLevel(effort);
  } catch (error) {
    logger.debug('applying the thinking level failed for an inbound phone message', describeError(error));
    warnOnce(ctx, warned, `effort:${effort}`, `📱 Happy: could not set thinking level ${effort}; keeping the current level`);
  }
}

function deliver(text: string, message: UserMessage, pi: InboundPi, ctx: InboundCtx, warned: Set<string>): void {
  applyRequestedEffort(message, pi, ctx, warned);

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
 * Deliver one phone message: model, then thinking level, then the text. Returns
 * a promise only when a model switch had to be awaited. `refresh` re-resolves pi
 * and ctx after that wait (they may have been replaced meanwhile); it throws when
 * there is no live pi.
 */
export function bridgeInboundUserMessage(
  message: UserMessage,
  pi: InboundPi,
  ctx: InboundCtx,
  warned: Set<string> = new Set(),
  refresh?: () => { pi: InboundPi; ctx: InboundCtx },
): Promise<void> | void {
  const text = extractInboundUserText(message);
  if (!text) {
    return;
  }

  const switching = applyRequestedModel(message, pi, ctx, warned);
  if (!switching) {
    deliver(text, message, pi, ctx, warned);
    return;
  }

  return switching.then(() => {
    const live = refresh ? refresh() : { pi, ctx };
    deliver(text, message, live.pi, live.ctx, warned);
  });
}

export type InboundSerializer = {
  /**
   * Run `task` now when nothing is queued (a synchronous task stays synchronous),
   * otherwise after everything queued before it. A task that returns a promise
   * holds back the ones after it until it settles.
   */
  run(task: () => Promise<void> | void): void;
};

export function createInboundSerializer(): InboundSerializer {
  // Tasks waiting on a model switch (or behind one); 0 means delivery is synchronous.
  let inflight = 0;
  let tail: Promise<void> = Promise.resolve();

  return {
    run(task) {
      if (inflight === 0) {
        const pending = task();
        if (!pending) {
          return;
        }
        inflight += 1;
        tail = pending.catch(() => undefined).finally(() => { inflight -= 1; });
        return;
      }

      inflight += 1;
      tail = tail
        .then(() => task())
        .catch(() => undefined)
        .finally(() => { inflight -= 1; });
    },
  };
}

/**
 * The per-message handler: defers while no pi is live, resolves pi and ctx
 * through `live`, and reports outcomes through `options`. Returns a promise only
 * when a model switch had to be awaited. Feed it through an
 * {@link InboundSerializer} to keep messages in order.
 */
export function createInboundHandler(
  live: PiHappyLiveRefs,
  options: InboundMessageBridgeOptions = {},
): (message: UserMessage) => Promise<void> | void {
  const warned = options.warned ?? new Set<string>();

  const refresh = () => {
    if (!live.isLive()) {
      throw new NoLivePiError('pi-happy: no live pi after a model switch');
    }
    return { pi: live.getPi(), ctx: live.getCtx() };
  };

  const report = (error: unknown, message: UserMessage) => {
    if (error instanceof NoLivePiError && options.onDeferred) {
      options.onDeferred(message);
      return;
    }
    options.onError?.(error);
  };

  return message => {
    if (options.onDeferred && !live.isLive()) {
      options.onDeferred(message);
      return;
    }

    try {
      const pending = bridgeInboundUserMessage(message, live.getPi(), live.getCtx(), warned, refresh);
      if (!pending) {
        options.onSuccess?.();
        return;
      }
      return pending.then(
        () => options.onSuccess?.(),
        error => report(error, message),
      );
    } catch (error) {
      report(error, message);
    }
    return undefined;
  };
}

/**
 * Route phone messages into pi. `live` is resolved per message so a bridge that
 * outlives a session replacement or reload never touches a stale pi or ctx.
 * Only the text, and the model and effort the app selected, reach pi;
 * `message.meta` (which carries the app's large `appendSystemPrompt`, permission
 * mode, ...) is otherwise never forwarded.
 *
 * Messages stay in order: while a model switch is being awaited, later messages
 * queue behind it.
 */
export function registerInboundMessageBridge(
  client: HappySessionClientLike,
  live: PiHappyLiveRefs,
  options: InboundMessageBridgeOptions = {},
): void {
  const handle = createInboundHandler(live, options);
  const serializer = options.serializer ?? createInboundSerializer();
  client.onUserMessage(message => serializer.run(() => handle(message)));
}
