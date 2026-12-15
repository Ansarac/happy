# pi-happy

A [pi](https://pi.dev) coding agent extension that bidirectionally syncs any pi coding session with the [Happy](https://github.com/slopus/happy) mobile and web app. Once switched on, assistant text, tool calls, thinking blocks, and turn boundaries stream in real time to the Happy app. Users can send messages from their phone into the running pi session, browse files, run terminal commands, and search code — all from their mobile device.

All communication is **end-to-end encrypted** using the same encryption pipeline as the Happy CLI.

pi-happy is **opt-in**: installed globally it loads in every pi session but stays dormant (no connection, no Happy session, no network, no footer status or widget, no notifications) until you switch it on with `--happy`, `PI_HAPPY=1` or `/happy-connect`. See [Installation](#installation).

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

   The daemon also starts pi sessions from the app: it runs `pi --happy --approve` in a tmux session named `happy` (tmux is required; on Windows it opens a console window titled `pi (Happy)` instead), with the model and thinking level picked in the app. `--approve` trusts the folder's project resources for that process, since nobody is there to answer pi's trust prompt. A pi that does not report to Happy within 15 seconds is stopped, and the app shows what its window last displayed. It checks with `pi list` that pi-happy is installed and otherwise tells you to run the install command below.

## Installation

```bash
pi install git:github.com/Ansarac/pi-happy
```

The package is a single bundled file with no dependencies, published from the monorepo's `packages/pi-happy` to [Ansarac/pi-happy](https://github.com/Ansarac/pi-happy) by CI on every change to `main`. It is a global install (`~/.pi/agent/settings.json`); add `-l` for a project-only install.

Update it with:

```bash
pi update --extensions
```

### Starting it

Installed, pi-happy does nothing until you opt in, per session:

| How | Effect |
|-----|--------|
| `pi --happy` | Connect this pi process, including its `/new`, `/resume`, `/fork` sessions |
| `PI_HAPPY=1 pi` | Same. Read once at startup, then removed from the environment so a pi started from a tool does not inherit it |
| `/happy-connect` in a running pi | Connect the current session; stays connected across `/new`, `/resume`, `/fork` and reload |
| `/happy-disconnect` | Dormant again until the next `/happy-connect` |
| `pi --no-happy` | Forced off, wins over `--happy` and `PI_HAPPY=1` |

To have every pi session connect, make an alias (`alias pi='pi --happy'`) or export `PI_HAPPY=1` in your shell profile.

Sessions started from the Happy app by the daemon (`happy daemon start`) run `pi --happy` for you.

### Development

In the monorepo, load the source instead of the installed package:

```bash
pnpm install
pi -e ./packages/pi-happy/extensions/index.ts --happy
```

For daemon-started sessions, set `piExtensionPath` in `~/.happy/settings.json` to the absolute path of `packages/pi-happy/extensions/index.ts`; the daemon then starts `pi --happy -e <path>`.

Do not install the package globally **and** load it with `-e` or `piExtensionPath`: pi loads both copies, so every event is handled twice. Remove one (`pi remove git:github.com/Ansarac/pi-happy`) while developing.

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
| **phone → pi** | Photos and files | Images go inline as `ImageContent` when the active model supports `image` input; other files (and images on text-only models) are saved under `.happy/attachments/` in the session's `cwd` and referenced in the prompt |
| **phone → pi** | Model and thinking level | The model (`meta.model`, a `provider/id` code) and level (`meta.effort`) chosen in the app are applied before the message is delivered, also while pi is streaming (pi uses them from its next request). An unavailable model is reported once in the terminal and the message still goes through |

## What the phone can do

Once a pi session is active and connected to Happy, the mobile app provides:

- **Send messages** — Type a message on your phone. If pi is idle, it triggers a new turn. If pi is actively streaming, the message is delivered as a steering instruction.
- **Browse files** — Navigate the file tree on your pi machine, read file contents, and write files — all through the app's file browser.
- **Run terminal commands** — Execute shell commands on your pi machine from the app's built-in terminal.
- **Search code** — Use ripgrep-powered code search across your project (requires `rg` to be installed on your machine).
- **Choose model and thinking level** — Pick one of pi's available models and its thinking level; the choice applies to the next message.
- **Kill / abort sessions** — Stop a running session (a running turn is aborted first, so pi exits at once) or abort the current turn from the app.

## Dictation from the phone

The mic button in the app's composer of a pi session records a clip, and pi-happy transcribes it on the computer pi runs on with Gemini on Databricks (native `generateContent` with the audio inline; the main model, then the fallback once on an error, within 27 s in all: the server drops an RPC after 30 s). The text lands at the cursor in the app to be edited and sent. The clip travels as a session RPC (`transcribe`), end-to-end sealed with the session key: the Happy server sees only ciphertext and holds no secret. From the computer it goes to Databricks over HTTPS (through `https_proxy` when set). Nothing is stored, and nothing is sent before pi-happy is switched on.

The request is `{ audio: <base64>, mimeType }` with `audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg` or `audio/wav`, at most 3 MB decoded. The answer is `{ success: true, text, model, note? }` (an empty `text` means no speech) or `{ success: false, error }`; errors are short and never contain the token or the audio. An older pi-happy without the handler makes the app say to update it.

Environment variables, read when a clip arrives:

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABRICKS_TOKEN` | unset | The key. Unset: the key pi holds for its `databricks` provider (from `auth.json` or a `!command` too, so it need not be exported). With neither, the app is told `No Databricks key on the computer (DATABRICKS_TOKEN or pi's databricks provider)` |
| `DATABRICKS_GEMINI_BASE` | the Databricks AI gateway for Gemini | Base URL of the Gemini API |
| `DATABRICKS_STT_MODEL` | `model_service.models.1adp-gemini-4-carbon` | Model tried first |
| `DATABRICKS_STT_FALLBACK_MODEL` | `model_service.models.1adp-gemini-4-hydrogen` | Model tried once if the first fails; `""` for none |
| `DATABRICKS_STT_THINKING` | `low` | Gemini thinking level; `""` to send none |

## Configuration

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `HAPPY_SERVER_URL` | `https://api.cluster-fluster.com` | Happy API server URL |
| `HAPPY_HOME_DIR` | `~/.happy` | Happy configuration directory (credentials, settings, daemon state) |
| `PI_HAPPY` | unset | `1` or `true` switches pi-happy on for this pi process (see [Starting it](#starting-it)). Read once, then deleted from the environment |
| `PI_HAPPY_DEBUG` | unset | Set to append debug logs to `$HAPPY_HOME_DIR/logs/pi-happy-<YYYY-MM-DD>.log`; silent otherwise. Nothing is ever written to the console, which pi's TUI owns |

| `HAPPY_PI_LOG_DIR` | unset | Directory for the debug log instead of `$HAPPY_HOME_DIR/logs` (for a pi whose happy home is hidden) |
| `HAPPY_SESSION_TICKET`, `HAPPY_DAEMON_PORT` | set by the daemon | Ticket mode, below. The ticket is read once and deleted from the environment before anything else runs |

Server URL precedence: `HAPPY_SERVER_URL`, then `serverUrl` in `$HAPPY_HOME_DIR/settings.json`, then the default.

### Ticket mode (sandboxed pi)

The daemon starts a pi session from the app with a single-use `HAPPY_SESSION_TICKET` and the daemon's loopback control port `HAPPY_DAEMON_PORT`, and may hide `~/.happy` from that pi. With a ticket, pi-happy reads **nothing** under the happy home directory: it posts the ticket to `http://127.0.0.1:$HAPPY_DAEMON_PORT/session-ticket` and gets the credentials, the server URL, the machine id and a report token back; the session is then reported to `/session-started` with the header `x-happy-report-token`. If the exchange fails, pi-happy says so in the footer and in a notification and does not fall back to the files (start a new session from the app). Without a ticket (`pi --happy` in a terminal) the files are read as before, and `/session-started` carries `Authorization: Bearer <controlToken>` from `daemon.control.json` (older daemons: `daemon.state.json`).

### Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--happy` | `false` | Switch pi-happy on for this pi process. Without it (or `PI_HAPPY=1`, or `/happy-connect`) pi-happy is dormant. |
| `--no-happy` | `false` | Force pi-happy off, even with `--happy` or `PI_HAPPY=1`; `/happy-connect` then refuses. Pi runs normally without any Happy integration. |

### Example

```bash
# Sync this session with a custom server
HAPPY_SERVER_URL=https://my-server.example.com pi --happy

# Make sure this session never syncs (e.g. when PI_HAPPY=1 is exported in your profile)
pi --no-happy
```

In print mode, put the prompt before the flags or write `--no-happy=true`: pi's argument parser treats an unknown flag before the prompt as taking a value, so `pi -p --no-happy "prompt"` swallows the prompt.

```bash
pi -p "prompt" --no-happy
pi -p --no-happy=true "prompt"
```

## Commands

The extension registers three slash commands inside pi, dormant or not:

| Command | Description |
|---------|-------------|
| `/happy-status` | Show auth state, server URL, session ID, connection state, message counts, and machine ID. When dormant: `Happy is dormant: start with --happy or run /happy-connect` |
| `/happy-disconnect` | Gracefully close the Happy session without clearing credentials, and go dormant again: `/new`, `/resume`, `/fork` and reload do not reconnect |
| `/happy-connect` | Switch pi-happy on and connect the current session (from dormant, or after a disconnect) |

## Status indicator

While dormant, nothing is shown. Once switched on, the extension shows a status line in pi's footer:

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
| `gitRepoPath` | The main checkout when `path` is in a linked git worktree (`git rev-parse --git-common-dir`); left out otherwise. The app groups the session under it |
| `host` | `os.hostname()` |
| `version` | `pi-happy` package version |
| `os` | `os.platform()` |
| `machineId` | From `~/.happy/settings.json` |
| `homeDir` | `os.homedir()` |
| `happyHomeDir` | Resolved Happy config directory |
| `hostPid` | `process.pid`; in ticket mode the pid the daemon tracks for the spawn (from the `/session-ticket` answer), since a sandboxed pi sees only its in-namespace pid |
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

### Nothing happens

pi-happy is dormant unless started with `--happy`, `PI_HAPPY=1` or `/happy-connect`. Run `/happy-status`: it says `dormant` when it was never switched on. Check that `pi list` shows `pi-happy`, and that you did not pass `--no-happy`.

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
| `extensions/index.ts` | Entry point: flags, commands, event handlers, the process-wide runtime, opt-in |
| `extensions/event-mapper.ts` | Maps pi events to Happy `SessionEnvelope`s, usage included |
| `extensions/transcribe.ts` | Phone dictation: validates the clip and transcribes it with Gemini on Databricks (RPC `transcribe`) |
| `extensions/happy-session-client.ts` | Session creation, Socket.IO, encrypted messaging, keepalive, RPC registration |
| `extensions/offline-stub.ts` | Offline session stub with background reconnection |
| `extensions/inbound-messages.ts` | Phone → pi: model and thinking level, then the text (idle: new turn; streaming: steer) |
| `extensions/metadata-sync.ts` | Tools, commands, model catalog and thinking level into session metadata |
| `extensions/model-info.ts` | Model catalog entries and supported thinking levels |
| `extensions/session-lifecycle.ts` | Session metadata, daemon notification, keepalive |
| `extensions/session-shutdown.ts` | Bounded archive / session-end / flush, and kill |
| `extensions/session-ticket.ts` | Ticket mode: claims the ticket from the environment and trades it for credentials at the daemon |
| `extensions/connection.ts` | Where a session's config, credentials and settings come from: the ticket, or the files |
| `extensions/credentials.ts` | Credential loading (legacy `{token, secret}` and dataKey `{token, encryption}`) |
| `extensions/config.ts` | Server URL (`HAPPY_SERVER_URL` > `settings.json` `serverUrl` > default) and `HAPPY_HOME_DIR` |
| `extensions/settings.ts` | `machineId` from `settings.json` |
| `extensions/ui.ts` | Footer status, widget and notifications |
| `extensions/commands/` | `/happy-status`, `/happy-connect`, `/happy-disconnect` |
| `vendor/` | Utilities vendored from `happy-cli` (RPC handlers, path security, locks, proxy agent, logger) |

### Patterns

- `PiSessionMapper` accumulates text deltas and flushes on a switch between
  thinking and output, and before tool calls (as `happy-cli`'s ACP mapper does).
- `HappySessionClient` coalesces sends and receives with `InvalidateSync`.
- Metadata updates use `AsyncLock` plus backoff with version-conflict retries,
  as `happy-cli`'s `ApiSessionClient` does, within a time budget.

### Dependencies

Bundled into one file for installation (`pnpm --filter pi-happy run bundle`):
`@slopus/happy-wire` and `happy-agent` (workspace: protocol and encryption),
`socket.io-client`, `axios`, `https-proxy-agent` and `proxy-from-env` (the
socket honours `http(s)_proxy`), `zod`, `@paralleldrive/cuid2`. pi itself
(`@earendil-works/pi-coding-agent`) is a peer dependency.

## Development

### Run tests

```bash
# All tests (unit + integration)
pnpm --filter pi-happy run test

# Type checking
pnpm --filter pi-happy run typecheck

# Build the installable package into packages/pi-happy/dist/package/
pnpm --filter pi-happy run bundle

# Smoke test the built package (in-process fake pi API, then real pi in RPC mode)
pnpm --filter pi-happy run smoke
```

The bundle inlines every dependency; the build fails if `index.js` imports anything but `node:` builtins and pi's host-provided packages. `smoke` needs `pi` on `PATH` for its second half (`--require-pi` makes that mandatory). CI (`.github/workflows/pi-happy-package.yml`) runs these and pushes `dist/package/` to Ansarac/pi-happy.

### Test structure

- `extensions/__tests__/` — Unit tests for each module
- `vendor/__tests__/` and `vendor/*.test.ts` — Vendored utility tests
- `tests/integration/` — End-to-end integration tests with a mock Happy server
- `tests/mock-happy-server.ts` — Socket.IO + HTTP mock server for integration testing

### Vendored code

Some utilities are vendored from `happy-cli` because they aren't yet available as a shared package. See [`vendor/VENDORED_FROM.md`](vendor/VENDORED_FROM.md) for the full source mapping, adaptations made, and the follow-up plan to extract them into `happy-sdk`.

## Out of scope (for MVP)

- **Authentication flow** — No QR code login or `/happy-login` command. Authenticate with `happy login` before starting pi.
- **Remote session resume** — Resuming pi sessions from the app.
- **Push notifications** — `happy_notify` tool (requires server changes).
- **Permission bridge** — Pi has no permission system yet.
- **npm distribution** — Installed from git (`pi install git:github.com/Ansarac/pi-happy`), not published to npm.

## License

See repository root for license information.
