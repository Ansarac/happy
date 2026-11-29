import { EventEmitter } from 'node:events';

import type { UserMessage } from '@slopus/happy-wire';
import { describe, expect, it, vi } from 'vitest';

import type { InboundAttachmentOutcome } from '../attachments';
import { bridgeInboundUserMessage, MAX_WARNED_REQUESTS, registerInboundMessageBridge } from '../inbound-messages';
import type { HappySessionClientLike, InboundUserMessageCallback } from '../offline-stub';
import type { PiHappyLiveRefs, PiHappyModelLike, PiHappyUserContent } from '../types';

const opus: PiHappyModelLike = { name: 'Opus', id: 'opus', provider: 'anthropic', contextWindow: 200_000, reasoning: true };
const sonnet: PiHappyModelLike = { name: 'Sonnet', id: 'sonnet', provider: 'anthropic', contextWindow: 200_000, reasoning: true };
const mini: PiHappyModelLike = { name: 'Mini', id: 'mini', provider: 'openai', contextWindow: 128_000, reasoning: false };

function userMessage(text: string, meta?: UserMessage['meta']): UserMessage {
  return { role: 'user', content: { type: 'text', text }, ...(meta ? { meta } : {}) };
}

function setup(options: { setModelResult?: boolean | Error; idle?: boolean; hasUI?: boolean } = {}) {
  const calls: string[] = [];
  const state = { model: opus as PiHappyModelLike, level: 'medium' };
  const notify = vi.fn();
  const pi = {
    sendUserMessage: vi.fn((content: PiHappyUserContent, opts?: unknown) => {
      const label = typeof content === 'string'
        ? content
        : content.map(p => (p.type === 'text' ? p.text : `[img:${p.mimeType}]`)).join('+');
      calls.push(`send:${label}${opts ? ':steer' : ''}`);
    }),
    setModel: vi.fn(async (model: PiHappyModelLike) => {
      calls.push(`setModel:${model.id}`);
      if (options.setModelResult instanceof Error) {
        throw options.setModelResult;
      }
      if (options.setModelResult === false) {
        return false;
      }
      state.model = model;
      state.level = 'off';
      return true;
    }),
    getThinkingLevel: vi.fn(() => state.level),
    setThinkingLevel: vi.fn((level: string) => { calls.push(`level:${level}`); state.level = level; }),
  };
  const ctx = {
    hasUI: options.hasUI ?? true,
    ui: { notify },
    isIdle: () => options.idle ?? true,
    get model() { return state.model; },
    modelRegistry: { getAvailable: () => [opus, mini] },
  };
  return { pi, ctx, calls, notify, state };
}

describe('bridgeInboundUserMessage', () => {
  it('delivers text only when the message carries no model or effort', () => {
    const { pi, ctx, calls } = setup();
    expect(bridgeInboundUserMessage(userMessage('hi', { sentFrom: 'android', appendSystemPrompt: 'S' }), pi, ctx)).toBeUndefined();
    expect(calls).toEqual(['send:hi']);
    expect(pi.sendUserMessage).toHaveBeenCalledWith('hi');
  });

  it('switches model before delivering, then applies effort after the switch', async () => {
    const { pi, ctx, calls } = setup();
    await bridgeInboundUserMessage(userMessage('hi', { model: 'anthropic/sonnet', effort: 'high' }), pi, {
      ...ctx,
      get model() { return ctx.model; },
      modelRegistry: { getAvailable: () => [opus, sonnet, mini] },
    });
    expect(calls).toEqual(['setModel:sonnet', 'level:high', 'send:hi']);
  });

  it('does not call setThinkingLevel when the model switch left pi on the clamped level (non-reasoning model)', async () => {
    const { pi, ctx, calls } = setup();
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini', effort: 'high' }), pi, ctx);
    expect(calls).toEqual(['setModel:mini', 'send:hi']);
  });

  it('skips the model switch when it is already current, but still applies a different effort', () => {
    const { pi, ctx, calls } = setup();
    const result = bridgeInboundUserMessage(userMessage('hi', { model: 'anthropic/opus', effort: 'low' }), pi, ctx);
    expect(result).toBeUndefined();
    expect(calls).toEqual(['level:low', 'send:hi']);
  });

  it('does not set the level when it already matches, ignores unknown levels, null and empty values', () => {
    const { pi, ctx, calls } = setup();
    bridgeInboundUserMessage(userMessage('a', { effort: 'medium' }), pi, ctx);
    bridgeInboundUserMessage(userMessage('b', { effort: 'turbo' }), pi, ctx);
    bridgeInboundUserMessage(userMessage('c', { effort: null, model: null }), pi, ctx);
    bridgeInboundUserMessage(userMessage('d', { effort: '', model: '' }), pi, ctx);
    expect(calls).toEqual(['send:a', 'send:b', 'send:c', 'send:d']);
  });

  it('applies the change while the agent is streaming and delivers the text as steer', async () => {
    const { pi, ctx, calls } = setup({ idle: false });
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini' }), pi, ctx);
    expect(calls).toEqual(['setModel:mini', 'send:hi:steer']);
  });

  it('warns once and still delivers when the model is unknown', () => {
    const { pi, ctx, calls, notify } = setup();
    const warned = new Set<string>();
    const result = bridgeInboundUserMessage(userMessage('hi', { model: 'nope/x' }), pi, ctx, warned);
    expect(result).toBeUndefined();
    bridgeInboundUserMessage(userMessage('again', { model: 'nope/x' }), pi, ctx, warned);

    expect(calls).toEqual(['send:hi', 'send:again']);
    expect(pi.setModel).not.toHaveBeenCalled();
    const warnings = notify.mock.calls.filter(([, level]) => level === 'warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]![0]).toContain('nope/x');
  });

  it('warns once and still delivers when setModel returns false (no auth)', async () => {
    const { pi, ctx, calls, notify } = setup({ setModelResult: false });
    const warned = new Set<string>();
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini', effort: 'low' }), pi, ctx, warned);
    await bridgeInboundUserMessage(userMessage('again', { model: 'openai/mini' }), pi, ctx, warned);

    expect(calls).toEqual(['setModel:mini', 'level:low', 'send:hi', 'setModel:mini', 'send:again']);
    expect(notify.mock.calls.filter(([, level]) => level === 'warning')).toHaveLength(1);
  });

  it('warns and delivers when setModel rejects', async () => {
    const { pi, ctx, calls, notify } = setup({ setModelResult: new Error('No API key') });
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini' }), pi, ctx);
    expect(calls).toEqual(['setModel:mini', 'send:hi']);
    expect(notify.mock.calls.some(([, level]) => level === 'warning')).toBe(true);
  });

  it('does not notify in a UI-less context', async () => {
    const { pi, ctx, notify } = setup({ hasUI: false });
    bridgeInboundUserMessage(userMessage('hi', { model: 'nope/x' }), pi, ctx);
    expect(notify).not.toHaveBeenCalled();
  });

  it('ignores a message without text, including its model request', () => {
    const { pi, ctx, calls } = setup();
    bridgeInboundUserMessage(userMessage('  ', { model: 'openai/mini' }), pi, ctx);
    expect(calls).toEqual([]);
  });

  it('re-resolves pi and ctx after the awaited switch', async () => {
    const first = setup();
    const second = setup();
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini' }), first.pi, first.ctx, new Set(), () => second);
    expect(first.calls).toEqual(['setModel:mini']);
    expect(second.calls).toEqual(['send:hi']);
  });
});

describe('bridgeInboundUserMessage never drops the text', () => {
  const warnings = (notify: ReturnType<typeof vi.fn>) => notify.mock.calls.filter(([, level]) => level === 'warning');

  it('delivers and warns once when the model registry throws', () => {
    const { pi, ctx, calls, notify } = setup();
    const broken = { ...ctx, get model() { return ctx.model; }, modelRegistry: { getAvailable: () => { throw new Error('stale registry'); } } };
    const warned = new Set<string>();
    bridgeInboundUserMessage(userMessage('a', { model: 'openai/mini' }), pi, broken, warned);
    bridgeInboundUserMessage(userMessage('b', { model: 'openai/mini' }), pi, broken, warned);
    expect(calls).toEqual(['send:a', 'send:b']);
    expect(pi.setModel).not.toHaveBeenCalled();
    expect(warnings(notify)).toHaveLength(1);
  });

  it('delivers and warns once when ctx.model throws', () => {
    const { pi, ctx, calls, notify } = setup();
    const broken = { ...ctx, get model(): PiHappyModelLike { throw new Error('stale ctx'); } };
    bridgeInboundUserMessage(userMessage('a', { model: 'openai/mini' }), pi, broken);
    expect(calls).toEqual(['send:a']);
    expect(warnings(notify)).toHaveLength(1);
  });

  it('delivers and warns once when setModel throws synchronously', () => {
    const { pi, ctx, calls, notify } = setup();
    pi.setModel.mockImplementation(() => { throw new Error('sync boom'); });
    const warned = new Set<string>();
    expect(bridgeInboundUserMessage(userMessage('a', { model: 'openai/mini' }), pi, ctx, warned)).toBeUndefined();
    bridgeInboundUserMessage(userMessage('b', { model: 'openai/mini' }), pi, ctx, warned);
    expect(calls).toEqual(['send:a', 'send:b']);
    expect(warnings(notify)).toHaveLength(1);
  });

  it('delivers and warns once when getThinkingLevel throws', () => {
    const { pi, ctx, calls, notify } = setup();
    pi.getThinkingLevel.mockImplementation(() => { throw new Error('stale pi'); });
    const warned = new Set<string>();
    bridgeInboundUserMessage(userMessage('a', { effort: 'low' }), pi, ctx, warned);
    bridgeInboundUserMessage(userMessage('b', { effort: 'low' }), pi, ctx, warned);
    expect(calls).toEqual(['send:a', 'send:b']);
    expect(warnings(notify)).toHaveLength(1);
  });

  it('delivers and warns once when setThinkingLevel throws', () => {
    const { pi, ctx, calls, notify } = setup();
    pi.setThinkingLevel.mockImplementation(() => { throw new Error('nope'); });
    bridgeInboundUserMessage(userMessage('a', { effort: 'low' }), pi, ctx);
    expect(calls).toEqual(['send:a']);
    expect(warnings(notify)).toHaveLength(1);
  });

  it('delivers when ctx.model throws after the awaited switch', async () => {
    const first = setup();
    const second = setup();
    const broken = { ...second.ctx, get model(): PiHappyModelLike { throw new Error('stale ctx'); } };
    await bridgeInboundUserMessage(userMessage('hi', { model: 'openai/mini', effort: 'low' }), first.pi, first.ctx, new Set(), () => ({ pi: second.pi, ctx: broken }) as never);
    expect(second.calls).toEqual(['send:hi']);
  });
});

describe('bridgeInboundUserMessage effort comparison', () => {
  it('compares against the level pi would clamp to, so a repeated request does not call setThinkingLevel again', () => {
    const { pi, ctx, calls, state } = setup();
    // opus has no 'xhigh' in its thinkingLevelMap: pi clamps 'xhigh' to 'high'.
    state.level = 'high';
    for (const text of ['a', 'b', 'c']) {
      bridgeInboundUserMessage(userMessage(text, { effort: 'xhigh' }), pi, ctx);
    }
    expect(pi.setThinkingLevel).not.toHaveBeenCalled();
    expect(calls).toEqual(['send:a', 'send:b', 'send:c']);
  });

  it('still sets the level when the clamped value differs from the current one', () => {
    const { pi, ctx, calls, state } = setup();
    state.level = 'low';
    bridgeInboundUserMessage(userMessage('a', { effort: 'xhigh' }), pi, ctx);
    expect(calls).toEqual(['level:xhigh', 'send:a']);
    // The fake stores what it was given (real pi stores the clamped 'high'); mimic pi.
    state.level = 'high';
    bridgeInboundUserMessage(userMessage('b', { effort: 'xhigh' }), pi, ctx);
    expect(calls).toEqual(['level:xhigh', 'send:a', 'send:b']);
  });
});

describe('bridgeInboundUserMessage warnings', () => {
  it('caps the warned set, forgetting the oldest request', () => {
    const { pi, ctx } = setup();
    const warned = new Set<string>();
    for (let i = 0; i < MAX_WARNED_REQUESTS + 25; i += 1) {
      bridgeInboundUserMessage(userMessage('hi', { model: `nope/${i}` }), pi, ctx, warned);
    }
    expect(warned.size).toBe(MAX_WARNED_REQUESTS);
    expect(warned.has('model:nope/0')).toBe(false);
    expect(warned.has(`model:nope/${MAX_WARNED_REQUESTS + 24}`)).toBe(true);
  });

  it('strips control characters from the phone-supplied model code before notifying', () => {
    const { pi, ctx, notify } = setup();
    const warned = new Set<string>();
    bridgeInboundUserMessage(userMessage('hi', { model: 'evil/\u001b[2J\u001b]0;pwn\u0007x\ny\r\u0085z' }), pi, ctx, warned);

    const [text] = notify.mock.calls.find(([, level]) => level === 'warning')!;
    expect(text).toContain('evil/[2J]0;pwnxyz');
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    // eslint-disable-next-line no-control-regex
    expect([...warned].every(key => !/[\u0000-\u001f\u007f-\u009f]/.test(key))).toBe(true);
  });

  it('truncates a very long model code', () => {
    const { pi, ctx, notify } = setup();
    bridgeInboundUserMessage(userMessage('hi', { model: `x/${'a'.repeat(5000)}` }), pi, ctx);
    const [text] = notify.mock.calls.find(([, level]) => level === 'warning')!;
    expect(text.length).toBeLessThan(200);
  });
});

describe('registerInboundMessageBridge', () => {
  function bridge(live: PiHappyLiveRefs, options = {}) {
    const client = new EventEmitter() as EventEmitter & {
      onUserMessage: (cb: InboundUserMessageCallback) => void;
      emitMessage: (m: UserMessage, a?: ReadonlyArray<Promise<InboundAttachmentOutcome>>) => void;
    };
    let callback: InboundUserMessageCallback = () => undefined;
    client.onUserMessage = cb => { callback = cb; };
    client.emitMessage = (m, a) => callback(m, a);
    registerInboundMessageBridge(client as unknown as HappySessionClientLike, live, options);
    return client;
  }

  function liveOf(s: ReturnType<typeof setup>, isLive: () => boolean = () => true): PiHappyLiveRefs {
    return { isLive, getPi: () => s.pi as never, getCtx: () => s.ctx as never };
  }

  it('keeps messages in order while a model switch is pending', async () => {
    const s = setup();
    const onSuccess = vi.fn();
    const client = bridge(liveOf(s), { onSuccess });

    client.emitMessage(userMessage('one', { model: 'openai/mini' }));
    client.emitMessage(userMessage('two'));
    client.emitMessage(userMessage('three'));
    expect(s.calls).toEqual(['setModel:mini']);

    await vi.waitFor(() => expect(s.calls).toEqual(['setModel:mini', 'send:one', 'send:two', 'send:three']));
    expect(onSuccess).toHaveBeenCalledTimes(3);

    // Back to synchronous delivery once the queue has drained.
    await new Promise(resolve => setTimeout(resolve, 0));
    client.emitMessage(userMessage('four'));
    expect(s.calls.at(-1)).toBe('send:four');
  });

  it('defers a message whose pi went away during the switch', async () => {
    const s = setup();
    let live = true;
    const onDeferred = vi.fn();
    const onError = vi.fn();
    const client = bridge(liveOf(s, () => live), { onDeferred, onError });
    const message = userMessage('hi', { model: 'openai/mini' });

    client.emitMessage(message);
    live = false;
    await vi.waitFor(() => expect(onDeferred).toHaveBeenCalledWith(message, undefined));
    expect(s.calls).toEqual(['setModel:mini']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('defers up front when nothing is live', () => {
    const s = setup();
    const onDeferred = vi.fn();
    const client = bridge(liveOf(s, () => false), { onDeferred });
    client.emitMessage(userMessage('hi'));
    expect(onDeferred).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual([]);
  });

  it('reports a synchronous delivery failure through onError', () => {
    const s = setup();
    s.pi.sendUserMessage.mockImplementation(() => { throw new Error('stale'); });
    const onError = vi.fn();
    const client = bridge(liveOf(s), { onError });
    client.emitMessage(userMessage('hi'));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('orders attachment downloads ahead of later text messages and warns when an attachment fails', async () => {
    const s = setup();
    const client = bridge(liveOf(s));
    let finishDownload!: (value: InboundAttachmentOutcome) => void;
    const slow = new Promise<InboundAttachmentOutcome>(resolve => { finishDownload = resolve; });

    client.emitMessage(userMessage('with photo'), [slow]);
    client.emitMessage(userMessage('after'));
    expect(s.calls).toEqual([]);

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    finishDownload({ ok: true, name: 'a.png', data: png });
    await vi.waitFor(() => expect(s.calls).toEqual(['send:with photo+[img:image/png]', 'send:after']));

    // Failed attachment alone: warns in terminal, sends nothing to pi.
    client.emitMessage(userMessage(''), [Promise.resolve({ ok: false, name: 'lost.png' })]);
    await vi.waitFor(() => expect(s.notify).toHaveBeenCalledWith(expect.stringContaining('lost.png'), 'warning'));
    expect(s.calls).toHaveLength(2);
  });
});
