# Changelog

## [Unreleased]

### Added

- **Ticket mode for a sandboxed pi.** A pi started by the daemon with `HAPPY_SESSION_TICKET` and `HAPPY_DAEMON_PORT` trades the single-use ticket for its credentials, server URL, machine id and a report token (`POST /session-ticket` on the daemon's loopback port) and reads no file under the happy home directory. It reports sessions with `x-happy-report-token`; a failed exchange is shown as an error and never falls back to the files. `HAPPY_PI_LOG_DIR` moves the debug log out of the happy home directory.

- **A sandboxed pi knows it is sandboxed.** When `HAPPY_SANDBOX_INFO` (set by the Happy sandbox) is present and valid, pi-happy appends a short note to the system prompt on every run (what is writable, unreadable and blocked, and not to work around it), with or without `--happy`, and publishes `metadata.sandbox` (`enabled`, `sessionIsolation`, `networkMode`, `workspaceRoot`, ...) so the app shows the sandbox as enabled.

- **Phone dictation without `DATABRICKS_TOKEN` in the environment.** When it is unset, pi-happy asks pi for the key of its `databricks` provider (`modelRegistry.getApiKeyForProvider`, through the live ctx), so a key pi reads from `auth.json` or a `!command` works too and need not be exported to every process. The lookup counts against the 27 s budget. A pi without that method behaves as before; with no key at all the app is told `No Databricks key on the computer (DATABRICKS_TOKEN or pi's databricks provider)`.

### Fixed

- **A terminal `pi --happy` reports to a current daemon again.** `/session-started` now carries `Authorization: Bearer <controlToken>` from `daemon.control.json` (the file current daemons write; `daemon.state.json` is read as a fallback); without it a daemon that authenticates its control routes answered 401 and the session was never tracked.
- **A sandboxed pi publishes the pid the daemon tracks as `hostPid`.** Inside a pid namespace `process.pid` is meaningless on the app; in ticket mode the daemon returns the spawn's pid in the `/session-ticket` answer and pi-happy publishes that (its own pid when the daemon gives none).

## [0.4.1]

### Fixed

- **A session in a linked git worktree outside its repository is grouped under that repository.** The app nested only worktrees under `<repo>/.dev/worktree/` and listed any other, such as a sibling `../repo-review`, as a separate project. The session now publishes `gitRepoPath`, the worktree's main checkout (from `git rev-parse --git-common-dir`, at most 2 s at connect), and the Android app places the session there, named by its folder. Left out in a main checkout or outside git.

## [0.4.0]

### Added

- **Photo and file attachments from the phone.** Preceding session-protocol `file` events are downloaded and decrypted with the session's blob key (`Happy Blobs`) and delivered with the user message that follows them, in arrival order. PNG, JPEG, GIF and WebP images go to pi inline as `ImageContent` when the active model accepts `image` input; any other file (and images when the active model is text-only) is saved under `.happy/attachments/` in the session's working directory and referenced in the prompt. Image- or file-only messages without caption text are delivered instead of dropped.

## [0.3.0]

### Added

- **Dictation from the phone.** A new session RPC `transcribe` takes a clip recorded in the app (`audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg` or `audio/wav`, at most 3 MB) and answers with its transcript, made on the computer pi runs on by Gemini on Databricks (main model, then the fallback once). It needs `DATABRICKS_TOKEN` in pi's environment; `DATABRICKS_GEMINI_BASE`, `DATABRICKS_STT_MODEL`, `DATABRICKS_STT_FALLBACK_MODEL` and `DATABRICKS_STT_THINKING` tune it. The audio is end-to-end sealed on the way to the computer.

## [0.2.0]

### Added

- **Opt-in.** pi-happy is now an installable pi package (`pi install git:github.com/Ansarac/pi-happy`) that loads in every pi session but stays dormant by default: no connection, no Happy session, no network, no footer status or widget, no notifications. It switches on with the `--happy` flag, with `PI_HAPPY=1` in the environment (read once at startup and removed, so nested pi processes do not inherit it), or with `/happy-connect` in a running session. A connected pi stays connected across `/new`, `/resume`, `/fork` and reload. `/happy-disconnect` switches it off again. `--no-happy` still forces it off and wins over `--happy` and `PI_HAPPY`.
- `/happy-status` works while dormant and says how to start.
- **Models and thinking level from the phone.** The session publishes the available models, the current model and thinking level, and applies the model and effort chosen in the app before delivering the message.
- **Context usage.** Each assistant message reports token usage with the model's context window, for the app's context meter.
- **Daemon start.** The Happy daemon can start a pi session from the app: it runs `pi --happy` in a dedicated tmux session, with the model and thinking level picked in the app.

### Changed

- The package is published as a single bundled file with no runtime dependencies, built by CI from the monorepo's `packages/pi-happy`.
