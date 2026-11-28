# pi-happy

A [pi](https://pi.dev) coding agent extension that bidirectionally syncs any pi coding session with the [Happy](https://github.com/slopus/happy) mobile and web app. When installed, assistant text, tool calls, thinking blocks, and turn boundaries stream in real time to the Happy app. Users can send messages from their phone into the running pi session, browse files, run terminal commands, and search code — all from their mobile device.

All communication is **end-to-end encrypted** using the same encryption pipeline as the Happy CLI.

## Prerequisites

1. **Happy CLI installed and authenticated**

   ```bash
   # Install the Happy CLI (if not already installed)
   npm install -g happy-cli

   # Log in — this creates ~/.happy/access.key
   happy login
   ```

2. **Happy daemon running** (recommended, not strictly required)

   ```bash
   happy daemon start
   ```

   The daemon tracks active sessions and enables the mobile app's session list to show your pi sessions alongside Claude and Codex sessions. Without the daemon, sessions still appear in the app once they send their first message, but session lifecycle tracking (e.g. detecting when a session ends) is less reliable.

## Installation

From the repository root:

```bash
pnpm install
pi -e ./packages/pi-happy/extensions/index.ts
```

## What syncs

| Direction | Content | Details |
|-----------|---------|---------|
| **pi → phone** | Assistant text | Streams in real time as the model generates output |
| **pi → phone** | Thinking blocks | Extended thinking / chain-of-thought is rendered separately |
| **pi → phone** | Tool calls | Name, arguments, start/end boundaries |
| **pi → phone** | Turn boundaries | One turn per prompt (a pi run, `agent_start` to `agent_end`), ended as `completed`, `failed` or `cancelled` |
| **pi → phone** | Terminal prompts | Prompts typed in pi's terminal (also while the agent is running) appear in the app |
| **pi → phone** | Session lifecycle | Session creation, archival, and death signals |
| **pi → phone** | Models and thinking level | The selectable models (`--models` when set), the current model, and the thinking levels it supports sync to session metadata and follow `/model` and thinking-level changes |
| **pi → phone** | Token usage | Each assistant message's usage rides on one of its envelopes, so the app can show the context window meter |
| **phone → pi** | User messages | Follow-up messages when pi is idle; steering messages during streaming |
| **phone → pi** | Model and thinking level | The model (`meta.model`, a `provider/id` code) and level (`meta.effort`) chosen in the app are applied before the message is delivered, also while pi is streaming (pi uses them from its next request). An unavailable model is reported once in the terminal and the message still goes through |

## What the phone can do

Once a pi session is active and connected to Happy, the mobile app provides:

- **Send messages** — Type a message on your phone. If pi is idle, it triggers a new turn. If pi is actively streaming, the message is delivered as a steering instruction.
- **Browse files** — Navigate the file tree on your pi machine, read file contents, and write files — all through the app's file browser.
- **Run terminal commands** — Execute shell commands on your pi machine from the app's built-in terminal.
- **Search code** — Use ripgrep-powered code search across your project (requires `rg` to be installed on your machine).
- **Choose model and thinking level** — Pick one of pi's available models and its thinking level; the choice applies to the next message.
- **Kill / abort sessions** — Stop a running session (a running turn is aborted first, so pi exits at once) or abort the current turn from the app.

## Configuration

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `HAPPY_SERVER_URL` | `https://api.cluster-fluster.com` | Happy API server URL |
| `HAPPY_HOME_DIR` | `~/.happy` | Happy configuration directory (credentials, settings, daemon state) |
| `PI_HAPPY_DEBUG` | unset | Set to append debug logs to `$HAPPY_HOME_DIR/logs/pi-happy-<YYYY-MM-DD>.log`; silent otherwise. Nothing is ever written to the console, which pi's TUI owns |

Server URL precedence: `HAPPY_SERVER_URL`, then `serverUrl` in `$HAPPY_HOME_DIR/settings.json`, then the default.

### Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--no-happy` | `false` | Disable the Happy sync extension entirely. Pi runs normally without any Happy integration. |

### Example

```bash
# Use a custom server
HAPPY_SERVER_URL=https://my-server.example.com pi -e ./packages/pi-happy/extensions/index.ts

# Disable Happy sync for this session
pi -e ./packages/pi-happy/extensions/index.ts --no-happy
```

In print mode, put the prompt before the flags or write `--no-happy=true`: pi's argument parser treats an unknown flag before the prompt as taking a value, so `pi -p --no-happy "prompt"` swallows the prompt.

```bash
pi -p "prompt" --no-happy
pi -p --no-happy=true "prompt"
```

## Commands

The extension registers three slash commands inside pi:

| Command | Description |
|---------|-------------|
| `/happy-status` | Show auth state, server URL, session ID, connection state, message counts, and machine ID |
| `/happy-disconnect` | Gracefully close the Happy session without clearing credentials |
| `/happy-connect` | Re-establish the Happy connection after a disconnect |

## Status indicator

The extension shows a status line in pi's footer:

| Status | Meaning |
|--------|---------|
| 📱 Happy: Connected | Socket connected, session active |
| 📱 Happy: Reconnecting... | Socket reconnecting after a drop |
| 📱 Happy: Offline (reconnecting) | Started without server access; events are dropped while offline, background reconnection in progress |
| 📱 Happy: Disconnected | Socket closed, no reconnection in progress |
| 📱 Happy: Not logged in (run 'happy login') | No credentials found at `~/.happy/access.key` |

A session widget also shows the truncated session ID, connection uptime, and message counts.

## Offline behavior

The extension handles network unavailability gracefully:

- **Startup while offline:** If the Happy server is unreachable when pi starts, the extension creates an offline stub session. Events are silently dropped (no queue buildup), and background reconnection attempts begin with exponential backoff. Once the server becomes available, a real session is created and the status transitions to "Connected".
- **Mid-session disconnect:** If the socket drops during a session, Socket.IO's built-in reconnection takes over. The status shows "Reconnecting..." and automatically recovers. Cursor-based message polling resumes with the correct `after_seq` to avoid duplicates.
- **No credentials:** If `~/.happy/access.key` doesn't exist, the extension shows "Not logged in" and does nothing. Pi operates normally without any Happy overhead.

In all cases, **Happy failures never block pi's agent loop**. Every event handler is wrapped in try/catch with a failure counter. After 10 consecutive failures, a one-time warning notification appears.

## Session lifecycle

What happens to the Happy session follows pi's session event `reason`:

| Reason | Happy session |
|--------|---------------|
| startup | A new session is created |
| `/new`, `/resume`, `/fork` | The old session is archived (`lifecycleState: 'archived'`, `session-end`) and a new one is created; the daemon is notified (same-PID replacement) |
| reload | The session is kept; its tool, command and model metadata is refreshed (at most 4 s wait if the server is unreachable) |
| quit | An open turn is closed as `cancelled`, the session is archived and the client closed |

`/happy-disconnect` holds across reload, `/new`, `/resume` and `/fork` until `/happy-connect`.

## Session metadata

The extension populates all metadata fields that the Happy mobile app expects for correct rendering, project grouping, and machine identification:

| Field | Source |
|-------|--------|
| `path` | `ctx.cwd` — current working directory |
| `host` | `os.hostname()` |
| `version` | `pi-happy` package version |
| `os` | `os.platform()` |
| `machineId` | From `~/.happy/settings.json` |
| `homeDir` | `os.homedir()` |
| `happyHomeDir` | Resolved Happy config directory |
| `hostPid` | `process.pid` |
| `startedBy` / `startedFromDaemon` | `'daemon'` / `true` when pi was started with `HAPPY_STARTED_BY=daemon` (read once at startup and then removed from the environment, so a nested pi does not inherit it; /new keeps it), else `'terminal'` / `false` |
| `flavor` | `'pi'` |
| `lifecycleState` | `'running'` → `'archived'` on shutdown |
| `tools` | List of registered pi tool names |
| `slashCommands` | List of registered pi command names |
| `currentModelCode` | `provider/id` of the active model (updated on model switch) |
| `models` | `[{ code, value, providerName, contextWindow?, thinkingLevels, defaultThinkingLevel }]` from the available models (limited to `--models` when set, at most 200, current model always included) |
| `thoughtLevels` / `currentThoughtLevelCode` | Thinking levels the active model supports (`Off` … `Max`) and the active one; republished on model and thinking-level changes |

`operatingModes` and `reasoning` are not published. Token usage uses pi-ai's accounting, where `input` already excludes cached tokens for every provider, so `input_tokens` + cache read + cache write is the context size.

## Troubleshooting

### "Not logged in (run 'happy login')"

The extension couldn't find credentials at `~/.happy/access.key`. Run `happy login` in your terminal to authenticate with the Happy server, then restart pi.

### "Offline (reconnecting)"

The Happy server is unreachable. Check your network connection. The extension will automatically reconnect in the background. Events generated while offline are dropped — once the connection is restored, new events stream normally.

### Session not appearing in the app

1. Check that the Happy daemon is running: `happy daemon status`
2. If the daemon isn't running, start it: `happy daemon start`
3. Sessions still appear in the app without the daemon, but there may be a delay
4. Check `/happy-status` in pi for diagnostic information
5. Start pi with `PI_HAPPY_DEBUG=1` and read `$HAPPY_HOME_DIR/logs/pi-happy-<YYYY-MM-DD>.log` (default `~/.happy/logs/`) to see what the extension logs

### "Happy sync failing" warning

This appears after 10 consecutive event handler failures. This usually indicates a network issue or server problem. Check `/happy-status` for details. The warning appears at most once per session.

## Architecture

```
┌─────────┐     pi extension events     ┌──────────────┐
│   pi    │ ──────────────────────────→ │  Event Mapper │
│ (agent) │                             │ (PiSessionMap │
│         │ ←─── sendUserMessage() ──── │   per)        │
└─────────┘                             └──────┬───────┘
                                               │ SessionEnvelope[]
                                               ▼
                                    ┌────────────────────┐
                                    │ HappySessionClient  │
                                    │ • Session creation   │
                                    │ • Socket.IO          │
                                    │ • Encrypted messaging │
                                    │ • Keepalive           │
                                    │ • RPC handlers        │
                                    └───────┬────────────┘
                                            │ encrypted
                                            ▼
                                    ┌────────────────┐
                                    │  Happy Server   │
                                    │  (Socket.IO +   │
                                    │   HTTP API)     │
                                    └───────┬────────┘
                                            │
                                            ▼
                                    ┌────────────────┐
                                    │  Happy Mobile   │
                                    │  App            │
                                    └────────────────┘
```

### Key modules

| Module | Purpose |
|--------|---------|
| `extensions/index.ts` | Extension entry point — registers events, commands, flags |
| `extensions/event-mapper.ts` | Maps pi events to Happy `SessionEnvelope` format |
| `extensions/happy-session-client.ts` | Session lifecycle, Socket.IO, encrypted messaging |
| `extensions/offline-stub.ts` | Offline session stub with background reconnection |
| `extensions/credentials.ts` | Credential loading (legacy + dataKey formats) |
| `extensions/config.ts` | Configuration resolution from env vars |
| `extensions/settings.ts` | Machine settings from `~/.happy/settings.json` |
| `extensions/session-lifecycle.ts` | Session metadata, daemon notification, keepalive |
| `extensions/inbound-messages.ts` | Inbound message bridge (phone → pi) |
| `extensions/metadata-sync.ts` | Tool/command/model metadata sync |
| `extensions/ui.ts` | Status line, widget, and notification management |
| `extensions/commands/` | `/happy-status`, `/happy-disconnect`, `/happy-connect` |
| `vendor/` | Vendored utilities from `happy-cli` (RPC handlers, common handlers, etc.) |

### Dependencies

- **`happy-agent`** (workspace) — Encryption primitives, credential derivation
- **`@slopus/happy-wire`** (workspace) — Session protocol types, envelope creation, message schemas
- **`socket.io-client`** — Real-time communication with Happy server
- **`axios`** — HTTP API calls (session creation, message batching)
- **`tweetnacl`** — Cryptographic operations
- **`@paralleldrive/cuid2`** — ID generation for turns, tool calls
- **`zod`** — Runtime schema validation for credentials and settings

## Development

### Run tests

```bash
# All tests (unit + integration)
pnpm --filter pi-happy run test

# Type checking
pnpm --filter pi-happy run typecheck
```

### Test structure

- `extensions/__tests__/` — Unit tests for each module
- `vendor/__tests__/` and `vendor/*.test.ts` — Vendored utility tests
- `tests/integration/` — End-to-end integration tests with a mock Happy server
- `tests/mock-happy-server.ts` — Socket.IO + HTTP mock server for integration testing

### Vendored code

Some utilities are vendored from `happy-cli` because they aren't yet available as a shared package. See [`vendor/VENDORED_FROM.md`](vendor/VENDORED_FROM.md) for the full source mapping, adaptations made, and the follow-up plan to extract them into `happy-sdk`.

## Out of scope (for MVP)

- **Authentication flow** — No QR code login or `/happy-login` command. Authenticate with `happy login` before starting pi.
- **Remote session spawning** — Starting pi sessions from the mobile app (requires app changes).
- **Remote session resume** — Resuming pi sessions from the app.
- **Push notifications** — `happy_notify` tool (requires server changes).
- **Permission bridge** — Pi has no permission system yet.
- **External npm distribution** — Monorepo-internal for now.

## License

See repository root for license information.
