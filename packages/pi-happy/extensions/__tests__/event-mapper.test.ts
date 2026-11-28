import { describe, expect, it, vi, afterEach } from 'vitest';

import {
  MAX_TOOL_ARG_STRING_CHARS,
  MAX_TOOL_RESULT_CHARS,
  PiSessionMapper,
  serializeToolResult,
  usageFromPiMessage,
} from '../event-mapper';
import { sessionEnvelopeSchema } from '@slopus/happy-wire';

describe('PiSessionMapper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts and ends turns with the same generated turn id', () => {
    const mapper = new PiSessionMapper();

    const [turnStart] = mapper.startTurn();
    expect(turnStart).toMatchObject({
      role: 'agent',
      ev: { t: 'turn-start' },
    });
    expect(typeof turnStart.turn).toBe('string');
    expect(turnStart.turn).toBeTruthy();

    expect(mapper.startTurn()).toEqual([]);

    const [turnEnd] = mapper.endTurn('completed');
    expect(turnEnd).toMatchObject({
      role: 'agent',
      turn: turnStart.turn,
      ev: { t: 'turn-end', status: 'completed' },
    });

    const [nextTurnStart] = mapper.startTurn();
    expect(nextTurnStart.turn).not.toBe(turnStart.turn);
  });

  it('defaults turn end status to completed when no explicit status is provided', () => {
    const mapper = new PiSessionMapper();

    mapper.startTurn();

    const [turnEnd] = mapper.endTurn();
    expect(turnEnd.ev).toEqual({ t: 'turn-end', status: 'completed' });
  });

  it('batches multiple output deltas into a single text envelope on flush', () => {
    const mapper = new PiSessionMapper();
    const [turnStart] = mapper.startTurn();

    expect(mapper.mapTextDelta('Hello')).toEqual([]);
    expect(mapper.mapTextDelta(' world')).toEqual([]);

    const [textEnvelope] = mapper.flush();
    expect(textEnvelope).toMatchObject({
      role: 'agent',
      turn: turnStart.turn,
      ev: { t: 'text', text: 'Hello world' },
    });
    expect('thinking' in textEnvelope.ev).toBe(false);
    expect(mapper.flush()).toEqual([]);
  });

  it('flushes output when switching to thinking and flushes thinking when switching back to output', () => {
    const mapper = new PiSessionMapper();
    const [turnStart] = mapper.startTurn();

    mapper.mapTextDelta('Answer');
    const switchedToThinking = mapper.mapThinkingDelta('Need to check');
    expect(switchedToThinking).toHaveLength(1);
    expect(switchedToThinking[0]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'Answer' },
    });

    mapper.mapThinkingDelta(' more');
    const switchedBackToOutput = mapper.mapTextDelta('Final answer');
    expect(switchedBackToOutput).toHaveLength(1);
    expect(switchedBackToOutput[0]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'Need to check more', thinking: true },
    });

    const [finalOutput] = mapper.flush();
    expect(finalOutput).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'Final answer' },
    });
  });

  it('flushes pending text before tool start and reuses the same call id for tool end', () => {
    const mapper = new PiSessionMapper();
    const [turnStart] = mapper.startTurn();

    mapper.mapTextDelta('\nRunning tool next\n');

    const startEnvelopes = mapper.mapToolStart('tool-call-1', 'bash', { command: 'ls -la' });
    expect(startEnvelopes).toHaveLength(2);
    expect(startEnvelopes[0]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'Running tool next' },
    });
    expect(startEnvelopes[1]).toMatchObject({
      turn: turnStart.turn,
      role: 'agent',
      ev: {
        t: 'tool-call-start',
        name: 'bash',
        title: 'bash',
        description: 'Running bash',
        args: { command: 'ls -la' },
      },
    });
    const startCallId = startEnvelopes[1].ev.t === 'tool-call-start' ? startEnvelopes[1].ev.call : null;
    expect(startCallId).toBeTruthy();

    const [endEnvelope] = mapper.mapToolEnd('tool-call-1');
    expect(endEnvelope).toMatchObject({
      turn: turnStart.turn,
      role: 'agent',
      ev: {
        t: 'tool-call-end',
        call: startCallId,
      },
    });
  });

  it('drops whitespace-only pending chunks after trimming surrounding newlines', () => {
    const mapper = new PiSessionMapper();

    mapper.mapThinkingDelta('\n\n');

    expect(mapper.flush()).toEqual([]);
  });

  it('ignores tool end events that have no matching tool start', () => {
    const mapper = new PiSessionMapper();
    const [turnStart] = mapper.startTurn();

    mapper.mapTextDelta('hello');

    const envelopes = mapper.mapToolEnd('missing-tool-call');
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'hello' },
    });
  });

  it('uses monotonic envelope times even when Date.now does not advance', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);

    const mapper = new PiSessionMapper();
    const times = [
      mapper.startTurn()[0].time,
      mapper.mapTextDelta('hello')[0]?.time,
      mapper.flush()[0].time,
      mapper.mapToolStart('tool-1', 'bash', { command: 'pwd' })[0].time,
      mapper.mapToolEnd('tool-1')[0].time,
      mapper.endTurn('cancelled')[0].time,
    ].filter((time): time is number => typeof time === 'number');

    expect(times).toEqual([1_000, 1_001, 1_002, 1_003, 1_004]);
    expect(times.every((time, index) => index === 0 || time > times[index - 1]!)).toBe(true);
  });

  it('flushes pending output before emitting turn-end', () => {
    const mapper = new PiSessionMapper();
    const [turnStart] = mapper.startTurn();

    mapper.mapTextDelta('done');

    const envelopes = mapper.endTurn('cancelled');
    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'text', text: 'done' },
    });
    expect(envelopes[1]).toMatchObject({
      turn: turnStart.turn,
      ev: { t: 'turn-end', status: 'cancelled' },
    });
  });

  describe('tool results', () => {
    function startTool(mapper: PiSessionMapper, id = 'tool-1'): string {
      const start = mapper.mapToolStart(id, 'bash', { command: 'ls' }).at(-1)!;
      return start.ev.t === 'tool-call-start' ? start.ev.call : '';
    }

    it('puts the serialized result and isError on tool-call-end', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      const call = startTool(mapper);

      const [end] = mapper.mapToolEnd('tool-1', {
        result: { content: [{ type: 'text', text: 'boom' }], details: {} },
        isError: true,
      });

      expect(end.ev).toEqual({ t: 'tool-call-end', call, result: 'boom', isError: true });
    });

    it('omits result and isError when there is no output and no error', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      const call = startTool(mapper);

      const [end] = mapper.mapToolEnd('tool-1', { result: { content: [] }, isError: false });

      expect(end.ev).toEqual({ t: 'tool-call-end', call });
    });

    it('serializes pi content parts, plain strings, objects and images', () => {
      expect(serializeToolResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('a\nb');
      expect(serializeToolResult({ content: [{ type: 'image', data: 'xx', mimeType: 'image/png' }] })).toBe('[image: image/png]');
      expect(serializeToolResult('plain')).toBe('plain');
      expect(serializeToolResult({ ok: true })).toBe('{\n  "ok": true\n}');
      expect(serializeToolResult(new Error('bad'))).toBe('bad');
      expect(serializeToolResult(undefined)).toBeUndefined();
      expect(serializeToolResult(null)).toBeUndefined();
      expect(serializeToolResult('')).toBeUndefined();
    });

    it('caps long output keeping head and tail', () => {
      const long = `HEAD${'x'.repeat(50_000)}TAIL`;
      const out = serializeToolResult(long)!;

      expect(out.length).toBeLessThan(MAX_TOOL_RESULT_CHARS + 100);
      expect(out.startsWith('HEAD')).toBe(true);
      expect(out.endsWith('TAIL')).toBe(true);
      expect(out).toContain('characters omitted');
    });

    it('does not break on circular objects', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      expect(typeof serializeToolResult(circular)).toBe('string');
    });
  });

  describe('nested tool calls', () => {
    it('emits no cards for calls with a parentToolCallId, at start or end', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();

      expect(mapper.mapToolStart('parent', 'execute', {})).toHaveLength(1);
      expect(mapper.mapToolStart('child', 'read', { path: 'a' }, 'parent')).toEqual([]);
      expect(mapper.mapToolEnd('child', { result: 'x', parentToolCallId: 'parent' })).toEqual([]);
      expect(mapper.mapToolEnd('parent', { result: 'done' })).toHaveLength(1);
    });
  });

  describe('turn ids', () => {
    it('opens a turn on demand so no agent envelope goes out without one', () => {
      const mapper = new PiSessionMapper();

      const afterDelta = mapper.mapTextDelta('hi');
      expect(afterDelta.map(envelope => envelope.ev.t)).toEqual(['turn-start']);
      const turn = afterDelta[0]!.turn;
      expect(turn).toBeTruthy();

      const toolEnvelopes = mapper.mapToolStart('t1', 'bash', {});
      expect(toolEnvelopes.map(envelope => envelope.ev.t)).toEqual(['text', 'tool-call-start']);
      for (const envelope of [...mapper.flush(), ...toolEnvelopes, ...mapper.mapToolEnd('t1', { result: 'ok' })]) {
        expect(envelope.turn).toBe(turn);
      }

      // agent_start after the lazy open is a no-op; agent_end closes it.
      expect(mapper.startTurn()).toEqual([]);
      expect(mapper.endTurn('completed').at(-1)).toMatchObject({ turn, ev: { t: 'turn-end' } });
    });

    it('opens a turn for a tool start that arrives first', () => {
      const mapper = new PiSessionMapper();

      const envelopes = mapper.mapToolStart('t1', 'bash', {});

      expect(envelopes.map(envelope => envelope.ev.t)).toEqual(['turn-start', 'tool-call-start']);
      expect(envelopes[1]!.turn).toBe(envelopes[0]!.turn);
    });
  });

  describe('user messages', () => {
    it('maps a terminal prompt to a user text envelope without a turn, flushing pending output first', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      mapper.mapTextDelta('partial answer');

      const envelopes = mapper.mapUserMessage('please also check x');

      expect(envelopes).toHaveLength(2);
      expect(envelopes[0]).toMatchObject({ role: 'agent', ev: { t: 'text', text: 'partial answer' } });
      expect(envelopes[1]).toMatchObject({ role: 'user', ev: { t: 'text', text: 'please also check x' } });
      expect(envelopes[1]!.turn).toBeUndefined();
    });

    it('ignores empty prompts', () => {
      expect(new PiSessionMapper().mapUserMessage('')).toEqual([]);
    });
  });
  describe('open tool calls (finding 7)', () => {
    it('forgets a tool call once it has ended, so a repeated end sends nothing', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      mapper.mapToolStart('t1', 'bash', {});

      expect(mapper.mapToolEnd('t1', { result: 'ok' })).toHaveLength(1);
      expect(mapper.mapToolEnd('t1', { result: 'ok' })).toEqual([]);
      // Ended calls are not "still open" at turn end either.
      expect(mapper.endTurn('completed').map(e => e.ev.t)).toEqual(['turn-end']);
    });

    it('closes still-open tool calls as failed before the turn-end envelope', () => {
      const mapper = new PiSessionMapper();
      const [turnStart] = mapper.startTurn();
      const [startA] = mapper.mapToolStart('a', 'bash', {}).slice(-1);
      const [startB] = mapper.mapToolStart('b', 'read', {}).slice(-1);
      mapper.mapToolEnd('b', { result: 'done' });

      const envelopes = mapper.endTurn('cancelled');

      expect(envelopes.map(e => e.ev.t)).toEqual(['tool-call-end', 'turn-end']);
      expect(envelopes[0]).toMatchObject({
        turn: turnStart.turn,
        ev: { t: 'tool-call-end', call: (startA!.ev as { call: string }).call, isError: true },
      });
      expect((startB!.ev as { call: string }).call).not.toBe((startA!.ev as { call: string }).call);
      expect(envelopes[1]).toMatchObject({ ev: { t: 'turn-end', status: 'cancelled' } });
    });
  });

  describe('tool call arguments are capped (nit)', () => {
    it('truncates long string values, keeps a marker, leaves short values alone', () => {
      const mapper = new PiSessionMapper();
      const big = 'x'.repeat(MAX_TOOL_ARG_STRING_CHARS + 500);
      const envelopes = mapper.mapToolStart('t1', 'write', {
        path: 'a.txt',
        content: big,
        nested: { edits: [{ newText: big }] },
        count: 3,
      });

      const args = (envelopes.find(e => e.ev.t === 'tool-call-start')!.ev as { args: any }).args;
      expect(args.path).toBe('a.txt');
      expect(args.count).toBe(3);
      expect(args.content.length).toBeLessThan(big.length);
      expect(args.content.startsWith('x'.repeat(MAX_TOOL_ARG_STRING_CHARS))).toBe(true);
      expect(args.content).toContain('[500 characters omitted]');
      expect(args.nested.edits[0].newText).toContain('[500 characters omitted]');
    });
  });

  describe('usage', () => {
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, context_window: 200_000 };

    it('attaches usage to the last text envelope of the message, never to turn-start or turn-end', () => {
      const mapper = new PiSessionMapper();
      const opened = [...mapper.mapThinkingDelta('hmm'), ...mapper.mapTextDelta('answer')];
      const envelopes = mapper.mapAssistantUsage(usage);

      expect(opened.map(envelope => envelope.ev.t)).toEqual(['turn-start', 'text']);
      expect(opened.every(envelope => envelope.usage === undefined)).toBe(true);
      expect(envelopes).toHaveLength(1);
      expect(envelopes[0]).toMatchObject({ ev: { t: 'text', text: 'answer' }, usage });
      for (const envelope of [...opened, ...envelopes, ...mapper.endTurn()]) {
        expect(() => sessionEnvelopeSchema.parse(envelope)).not.toThrow();
      }
      expect(mapper.endTurn().every(envelope => envelope.usage === undefined)).toBe(true);
    });

    it('lets a tool-only message carry its usage on the first tool-call-start', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      expect(mapper.mapAssistantUsage(usage)).toEqual([]);

      const first = mapper.mapToolStart('t1', 'bash', {});
      const second = mapper.mapToolStart('t2', 'bash', {});
      expect(first[0]!.usage).toEqual(usage);
      expect(second[0]!.usage).toBeUndefined();
    });

    it('does not carry a pending usage over to the next turn, and a newer message replaces it', () => {
      const mapper = new PiSessionMapper();
      mapper.startTurn();
      mapper.mapAssistantUsage(usage);
      mapper.endTurn();
      mapper.startTurn();
      expect(mapper.mapToolStart('t1', 'bash', {})[0]!.usage).toBeUndefined();

      mapper.mapAssistantUsage(usage);
      const newer = { ...usage, input_tokens: 99 };
      mapper.mapAssistantUsage(newer);
      expect(mapper.mapToolStart('t2', 'bash', {})[0]!.usage).toEqual(newer);
    });

    it('only flushes when there is no usage', () => {
      const mapper = new PiSessionMapper();
      mapper.mapTextDelta('x');
      const envelopes = mapper.mapAssistantUsage(undefined);
      expect(envelopes.map(envelope => envelope.ev.t)).toEqual(['text']);
      expect(envelopes[0]!.usage).toBeUndefined();
    });
  });
});

describe('usageFromPiMessage', () => {
  const assistant = (usage: unknown) => ({ role: 'assistant', usage });

  it('maps pi usage to protocol usage; input already excludes cache in pi-ai, so numbers pass through', () => {
    expect(usageFromPiMessage(assistant({
      input: 120, output: 30, cacheRead: 4000, cacheWrite: 50, totalTokens: 4200, cost: { total: 1 },
    }), 200_000)).toEqual({
      input_tokens: 120,
      output_tokens: 30,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 50,
      context_window: 200_000,
    });
  });

  it('rounds, clamps to non-negative ints, and omits an unknown or invalid context window', () => {
    const result = usageFromPiMessage(assistant({ input: 10.6, output: -3, cacheRead: Number.NaN, cacheWrite: Infinity }), 0)!;
    expect(result).toEqual({ input_tokens: 11, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    expect('context_window' in result).toBe(false);
    expect(usageFromPiMessage(assistant({ input: 1, output: 1 }), 1000.9)!.context_window).toBe(1000);
    expect(() => sessionEnvelopeSchema.parse({
      id: 'x', time: 1, role: 'agent', ev: { t: 'text', text: 'a' }, usage: result,
    })).not.toThrow();
  });

  it('is undefined for non-assistant messages, missing usage and all-zero usage', () => {
    expect(usageFromPiMessage({ role: 'user', usage: { input: 1, output: 1 } })).toBeUndefined();
    expect(usageFromPiMessage({ role: 'assistant' })).toBeUndefined();
    expect(usageFromPiMessage(assistant({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }))).toBeUndefined();
    expect(usageFromPiMessage(null)).toBeUndefined();
    expect(usageFromPiMessage(assistant('nope'))).toBeUndefined();
  });
});
