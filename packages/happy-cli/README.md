# Happy

Code on the go — control AI coding agents from your phone, browser, or terminal.

Free. Open source. Code anywhere.

## Installation

```bash
npm install -g happy
```

> Migrated from the `happy-coder` package. Thanks to [@franciscop](https://github.com/franciscop) for donating the `happy` package name!

## Usage

### Claude Code (default)

```bash
happy
# or
happy claude
```

This will:
1. Start a Claude Code session
2. Display a QR code to connect from your mobile device or browser
3. Allow real-time session control — all communication is end-to-end encrypted
4. Start new sessions directly from your phone or web while your computer is online

Use `--model` to choose a specific Claude model for a session.

```bash
happy --model claude-opus-5-6
happy --model claude-sonnet-5-6
```

Earlier IDs such as `claude-opus-5-5` and `claude-sonnet-5-5` still work.
Omit `--model` to let Claude Code use your configured default.

### More agents

```
happy codex
happy agy        # Antigravity CLI (Gemini's successor)
happy gemini     # deprecated — use `happy agy`
happy openclaw

# or any ACP-compatible CLI
happy acp opencode
happy acp -- custom-agent --flag
```

> **Note on agy permissions:** the agy backend runs `agy --print`, which is
> one-shot and has no interactive approval surface — tool calls proceed
> automatically without ever prompting you. The permission mode you pick in
> Happy only chooses which flag is passed to agy: the default modes use
> `--sandbox`, and the bypass/yolo-style modes (including `acceptEdits`) use
> `--dangerously-skip-permissions`. Neither adds a per-tool approval gate
> inside Happy, so selecting "default" for an agy session does **not** give
> you an approval prompt the way it does for Claude Code.

## Daemon

The daemon is a background service that stays running on your machine. It lets you spawn and manage coding sessions remotely — from your phone or the web app — without needing an open terminal.

```bash
happy daemon start
happy daemon stop
happy daemon status
happy daemon list
```

The daemon starts automatically when you run `happy`, so you usually don't need to manage it manually.

### Keeping the daemon running across reboots

If you want the daemon to come back automatically after a reboot — without opening a `happy` session first — start it from your shell profile so it inherits your normal user session context (PATH, keychain access, OAuth credentials):

```bash
# ~/.zshrc or ~/.bashrc
if [[ -o interactive ]] && [[ -z "$HAPPY_DAEMON_CHECKED" ]]; then
    export HAPPY_DAEMON_CHECKED=1
    () {
        local state=${HAPPY_HOME_DIR:-$HOME/.happy}/daemon.control.json
        local pid=$(grep -oE '"pid"[[:space:]]*:[[:space:]]*[0-9]+' "$state" 2>/dev/null | grep -oE '[0-9]+')
        if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
            happy daemon start >/dev/null 2>&1
        fi
    } &!
fi
```

The first interactive shell after a reboot triggers the start; subsequent shells short-circuit because the daemon is already running.

> **macOS users:** prefer this shell-init approach over a `launchd` LaunchAgent. A LaunchAgent runs in an agent domain that is **detached from your GUI/Aqua login session**, which means the bundled `claude-agent-sdk` cannot reach the macOS keychain and silently fails authentication ("Failed to authenticate. API Error: 401 terminated", `duration_api_ms: 0`). If you must use launchd, your wrapper has to read the OAuth access token from `~/.claude/.credentials.json` and export it as `CLAUDE_CODE_OAUTH_TOKEN` before exec'ing the daemon — and you'll need to handle token rotation yourself.

## Authentication

### Moving from Happy 1.2.6 to authenticated daemon control

Finish running sessions first and pause any shell startup hooks. Using the old CLI and the same Happy home, run `happy daemon stop` and verify `happy daemon status` reports no running daemon. Upgrade **all** installations that share that home, then run `happy daemon start` and verify status with the updated CLI. A new CLI can request a graceful stop from a healthy 1.2.6 daemon, but will not register sessions with it or force-kill a PID. If stop fails, check the daemon and retry; do not delete live state/lock files.

Mixed versions sharing one home are **not supported**. 1.2.6 cannot discover or register with the new daemon; its status is not authoritative and its logout can still clear shared credentials. Use distinct private `HAPPY_HOME_DIR` directories and separately pair each installation if both versions are required. For a downgrade, finish sessions and stop the new daemon with the new CLI **before** launching the old one. Do not print or share `daemon.control.json`: it contains the local bearer credential.

```bash
happy auth login
happy auth logout
```

Happy uses cryptographic key pairs for authentication — your private key stays on your machine. All session data is end-to-end encrypted before leaving your device.

To connect third-party agent APIs:

```bash
happy connect gemini
happy connect claude
happy connect codex
happy connect status
```

## Commands

| Command | Description |
|---------|-------------|
| `happy` | Start Claude Code session (default) |
| `happy codex` | Start Codex mode |
| `happy agy` | Start agy (Antigravity CLI) session |
| `happy gemini` | Start Gemini CLI session (**deprecated** — use `happy agy`) |
| `happy openclaw` | Start OpenClaw session |
| `happy acp` | Start any ACP-compatible agent |
| `happy resume <id>` | Resume a previous session |
| `happy notify` | Send push notification to your devices |
| `happy doctor` | Diagnostics & troubleshooting |

---

## Advanced

### Environment Variables

| Variable | Description |
|----------|-------------|
| `HAPPY_SERVER_URL` | Custom server URL (default: `https://api.cluster-fluster.com`) |
| `HAPPY_WEBAPP_URL` | Custom web app URL (default: `https://app.happy.engineering`) |
| `HAPPY_HOME_DIR` | Custom home directory for Happy data (default: `~/.happy`) |
| `HAPPY_DISABLE_CAFFEINATE` | Disable macOS sleep prevention |
| `HAPPY_EXPERIMENTAL` | Enable experimental features |

### Sandbox (experimental)

Happy can run agents inside an OS-level sandbox to restrict file system and network access.

```bash
happy sandbox configure
happy sandbox status
happy sandbox disable
happy sandbox selftest --use-settings   # probes the configured sandbox end to end
happy pi [pi args]                     # pi in the sandbox, connected to Happy
```

On Linux and WSL 2 it uses bubblewrap and needs `bwrap`, `socat` and `rg` on `PATH` and
`/proc/sys/kernel/yama/ptrace_scope` >= 1. Native Windows is not supported.

When the sandbox is enabled and cannot be enforced (a missing dependency, an invalid
`sandboxConfig`, an agent that cannot be wrapped), the session is refused with the reason; it never
runs unsandboxed. Claude Code local mode, Codex and pi are wrapped; Claude remote mode (every
Claude session started from the app), Gemini, ACP and agy are refused. pi runs wholly inside the
sandbox, including its read/write/edit tools, and needs `networkMode: "allowed"`. `--no-sandbox`
works from a terminal only.

#### What a sandboxed session can reach

| | Default | Change it with (`sandboxConfig` in `~/.happy/settings.json`) |
|---|---|---|
| Read | everything except the deny lists | `denyReadPaths` adds paths |
| Read, never | `~/.ssh` `~/.aws` `~/.gnupg` `~/.config/gh` `~/.netrc` `~/.docker` `~/.happy` `~/.kube` `~/.git-credentials` `~/.config/git/credentials` `~/.ocs` `~/.config/happy-sandbox` `~/.config/rclone` `~/.cloudflared` `~/.azure` `~/.config/gcloud`, the krb5 cache, the docker sockets, Windows-side credential and agent dirs on WSL (`src/sandbox/mandatoryDeny.ts`) | cannot be lifted |
| Write | the session directory (or `workspaceRoot` with `sessionIsolation: "workspace"`), `/tmp`, `~/.pi`, `~/.claude`, `~/.codex`; in a linked worktree also the main checkout's `.git`, except its `hooks/` and `config` (`src/sandbox/gitWorktree.ts`) | `extraWritePaths`, `customWritePaths` (`sessionIsolation: "custom"`), `denyWritePaths` |
| Environment | an allowlist: terminal, locale, proxy, Happy and pi plumbing, `COPILOT_TOKEN` `ANTHROPIC_API_KEY` `OPENAI_API_KEY` (`src/sandbox/envAllowlist.ts`) | `allowEnv` (exact names or `PREFIX*`), `denyEnv` (wins), `secretEnvFile` (below) |
| Network | outbound allowed, including `127.0.0.1` | `networkMode`, `allowedDomains`, `deniedDomains` (pi requires `allowed`) |
| Unix sockets | none: Docker, tmux, ssh-agent, D-Bus, ocs, X11 | cannot be lifted on Linux |

A sandboxed pi is refused when the provider it will use needs a key (a `$NAME` in
`~/.pi/agent/models.json`) that does not reach the sandbox; put such keys in the `secretEnvFile`.
The agent is told it is sandboxed (`HAPPY_SANDBOX_INFO` and a system-prompt note).

#### Giving a sandboxed session a secret (e.g. a GitHub token)

The sandbox passes only allowlisted environment variables and cannot read your credential
stores. To give it dedicated secrets without putting them in your shell or the daemon
environment, keep them in one file only you can read and name it in `secretEnvFile`:

```bash
mkdir -p ~/.config/happy-sandbox && chmod 700 ~/.config/happy-sandbox
install -m 600 /dev/null ~/.config/happy-sandbox/env
$EDITOR ~/.config/happy-sandbox/env
```

```dotenv
# ~/.config/happy-sandbox/env
GH_TOKEN=github_pat_...
```

```jsonc
// ~/.happy/settings.json
"sandboxConfig": { /* ... */ "secretEnvFile": "~/.config/happy-sandbox/env" }
```

Nothing is read unless `secretEnvFile` is set. To add a variable, add a line to the file: no
settings change and no daemon restart (the file is read again before every launch, and its
current values reach every command the sandboxed agent starts).

Format, deliberately strict and without shell semantics: UTF-8; blank lines and lines starting
with `#` are ignored; every other line is `NAME=VALUE` with `NAME` matching `[A-Z_][A-Z0-9_]*`.
The value is everything after the first `=`, with surrounding whitespace trimmed; if it is wrapped
in matching single or double quotes, that one pair is removed. There are no escapes, no `$VAR`
expansion and no `export ` prefix (that is an error). Duplicate names and empty values are errors.

The launch is refused if the file is missing, a symlink, not owned by you, accessible to
group/others (`chmod 600 <path>`), larger than 64 KiB or malformed (the message names the file and
the line number, never the line), or if a name in it is in `denyEnv`. The file (and
`~/.config/happy-sandbox`) is always read-denied inside the sandbox. With a `GH_TOKEN`,
`GITHUB_TOKEN` or `GH_ENTERPRISE_TOKEN`, `GH_PROMPT_DISABLED=1` and `GH_NO_UPDATE_NOTIFIER=1` are
set too. The agent is told the variable names (`HAPPY_SANDBOX_INFO`, system prompt). `happy sandbox
status` shows the file and the names it currently defines, never values.

The agent can read the injected **values** (they are in its environment), so scope them
accordingly: for GitHub, a fine-grained token for selected repositories only, with Contents,
Pull requests and Issues read/write and Metadata read; no Workflows, Administration, Secrets or
Actions write; expiry 30-90 days.

### Building from source

```bash
git clone https://github.com/slopus/happy
cd happy-cli
yarn install
yarn workspace happy cli --help
```

## Requirements

- Node.js >= 20.0.0
- For Claude: `claude` CLI installed & logged in
- For Codex: `codex` CLI installed & logged in
- For agy: install the Antigravity CLI (`agy`) and log in
- For Gemini (**deprecated** — use agy): `npm install -g @google/gemini-cli` + `happy connect gemini`

## License

MIT
