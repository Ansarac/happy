# pi-happy: pi sessions in the Happy app

## Goal

Use the Happy app (this fork's builds, Android first) to follow and steer a
**live, interactive pi session** running in a terminal, through this fork's own
Happy server, with the same end-to-end encryption as the Happy CLI. Terminal and
phone share one session: what is typed in either place shows in both.

## Why this route

Evaluated 2026-11-28 (pi 1.7.0) against the alternatives:

| Option | Why not |
|---|---|
| Happier (happier-dev/happier) on this server | Its CLI needs routes this server lacks (`/v1/features`, `/v2/changes`, `/v1/account/encryption`, `/v2/sessions/:id/pending/*`, `.../messages/by-local-id/*`). It degrades on some 404s, but its compatibility policy covers only its own relays. A second relay means a second app and account. |
| Paseo, Happier, HAPI | All drive pi as a child process (`pi --mode rpc`); the terminal TUI is not the session. |
| pi-mobile, remote-pi, pirc, ... | No Happy app; most have no E2E with a self-hosted relay. |
| `happy` wrapping pi like Claude | Happy's Claude path tails Claude's transcript and swaps a local/remote loop. pi already exposes everything through its extension API; wrapping would duplicate the TUI. |

Upstream already started this: slopus/happy PR #918 (`ex3ndr/pi-plugin-system`,
branched from upstream 2026-03-24, unmerged). One user ran it against a
self-hosted server and reported one bug and its fix (PR comments). This plan
ports that work onto this fork and pi 1.x.

## Architecture

```
 terminal                                     phone
┌──────────────────────────────┐            ┌──────────────┐
│ pi (interactive TUI)          │            │ Happy app    │
│  └─ pi-happy extension        │            │ (fork build) │
│      ├─ EventMapper           │            └──────▲───────┘
│      │   pi events → SessionEnvelope[]            │ E2E
│      ├─ HappySessionClient    │  encrypted  ┌─────┴────────┐
│      │   HTTP + Socket.IO  ───┼────────────►│ Happy server │
│      ├─ InboundBridge         │◄────────────┤ (this fork)  │
│      │   user msg → pi.sendUserMessage      └──────────────┘
│      ├─ RPC handlers (files, bash, rg, abort)
│      └─ SessionLifecycle ──── local webhook ──► happy daemon (optional)
└──────────────────────────────┘
```

The extension is a **session client only**. It does not log in, spawn
processes or own a machine identity: it reads `~/.happy/access.key` and
`~/.happy/settings.json` written by `happy auth login` / the daemon, so the pi
session appears under the same account and machine as Claude sessions.

### Components (from PR #918, `packages/pi-happy/`)

| Module | Role |
|---|---|
| `extensions/index.ts` | Entry: flag `--no-happy`, commands `/happy-status`, `/happy-connect`, `/happy-disconnect`, event wiring through `registerSafeHandler` (try/catch, failure counter, never blocks the agent loop). |
| `extensions/event-mapper.ts` | Stateful pi → `SessionEnvelope` mapping (`@slopus/happy-wire` session protocol): text and thinking deltas, tool start/end, turn start/end with status. |
| `extensions/happy-session-client.ts` | Creates the session (encrypted metadata and data key), Socket.IO connection, batched encrypted message send, cursor polling with `after_seq`, keepalive, RPC registration. |
| `extensions/offline-stub.ts` | Starts offline, drops events, reconnects with backoff, then creates the real session. |
| `extensions/inbound-messages.ts` | Phone messages → `pi.sendUserMessage()`; `deliverAs: "steer"` while streaming, a new turn when idle. |
| `extensions/session-lifecycle.ts` | Metadata (`flavor: 'pi'`, `hostPid`, `path`, `machineId`, ...), daemon notification, archive on shutdown. |
| `extensions/metadata-sync.ts` | Tools, commands, current model into metadata. |
| `extensions/credentials*.ts`, `config.ts`, `settings.ts` | Legacy and dataKey credentials, `HAPPY_SERVER_URL`, `HAPPY_HOME_DIR`. |
| `extensions/ui.ts` | Footer status and widget. |
| `vendor/` | Copied from `happy-cli`: RPC handler manager, common handlers (read/write file, list dir, bash, ripgrep), path security, locks. |

### Data flow

- **pi → phone**: `message_update` (text/thinking deltas), `tool_execution_*`,
  `turn_*`, `agent_*`, `model_select` → envelopes → encrypted → server → app.
- **terminal input → phone**: `message_start` with `role: 'user'` → user
  message envelope (missing in PR #918; see Port deltas).
- **phone → pi**: server update → decrypt → `UserMessageSchema` →
  `pi.sendUserMessage(text, { deliverAs })`. The echo of that message through
  `message_start` must not be forwarded back (suppression flag).
- **phone → machine**: RPC (files, bash, search, abort/kill) with the same
  handlers and path checks as `happy-cli`. Same trust as a Claude session
  today: a paired account is a shell on the machine.

### Session lifecycle on pi 1.x

pi 1.7 removed `session_switch`. One pi process can host several pi sessions
over its life (`/new`, `/resume`, `/fork`):

| pi event | Happy action |
|---|---|
| `session_start` `reason: startup` | create Happy session |
| `session_start` `reason: new / resume / fork` | archive current Happy session, create a new one (same PID; daemon replaces its tracking) |
| `session_start` `reason: reload` | keep the Happy session (extension reload) |
| `session_shutdown` `reason: quit` | archive, `session-end`, close socket |
| `session_shutdown` other reasons | ignore; the following `session_start` handles it |

Resuming the *same* Happy session after `/resume` (one Happy session per pi
session file) is a later improvement: store the Happy session id in the pi
session via `pi.appendEntry` and reuse it.

### Daemon

PR #918 moves the daemon's session webhook into
`happy-cli/src/daemon/sessionTracking.ts` and accepts a new session id for an
already tracked PID (externally started). This fork's `daemon/run.ts` has 25
commits since the PR's base, and its webhook also carries `encryption`, so the
change is re-applied by hand, not cherry-picked. The daemon stays optional.

### Packaging

Source stays in `packages/pi-happy`. `pnpm --filter pi-happy run bundle` builds
one ESM file with every dependency inlined (pi's own package is a peer), and
`.github/workflows/pi-happy-package.yml` tests, bundles, smoke-tests it in real
pi, and pushes it to the split repository `Ansarac/pi-happy` (deploy key in the
secret `PI_HAPPY_DEPLOY_KEY`, tag `v<version>` per new version, never forced).
pi's git sources take a whole repository, not a subdirectory, hence the split.

- install: `pi install git:github.com/Ansarac/pi-happy`; update with
  `pi update --extensions`;
- it loads in every pi session but stays dormant until `pi --happy`,
  `PI_HAPPY=1` or `/happy-connect`;
- development: `pi -e ./packages/pi-happy/extensions/index.ts --happy`.

### Started from the app

The daemon runs `exec pi --happy --approve [--model …] [--thinking …]` in the tmux
session `happy` (pi is a TUI; without tmux it refuses) and refuses when
`pi list` lacks pi-happy. `--approve` because nobody answers pi's project-trust
prompt in that window, and it comes before `session_start`. A pi that has not
reported within 15 s is stopped (its window killed) and the app gets the
window's last lines. On Windows, which has no tmux, it opens pi in a
console window titled `pi (Happy)` instead (`happy-cli/src/daemon/piConsole.ts`):
`start` yields no pid, so the daemon adopts the pid of the first webhook from a
daemon-started pi (`startedBy: 'daemon'`) whose path is the requested folder. A daemon-spawned pi may replace its tracked session on
`/new` only when the daemon spawned it as pi (`spawnedAgent`) and the machineId
matches. pi needs its provider keys in the daemon's environment: the systemd
unit reads them through a drop-in `EnvironmentFile`, whose file must hold plain
`KEY=VALUE` lines (systemd skips lines starting with `export`).

The native Android client (on `main`, released as `android-vX.Y.Z` by
`.github/workflows/fork-android-release.yml`) offers Pi when the machine reports
`cliAvailability.pi`, lists the session's own models and thinking levels, and
keeps Settings > Agents > Pi defaults.

## Port deltas against PR #918

1. **Package manager**: this fork uses pnpm. Add `packages/pi-happy` to
   `pnpm-workspace.yaml`; replace `yarn --cwd` scripts; drop the `yarn.lock`
   change and the PR's `sprints/` log.
2. **pi 1.x names**: peer dependencies `@mariozechner/pi-coding-agent`,
   `@mariozechner/pi-tui`, `@sinclair/typebox` → `@earendil-works/pi-coding-agent`,
   `@earendil-works/pi-tui`, `typebox`. Re-check every used type against
   pi 1.7 `dist/core/extensions/types.d.ts`.
3. **Events**: replace `session_switch` with `session_start.reason` and
   `session_shutdown.reason` (table above). The other events used
   (`agent_start/end`, `turn_start/end`, `message_update`,
   `tool_execution_start/end`, `model_select`) exist in 1.7.
4. **Terminal input to phone**: PR comment by jasondostal (2026-05-14) uses
   `message_start` plus a suppression flag for phone-originated messages.
   Prefer pi 1.7's `input` event, forwarding only `source === 'interactive'`
   (`sendUserMessage` gives `'extension'`), which needs no flag.
5. **`happy-agent` exports**: pi-happy imports only `happy-agent/encryption`,
   so add that one subpath export (PR #918 added five). Check its signatures
   against this fork's `packages/happy-agent/src/encryption.ts`.
6. **`happy-wire`**: this fork changed 18 files in `happy-wire`/`happy-agent`
   since the PR base; re-check `SessionEnvelope`, `createEnvelope`,
   `UserMessageSchema` usage.
7. **Daemon**: re-apply the session-tracking change (above).
8. **Server URL**: use the CLI's precedence (`happy-cli/src/configuration.ts`):
   `HAPPY_SERVER_URL` > `serverUrl` in `~/.happy/settings.json` > upstream
   default. PR #918 reads only the environment variable, so a self-hosted
   server set through `settings.json` would be missed.
9. **Windows**: vendored handlers come from `happy-cli`, which this fork tests
   on Windows; check bash/rg handlers and path security under Git Bash and
   cmd, and `HAPPY_HOME_DIR` resolution.
10. **Duplicate inbound messages**: `HappySessionClient.fetchMessages()` has
    the race this fork fixed in `happy-cli` (`3aeb95ba3`, #14): a socket
    `new-message` routed while a fetch is in flight is routed again from the
    HTTP response, so a phone prompt runs twice. Skip fetched messages at or
    below `lastSeq` and advance the cursor per message.
11. **App agent key**: `normalizeAgentKey()`
    (`happy-app/sources/sync/agentDefaults.ts`) maps every unknown flavor to
    `'claude'`, so a pi session would show Claude's model and permission
    pickers, which pi ignores. Give `pi` its own key or hide those controls.
    Worse, the permission-mode check compares against `metadata.version`,
    which for pi is the pi-happy version, so a saved `auto` mode makes every
    send fail with `UnsupportedPermissionModeError` (`sync/messageMeta.ts`).
12. **Tool results**: the event mapper sends `tool-call-end` with only
    `call`, so the app shows no tool output and no errors. The app's schema
    already accepts `result`/`isError`; add them as optional fields to
    `happy-wire` `sessionProtocol.ts` and fill them from
    `tool_execution_end`. Envelopes without `turn` are dropped by the app, so
    every agent envelope must carry the open turn. Decide whether nested
    calls (`parentToolCallId`) show as cards.
13. **Stale context**: after `/new`, `/resume`, `/fork` pi invalidates the
    old `ctx` (and `pi` if the factory re-runs); calls on it throw. The PR
    captures both in closures. Use the live context, verify whether the
    factory re-runs per session, and carry the Happy session across
    `reason: 'reload'` (a re-run factory starts with no client).

## Phases

Every task adds or updates tests; all tests pass before the next task.

### Phase 1: Import and build
- [x] Copy `packages/pi-happy` from `upstream/ex3ndr/pi-plugin-system`
      (`478700eeb`); keep `vendor/VENDORED_FROM.md` and add the source commit.
- [x] pnpm workspace, scripts, peer dependencies (deltas 1, 2).
- [x] `happy-agent` subpath exports (delta 5).
- [x] Typecheck against pi 1.7 and this fork's `happy-wire` (delta 6).
- [x] Unit and mock-server integration tests green.

### Phase 2: pi 1.x behaviour
- [x] Session lifecycle by `reason` (delta 3), tests for startup, new,
      resume, fork, reload, quit.
- [x] Terminal user messages to the phone without echo (delta 4), tests both
      directions.
- [x] Tool results and errors on the phone (delta 12).
- [x] No stale `ctx`/`pi` after session replacement or reload (delta 13).
- [x] Server URL default (delta 8).
- [x] No duplicate inbound messages (delta 10), test with a socket update
      arriving during a fetch.

### Phase 3: Daemon
- [x] `sessionTracking.ts` in `happy-cli` with same-PID replacement; existing
      daemon tests plus the PR's `daemon-session-tracking.test.ts`.

### Phase 4a: App
Done in the React Native app (`happy-app`), then redone in the native Android
client, which is what phones run (upstream removed the React Native app). No OTA:
the Expo project belongs to upstream.

### Phase 4b: Real-world verification
- [x] Local smoke test with this fork's server and `happy-agent` as the phone.
- [x] Linux (hid8133u) with the Android client: sessions, streaming, tools,
      terminal prompts once, phone prompts and steer, abort, `/new`, models,
      thinking level, context usage, delete, a second session in one folder,
      start from the app.
- [x] Windows 11 (hil3819w, Node 22, Git Bash) with the Android client:
      connect, sessions, streaming, tools and tool errors, phone prompts and
      steer, models, thinking level, abort, kill, `/new`, two sessions in one
      folder, reading files and `@` completion (ripgrep), path security, daemon
      tracking, start from the app (console window). Not reachable from the
      Android client: writing files, a terminal, file search outside `@`.

### Phase 5: Later
- Extension UI prompts on the phone: pi 1.7 emits `ui_prompt_start/end`
  (select, confirm, input, editor, custom). Bridging the answers needs
  wrapping `ctx.ui` or a pi API for answering; map to the app's permission
  UI. Design separately.
- Push notifications at turn end and on `ui_prompt_start`.
- One Happy session per pi session file across `/resume`.
- Images typed in pi's terminal are not forwarded to the phone.

### Next: stop depending on `packages/happy-agent`
Upstream deleted `packages/happy-agent` (e46a907d2, 2026-11-05, with the React
Native app). The fork kept it when `main` was synced to upstream only because
pi-happy imports it: `extensions/credentials.ts`,
`extensions/happy-session-client.ts` (encryption, credentials), its build,
typecheck and test scripts (`pnpm --filter happy-agent run build`),
`scripts/bundle.mjs`, and the path filter in
`.github/workflows/pi-happy-package.yml`. Move the few pieces pi-happy uses into
`packages/pi-happy` (or `packages/happy-wire` where upstream already has them),
then remove `packages/happy-agent` and its line in `pnpm-workspace.yaml`.

## Open questions

- Should phone RPC (bash, file write) be opt-in for pi sessions? Today Claude
  sessions expose the same handlers.
