import { createId } from '@paralleldrive/cuid2';
import {
  createEnvelope,
  type CreateEnvelopeOptions,
  type SessionEnvelope,
  type SessionTurnEndStatus,
} from '@slopus/happy-wire';

type PendingTextType = 'thinking' | 'output';

function turnOptions(turnId: string | null, time: number): CreateEnvelopeOptions {
  return turnId ? { turn: turnId, time } : { time };
}

function buildToolTitle(toolName: string): string {
  return toolName;
}

function buildToolDescription(toolName: string): string {
  return `Running ${toolName}`;
}

/** Longest tool output sent to the phone, in characters (head and tail are kept). */
export const MAX_TOOL_RESULT_CHARS = 12_000;

/**
 * Longest single string inside tool-call arguments sent to the phone (the head is
 * kept). A `write` call carries the whole file as one argument; the card only
 * needs a preview, and the results are capped the same way.
 */
export const MAX_TOOL_ARG_STRING_CHARS = 4_000;

const MAX_TOOL_ARG_DEPTH = 6;

function capArgValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return value.length <= MAX_TOOL_ARG_STRING_CHARS
      ? value
      : `${value.slice(0, MAX_TOOL_ARG_STRING_CHARS)}… [${value.length - MAX_TOOL_ARG_STRING_CHARS} characters omitted]`;
  }

  if (depth >= MAX_TOOL_ARG_DEPTH || !value || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(item => capArgValue(item, depth + 1));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, capArgValue(item, depth + 1)]),
  );
}

function normalizeToolArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {};
  }

  return capArgValue(args, 0) as Record<string, unknown>;
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }

  const half = Math.floor(max / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n… [${omitted} characters omitted] …\n${text.slice(text.length - half)}`;
}

/**
 * Turn a pi tool result into the plain string the app shows as tool output.
 * pi tools return `{ content: [{ type: 'text', text } | { type: 'image', ... }], details? }`;
 * other shapes (strings, plain objects) are accepted too. Empty output is `undefined`.
 */
export function serializeToolResult(result: unknown, maxChars: number = MAX_TOOL_RESULT_CHARS): string | undefined {
  let text: string;

  if (result === undefined || result === null) {
    return undefined;
  }

  if (typeof result === 'string') {
    text = result;
  } else if (
    typeof result === 'object'
    && Array.isArray((result as { content?: unknown }).content)
  ) {
    text = ((result as { content: unknown[] }).content)
      .map(part => {
        if (!part || typeof part !== 'object') {
          return String(part);
        }
        const typed = part as { type?: unknown; text?: unknown; mimeType?: unknown };
        if (typed.type === 'text' && typeof typed.text === 'string') {
          return typed.text;
        }
        if (typed.type === 'image') {
          return `[image${typeof typed.mimeType === 'string' ? `: ${typed.mimeType}` : ''}]`;
        }
        return JSON.stringify(part);
      })
      .join('\n');
  } else if (result instanceof Error) {
    text = result.message;
  } else {
    try {
      text = JSON.stringify(result, null, 2) ?? String(result);
    } catch {
      text = String(result);
    }
  }

  if (text.length === 0) {
    return undefined;
  }

  return truncateMiddle(text, maxChars);
}

export type ToolEndOutput = {
  result?: unknown;
  isError?: boolean;
  parentToolCallId?: string;
};

export class PiSessionMapper {
  private currentTurnId: string | null = null;

  /** Monotonic clock: max(lastTime + 1, Date.now()) */
  private lastTime = 0;

  /** Pending text waiting to be flushed when the stream type changes */
  private pendingText = '';
  private pendingType: PendingTextType | null = null;

  private readonly toolCallToSessionCall = new Map<string, string>();

  private nextTime(): number {
    this.lastTime = Math.max(this.lastTime + 1, Date.now());
    return this.lastTime;
  }

  private ensureSessionCallId(toolCallId: string): string {
    const existing = this.toolCallToSessionCall.get(toolCallId);
    if (existing) {
      return existing;
    }

    const created = createId();
    this.toolCallToSessionCall.set(toolCallId, created);
    return created;
  }

  startTurn(): SessionEnvelope[] {
    if (this.currentTurnId) {
      return [];
    }

    this.currentTurnId = createId();
    this.toolCallToSessionCall.clear();
    return [
      createEnvelope('agent', { t: 'turn-start' }, { turn: this.currentTurnId, time: this.nextTime() }),
    ];
  }

  /**
   * The app drops agent envelopes that carry no turn id. A client created in the
   * middle of a turn (reconnect, /happy-connect) has not seen agent_start, so any
   * agent output opens a turn on demand.
   */
  private withOpenTurn(produce: () => SessionEnvelope[]): SessionEnvelope[] {
    const opened = this.currentTurnId ? [] : this.startTurn();
    return [...opened, ...produce()];
  }

  /** A user prompt typed in the terminal. Role `user` needs no turn. */
  mapUserMessage(text: string): SessionEnvelope[] {
    if (!text) {
      return [];
    }

    return [
      ...this.flush(),
      createEnvelope('user', { t: 'text', text }, { time: this.nextTime() }),
    ];
  }

  endTurn(status: SessionTurnEndStatus = 'completed'): SessionEnvelope[] {
    const flushed = this.flush();
    if (!this.currentTurnId) {
      return flushed;
    }

    const turnId = this.currentTurnId;

    // A turn that ends with a tool still running (abort, error, shutdown) would
    // leave its card spinning on the phone forever: close each one as failed.
    const abandoned = [...this.toolCallToSessionCall.values()].map(call =>
      createEnvelope('agent', {
        t: 'tool-call-end',
        call,
        isError: true,
      }, { turn: turnId, time: this.nextTime() }));

    this.currentTurnId = null;
    this.toolCallToSessionCall.clear();

    return [
      ...flushed,
      ...abandoned,
      createEnvelope('agent', { t: 'turn-end', status }, { turn: turnId, time: this.nextTime() }),
    ];
  }

  mapTextDelta(delta: string): SessionEnvelope[] {
    if (!delta) {
      return [];
    }

    const opened = this.currentTurnId ? [] : this.startTurn();
    const flushed = this.pendingType !== 'output' ? this.flush() : [];
    this.pendingType = 'output';
    this.pendingText += delta;
    return [...opened, ...flushed];
  }

  mapThinkingDelta(delta: string): SessionEnvelope[] {
    if (!delta) {
      return [];
    }

    const opened = this.currentTurnId ? [] : this.startTurn();
    const flushed = this.pendingType !== 'thinking' ? this.flush() : [];
    this.pendingType = 'thinking';
    this.pendingText += delta;
    return [...opened, ...flushed];
  }

  /**
   * Calls made by another tool (pi sets `parentToolCallId`, e.g. a codemode script)
   * are not shown as cards of their own: the app only nests cards under a subagent
   * (`Task`) card, so they would appear as unrelated top-level rows while the parent
   * card is still running. The parent card shows the final result.
   */
  mapToolStart(toolCallId: string, toolName: string, args: unknown, parentToolCallId?: string): SessionEnvelope[] {
    if (parentToolCallId) {
      return [];
    }

    return this.withOpenTurn(() => {
      const flushed = this.flush();
      const call = this.ensureSessionCallId(toolCallId);

      return [
        ...flushed,
        createEnvelope('agent', {
          t: 'tool-call-start',
          call,
          name: toolName,
          title: buildToolTitle(toolName),
          description: buildToolDescription(toolName),
          args: normalizeToolArgs(args),
        }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    });
  }

  mapToolEnd(toolCallId: string, output: ToolEndOutput = {}): SessionEnvelope[] {
    if (output.parentToolCallId) {
      return [];
    }

    const flushed = this.flush();
    const call = this.toolCallToSessionCall.get(toolCallId);

    if (!call) {
      return flushed;
    }

    this.toolCallToSessionCall.delete(toolCallId);
    const result = serializeToolResult(output.result);

    return [
      ...flushed,
      createEnvelope('agent', {
        t: 'tool-call-end',
        call,
        ...(result !== undefined ? { result } : {}),
        ...(output.isError ? { isError: true } : {}),
      }, turnOptions(this.currentTurnId, this.nextTime())),
    ];
  }

  flush(): SessionEnvelope[] {
    if (!this.pendingText || !this.pendingType) {
      return [];
    }

    const text = this.pendingText.replace(/^\n+|\n+$/g, '');
    const type = this.pendingType;
    this.pendingText = '';
    this.pendingType = null;

    if (!text) {
      return [];
    }

    if (type === 'thinking') {
      return [
        createEnvelope('agent', { t: 'text', text, thinking: true }, turnOptions(this.currentTurnId, this.nextTime())),
      ];
    }

    return [
      createEnvelope('agent', { t: 'text', text }, turnOptions(this.currentTurnId, this.nextTime())),
    ];
  }
}
