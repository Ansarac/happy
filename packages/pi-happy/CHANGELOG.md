# Changelog

## [0.2.0]

### Added

- **Opt-in.** pi-happy is now an installable pi package (`pi install git:github.com/Ansarac/pi-happy`) that loads in every pi session but stays dormant by default: no connection, no Happy session, no network, no footer status or widget, no notifications. It switches on with the `--happy` flag, with `PI_HAPPY=1` in the environment (read once at startup and removed, so nested pi processes do not inherit it), or with `/happy-connect` in a running session. A connected pi stays connected across `/new`, `/resume`, `/fork` and reload. `/happy-disconnect` switches it off again. `--no-happy` still forces it off and wins over `--happy` and `PI_HAPPY`.
- `/happy-status` works while dormant and says how to start.
- **Models and thinking level from the phone.** The session publishes the available models, the current model and thinking level, and applies the model and effort chosen in the app before delivering the message.
- **Context usage.** Each assistant message reports token usage with the model's context window, for the app's context meter.
- **Daemon start.** The Happy daemon can start a pi session from the app: it runs `pi --happy` in a dedicated tmux session, with the model and thinking level picked in the app.

### Changed

- The package is published as a single bundled file with no runtime dependencies, built by CI from the monorepo's `packages/pi-happy`.
