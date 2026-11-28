export enum ConnectionState {
  Disconnected = 'disconnected',
  Connecting = 'connecting',
  Connected = 'connected',
  Offline = 'offline',
}

export interface PiHappyConfig {
  serverUrl: string;
  happyHomeDir: string;
  privateKeyFile: string;
  settingsFile: string;
  daemonStateFile: string;
}

export interface PiHappyThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface PiHappyUiLike {
  setStatus?: (key: string, value: string | undefined) => void;
  setWidget?: (key: string, lines: string[] | undefined) => void;
  notify?: (message: string, level: 'info' | 'warning' | 'error') => void;
  theme?: PiHappyThemeLike;
}

export interface PiHappyModelLike {
  name: string;
}

export interface PiHappyExtensionContext {
  hasUI: boolean;
  ui: PiHappyUiLike;
  cwd: string;
  model?: PiHappyModelLike;
  isIdle(): boolean;
  abort(): void;
  shutdown(): void;
}

/** Why pi started a session (pi >= 1.0 `SessionStartEvent.reason`). */
export type PiHappySessionStartReason = 'startup' | 'reload' | 'new' | 'resume' | 'fork';

/** Why pi shut a session down (pi >= 1.0 `SessionShutdownEvent.reason`). */
export type PiHappySessionShutdownReason = 'quit' | 'reload' | 'new' | 'resume' | 'fork';

export interface PiHappySessionStartEvent {
  type?: 'session_start';
  reason: PiHappySessionStartReason;
  previousSessionFile?: string;
}

export interface PiHappySessionShutdownEvent {
  type?: 'session_shutdown';
  reason: PiHappySessionShutdownReason;
  targetSessionFile?: string;
}

export interface PiHappyInputEvent {
  type?: 'input';
  text: string;
  images?: unknown[];
  /** `interactive` is the terminal; `sendUserMessage` from an extension is `extension`. */
  source: 'interactive' | 'rpc' | 'extension';
  streamingBehavior?: 'steer' | 'followUp';
}

export interface PiHappyAgentStartEvent {
  type?: 'agent_start';
}

export interface PiHappyAgentEndEvent {
  type?: 'agent_end';
}

export interface PiHappyTurnStartEvent {
  type?: 'turn_start';
  turnIndex?: number;
  timestamp?: number;
}

export interface PiHappyTurnEndEvent {
  type?: 'turn_end';
  turnIndex?: number;
  message: unknown;
  toolResults: unknown[];
}

export type PiHappyAssistantMessageEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: string; [key: string]: unknown };

export interface PiHappyMessageUpdateEvent {
  type?: 'message_update';
  message?: unknown;
  assistantMessageEvent: PiHappyAssistantMessageEvent;
}

export interface PiHappyToolExecutionStartEvent {
  type?: 'tool_execution_start';
  toolCallId: string;
  toolName: string;
  args: unknown;
  /** Set when another tool (for example a codemode script) made this call. */
  parentToolCallId?: string;
}

export interface PiHappyToolExecutionEndEvent {
  type?: 'tool_execution_end';
  toolCallId: string;
  toolName?: string;
  result?: unknown;
  isError?: boolean;
  parentToolCallId?: string;
}

export interface PiHappyModelSelectEvent {
  type?: 'model_select';
  model: PiHappyModelLike;
}

export interface PiHappyToolInfo {
  name: string;
}

export interface PiHappyCommandInfo {
  name: string;
}

export interface PiHappyEventMap {
  session_start: PiHappySessionStartEvent;
  session_shutdown: PiHappySessionShutdownEvent;
  input: PiHappyInputEvent;
  agent_start: PiHappyAgentStartEvent;
  agent_end: PiHappyAgentEndEvent;
  turn_start: PiHappyTurnStartEvent;
  turn_end: PiHappyTurnEndEvent;
  message_update: PiHappyMessageUpdateEvent;
  tool_execution_start: PiHappyToolExecutionStartEvent;
  tool_execution_end: PiHappyToolExecutionEndEvent;
  model_select: PiHappyModelSelectEvent;
}

export type PiHappyFlagOptions =
  | { type: 'boolean'; description: string; default?: boolean }
  | { type: 'string'; description: string; default?: string };

export interface PiHappyCommandOptions {
  description: string;
  handler: (args: string, ctx: PiHappyExtensionContext) => Promise<void>;
}

/**
 * Live access to the current pi API and context. pi invalidates both after
 * /new, /resume, /fork and reload; anything that outlives one session (RPC
 * handlers, the inbound bridge) must resolve them through this at call time
 * instead of capturing them.
 */
export interface PiHappyLiveRefs {
  /** False between a session_shutdown and the next session_start (no live pi or ctx). */
  isLive(): boolean;
  getPi(): PiExtensionApiLike;
  getCtx(): PiHappyExtensionContext;
}

export interface PiExtensionApiLike {
  on<K extends keyof PiHappyEventMap>(
    eventName: K,
    handler: (event: PiHappyEventMap[K], ctx: PiHappyExtensionContext) => void | Promise<void>,
  ): void;
  sendUserMessage(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): void;
  getAllTools(): PiHappyToolInfo[];
  getCommands(): PiHappyCommandInfo[];
  registerFlag(name: string, options: PiHappyFlagOptions): void;
  getFlag(name: string): unknown;
  registerCommand(name: string, options: PiHappyCommandOptions): void;
}
