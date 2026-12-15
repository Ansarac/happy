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
  /** The daemon's state file: daemon.control.json (port and controlToken). */
  daemonStateFile: string;
  /** Older daemons' tokenless daemon.state.json, read when daemonStateFile is absent or unusable. */
  legacyDaemonStateFile?: string;
  /**
   * Set in ticket mode (see session-ticket.ts): where and how to report to the
   * daemon without reading the daemon state files.
   */
  ticket?: { daemonPort: number; reportToken: string; hostPid?: number };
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

/** pi thinking levels (pi-agent-core `ThinkingLevel`); kept as a string for older/newer pi. */
export type PiHappyThinkingLevel = string;

/** pi user-message content blocks (`@earendil-works/pi-ai` `TextContent | ImageContent`). */
export type PiHappyTextContent = { type: 'text'; text: string };
export type PiHappyImageContent = { type: 'image'; data: string; mimeType: string };
export type PiHappyUserContent = string | Array<PiHappyTextContent | PiHappyImageContent>;

/**
 * The parts of a pi `Model` this extension reads. Everything except `name` is
 * optional so minimal test doubles and older pi versions still type-check; the
 * model catalogue skips entries without `provider` and `id`.
 */
export interface PiHappyModelLike {
  name: string;
  id?: string;
  provider?: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** Modalities the model accepts (`['text', 'image']` on vision models); absent in minimal test doubles. */
  input?: readonly string[];
  /** pi `ThinkingLevelMap`: level -> provider value, `null` marks a level unsupported. */
  thinkingLevelMap?: Partial<Record<string, unknown>>;
}

export interface PiHappyModelRegistryLike {
  getAvailable(): readonly PiHappyModelLike[];
  /** A provider's resolved API key (auth.json, `!command`, environment); undefined when it has none. */
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
}

export interface PiHappyScopedModelLike {
  model: PiHappyModelLike;
}

export interface PiHappyExtensionContext {
  hasUI: boolean;
  ui: PiHappyUiLike;
  cwd: string;
  model?: PiHappyModelLike;
  /** Models with configured auth; the phone's model picker is built from it. */
  modelRegistry?: PiHappyModelRegistryLike;
  /** The `--models` set; empty or absent means every available model is usable. */
  scopedModels?: readonly PiHappyScopedModelLike[];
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

/** pi `before_agent_start`: a handler may return `{ systemPrompt }` to replace the prompt for this run. */
export interface PiHappyBeforeAgentStartEvent {
  type?: 'before_agent_start';
  /** The system prompt as chained so far (earlier handlers' changes included). */
  systemPrompt?: string;
}

export interface PiHappyBeforeAgentStartResult {
  systemPrompt?: string;
}

export interface PiHappyAgentEndEvent {
  type?: 'agent_end';
  /** Messages the run produced (pi `AgentEndEvent.messages`). */
  messages?: unknown[];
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
  previousModel?: PiHappyModelLike;
  source?: 'set' | 'cycle' | 'restore';
}

export interface PiHappyThinkingLevelSelectEvent {
  type?: 'thinking_level_select';
  level: PiHappyThinkingLevel;
  previousLevel?: PiHappyThinkingLevel;
}

/** pi `message_end`: the finished message (user, assistant or toolResult). */
export interface PiHappyMessageEndEvent {
  type?: 'message_end';
  message?: unknown;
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
  before_agent_start: PiHappyBeforeAgentStartEvent;
  agent_start: PiHappyAgentStartEvent;
  agent_end: PiHappyAgentEndEvent;
  message_update: PiHappyMessageUpdateEvent;
  tool_execution_start: PiHappyToolExecutionStartEvent;
  tool_execution_end: PiHappyToolExecutionEndEvent;
  model_select: PiHappyModelSelectEvent;
  thinking_level_select: PiHappyThinkingLevelSelectEvent;
  message_end: PiHappyMessageEndEvent;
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
    handler: (event: PiHappyEventMap[K], ctx: PiHappyExtensionContext) => void | PiHappyBeforeAgentStartResult | Promise<void | PiHappyBeforeAgentStartResult>,
  ): void;
  sendUserMessage(content: PiHappyUserContent, options?: { deliverAs?: 'steer' | 'followUp' }): void;
  getAllTools(): PiHappyToolInfo[];
  getCommands(): PiHappyCommandInfo[];
  registerFlag(name: string, options: PiHappyFlagOptions): void;
  getFlag(name: string): unknown;
  registerCommand(name: string, options: PiHappyCommandOptions): void;
  /** Resolves false when the model's provider has no configured auth. */
  setModel?(model: PiHappyModelLike): Promise<boolean>;
  getThinkingLevel?(): PiHappyThinkingLevel;
  /** pi clamps the level to what the current model supports. */
  setThinkingLevel?(level: PiHappyThinkingLevel): void;
}
