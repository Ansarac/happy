import chalk from 'chalk';
import inquirer from 'inquirer';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import {
    SandboxConfigSchema,
    readSettings,
    updateSettings,
    type SandboxConfig,
} from '@/persistence';
import {
    SANDBOX_AGENTS,
    SandboxUnavailableError,
    startSessionSandbox,
    type SandboxAgent,
} from '@/sandbox/session';
import { formatSelftestTable, runSandboxSelftest } from '@/sandbox/selftest';
import { configuration } from '@/configuration';
import { ensureDaemonRunning } from '@/daemon/ensureDaemonRunning';
import { issueTerminalSessionTicket } from '@/daemon/controlClient';
import { SecretEnvError, secretEnvNames } from '@/sandbox/secretEnv';

export { runSandboxSelftest };

/** Exit codes of `happy sandbox exec`. */
export const SANDBOX_EXEC_EXIT_NOT_ENABLED = 2;
export const SANDBOX_EXEC_EXIT_UNAVAILABLE = 3;

const DEFAULT_WORKSPACE_ROOT = '~/Workspace';
const DEFAULT_DENY_READ_PATHS = ['~/.ssh', '~/.aws', '~/.gnupg'];

type ScopeMode = 'workspace' | 'project';

function workspaceCandidatesForPlatform(platform: NodeJS.Platform): string[] {
    if (platform === 'darwin') {
        return ['~/Developer', '~/Develop', '~/Workspace'];
    }
    if (platform === 'linux') {
        return ['~/Workspace', '~/Developer', '~/Develop'];
    }
    return ['~/Developer', '~/Develop', '~/Workspace'];
}

export function detectWorkspaceRootSuggestions(options?: {
    platform?: NodeJS.Platform;
    home?: string;
    pathExists?: (path: string) => boolean;
}): string[] {
    const platform = options?.platform ?? process.platform;
    const home = options?.home ?? homedir();
    const pathExists = options?.pathExists ?? existsSync;
    const candidates = workspaceCandidatesForPlatform(platform);
    const existing = candidates.filter((candidate) => {
        const absolutePath = candidate.replace(/^~(?=\/|$)/, home);
        return pathExists(absolutePath);
    });
    if (existing.length > 0) {
        return existing;
    }

    return [candidates[0] ?? DEFAULT_WORKSPACE_ROOT];
}

export async function handleSandboxCommand(args: string[]): Promise<void> {
    const subcommand = args[0];

    if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
        handleSandboxHelp();
        return;
    }

    switch (subcommand) {
        case 'configure':
            await handleSandboxConfigure();
            break;
        case 'status':
            await handleSandboxStatus();
            break;
        case 'disable':
            await handleSandboxDisable();
            break;
        case 'selftest':
            await handleSandboxSelftest(args.slice(1));
            break;
        case 'exec':
            await handleSandboxExec(args.slice(1));
            break;
        default:
            console.error(chalk.red(`Unknown sandbox subcommand: ${subcommand}`));
            handleSandboxHelp();
            process.exit(1);
    }
}

export async function handleSandboxConfigure(): Promise<void> {
    const workspaceRootSuggestions = detectWorkspaceRootSuggestions();
    const workspaceRootDefault = workspaceRootSuggestions[0] ?? DEFAULT_WORKSPACE_ROOT;

    const answers = await inquirer.prompt([
        {
            type: 'list',
            name: 'scopeMode',
            message: 'How should file access be scoped?',
            default: 'workspace',
            choices: [
                { name: 'workspace - Full workspace root directory', value: 'workspace' },
                { name: 'per-project - Only current project directory', value: 'project' },
            ],
        },
        {
            type: 'list',
            name: 'workspaceRoot',
            message: 'Pick your workspace root directory',
            when: (currentAnswers) => currentAnswers.scopeMode === 'workspace',
            default: workspaceRootDefault,
            choices: workspaceRootSuggestions.map((pathValue) => ({
                name: `${pathValue}${existsSync(pathValue.replace(/^~(?=\/|$)/, homedir())) ? '' : ' (suggested)'}`,
                value: pathValue,
            })),
        },
        {
            type: 'list',
            name: 'networkMode',
            message: 'How should network access be handled?',
            default: 'allowed',
            choices: [
                { name: 'allowed - Allow all network access (default)', value: 'allowed' },
                { name: 'blocked - Block all network access (most secure)', value: 'blocked' },
            ],
        },
        {
            type: 'confirm',
            name: 'allowLocalBinding',
            message: 'Allow binding to localhost ports? (for dev servers)',
            default: true,
        },
    ]);

    const scopeMode: ScopeMode = answers.scopeMode;
    const sandboxConfig: SandboxConfig = SandboxConfigSchema.parse({
        enabled: true,
        workspaceRoot: scopeMode === 'workspace' ? answers.workspaceRoot || workspaceRootDefault : undefined,
        sessionIsolation: scopeMode === 'workspace' ? 'workspace' : 'strict',
        customWritePaths: [],
        denyReadPaths: DEFAULT_DENY_READ_PATHS,
        extraWritePaths: ['/tmp'],
        denyWritePaths: ['.env'],
        networkMode: answers.networkMode,
        allowedDomains: [],
        deniedDomains: [],
        allowLocalBinding: Boolean(answers.allowLocalBinding),
    });

    console.log(chalk.bold('\nSandbox configuration summary:'));
    console.log(JSON.stringify(sandboxConfig, null, 2));

    const { confirmSave } = await inquirer.prompt([
        {
            type: 'confirm',
            name: 'confirmSave',
            message: 'Save and enable this sandbox configuration?',
            default: true,
        },
    ]);

    if (!confirmSave) {
        console.log(chalk.yellow('Sandbox configuration cancelled.'));
        return;
    }

    await updateSettings((settings) => ({
        ...settings,
        sandboxConfig,
    }));

    console.log(chalk.green('Sandbox configuration saved and enabled.'));
    console.log(chalk.gray('Use --no-sandbox to bypass sandboxing for a single session.'));
}

export async function handleSandboxStatus(): Promise<void> {
    const settings = await readSettings();
    const config = settings.sandboxConfig;

    if (!config) {
        console.log('Sandbox is not configured. Run `happy sandbox configure`.');
        return;
    }

    console.log(chalk.bold('Sandbox status'));
    console.log(`Enabled: ${config.enabled ? 'yes' : 'no'}`);
    const scope = config.sessionIsolation === 'workspace' ? 'workspace' : 'per-project';
    console.log(`Scope: ${scope}`);
    if (scope === 'workspace') {
        console.log(`Workspace root: ${config.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT}`);
    }
    console.log(`Network mode: ${config.networkMode}`);
    console.log(`Allow localhost binding: ${config.allowLocalBinding ? 'yes' : 'no'}`);
    // The file path and the variable names it defines now; the values stay in the file.
    if (config.secretEnvFile) {
        console.log(`Secret env file: ${config.secretEnvFile} (read by the host, unreadable inside)`);
        try {
            const names = secretEnvNames(config);
            console.log(`  Variables: ${names.length > 0 ? names.join(', ') : '(none)'}`);
        } catch (error) {
            if (!(error instanceof SecretEnvError)) {
                throw error;
            }
            console.log(chalk.red(`  Error: ${error.message}`));
        }
    }
}

export async function handleSandboxDisable(): Promise<void> {
    await updateSettings((settings) => ({
        ...settings,
        sandboxConfig: SandboxConfigSchema.parse({
            ...(settings.sandboxConfig ?? {}),
            enabled: false,
            invalidReason: undefined,
        }),
    }));

    console.log(chalk.green('Sandbox disabled.'));
}

export interface SelftestArgs {
    json: boolean;
    config?: Partial<SandboxConfig>;
    useSettings: boolean;
}

export function parseSelftestArgs(args: string[]): SelftestArgs {
    const parsed: SelftestArgs = { json: false, useSettings: false };
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === '--json') {
            parsed.json = true;
        } else if (arg === '--use-settings') {
            parsed.useSettings = true;
        } else if (arg === '--config') {
            const value = args[++index];
            if (value === undefined) {
                throw new Error('--config needs a JSON value');
            }
            let json: unknown;
            try {
                json = JSON.parse(value);
            } catch {
                throw new Error('--config must be valid JSON');
            }
            if (typeof json !== 'object' || json === null || Array.isArray(json)) {
                throw new Error('--config must be a JSON object');
            }
            // Validate now; the runner merges it over its defaults.
            SandboxConfigSchema.partial().parse(json);
            parsed.config = json as Partial<SandboxConfig>;
        } else {
            throw new Error(`Unknown selftest option: ${arg}`);
        }
    }
    return parsed;
}

/**
 * `happy sandbox selftest [--json] [--config <json>] [--use-settings]`
 * Runs real probes inside a session sandbox for a temp workspace. Settings are
 * not read unless --use-settings is given. Exits non-zero on any failure.
 */
export async function handleSandboxSelftest(args: string[]): Promise<void> {
    let parsed: SelftestArgs;
    try {
        parsed = parseSelftestArgs(args);
    } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }

    let config = parsed.config;
    if (parsed.useSettings) {
        const settings = await readSettings();
        config = { ...(settings.sandboxConfig ?? {}), ...(config ?? {}) };
    }

    const result = await runSandboxSelftest({ config, piModelCredentials: parsed.useSettings });
    if (parsed.json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        console.log(formatSelftestTable(result));
    }
    if (!result.ok) {
        process.exit(1);
    }
}

export interface ExecArgs {
    agent: SandboxAgent;
    cwd: string;
    command: string[];
}

/** The model a `pi ... --model X` command line selects (also `--model=X`); the last one wins like in pi. */
export function piModelFromCommand(command: readonly string[]): string | undefined {
    let model: string | undefined;
    for (let index = 0; index < command.length; index++) {
        const argument = command[index]!;
        if (argument === '--model' && command[index + 1] !== undefined) {
            model = command[++index];
        } else if (argument.startsWith('--model=')) {
            model = argument.slice('--model='.length);
        }
    }
    return model;
}

export function parseExecArgs(args: string[], defaultCwd: string = process.cwd()): ExecArgs {
    const separator = args.indexOf('--');
    if (separator === -1) {
        throw new Error('missing `--` before the command');
    }
    const options = args.slice(0, separator);
    const command = args.slice(separator + 1);
    if (command.length === 0) {
        throw new Error('missing command after `--`');
    }

    let agent: SandboxAgent = 'exec';
    let cwd = defaultCwd;
    for (let index = 0; index < options.length; index++) {
        const option = options[index];
        const value = options[index + 1];
        if (option === '--agent') {
            if (value === undefined || !(SANDBOX_AGENTS as readonly string[]).includes(value)) {
                throw new Error(`--agent must be one of: ${SANDBOX_AGENTS.join(', ')}`);
            }
            agent = value as SandboxAgent;
            index++;
        } else if (option === '--cwd') {
            if (value === undefined) {
                throw new Error('--cwd needs a directory');
            }
            cwd = resolve(defaultCwd, value);
            index++;
        } else {
            throw new Error(`Unknown exec option: ${option}`);
        }
    }
    return { agent, cwd, command };
}

const TRUTHY_ENV = /^(1|true|yes|on)$/i;

/**
 * Whether the command is a pi that will sync with Happy: `pi` with --happy (or
 * PI_HAPPY=1), and not --no-happy. Only such a pi needs a daemon ticket; a plain
 * `pi` never talks to Happy, and anything else is not ours to hand credentials to.
 */
export function wantsHappySessionTicket(command: string[], env: NodeJS.ProcessEnv = process.env): boolean {
    if (basename(command[0] ?? '') !== 'pi') {
        return false;
    }
    const args = command.slice(1);
    if (args.includes('--no-happy')) {
        return false;
    }
    return args.includes('--happy') || TRUTHY_ENV.test(env.PI_HAPPY ?? '');
}

/**
 * The environment that lets a sandboxed terminal pi reach Happy without reading
 * ~/.happy (denied inside): a single-use ticket from the daemon, and where to redeem it.
 * The host reads the control token (daemon.control.json) here; the child never can.
 * Null when the command needs none or already has one (a daemon spawn).
 * Throws with a message safe to print when the daemon cannot be reached.
 */
async function terminalTicketEnv(command: string[], directory: string): Promise<Record<string, string> | null> {
    if (!wantsHappySessionTicket(command) || process.env.HAPPY_SESSION_TICKET) {
        return null;
    }
    await ensureDaemonRunning();
    const issued = await issueTerminalSessionTicket(directory, process.pid);
    if ('error' in issued) {
        throw new Error(`cannot get a Happy session ticket for the sandboxed pi: ${issued.error}. `
            + 'Is the daemon running (`happy daemon start`) and are you logged in (`happy auth login`)?');
    }
    return {
        HAPPY_SESSION_TICKET: issued.ticket,
        HAPPY_DAEMON_PORT: String(issued.daemonPort),
        HAPPY_SERVER_URL: configuration.serverUrl,
        HAPPY_HOME_DIR: configuration.happyHomeDir,
        HAPPY_STARTED_BY: 'terminal',
    };
}

function shellQuote(argument: string): string {
    return `'${argument.replace(/'/g, `'\\''`)}'`;
}

/**
 * `happy sandbox exec [--agent <agent>] [--cwd DIR] -- <cmd> [args...]`
 * Runs the command inside the session sandbox from settings.sandboxConfig.
 * This process stays the parent (it holds the sandbox proxies) and exits with
 * the child's code. Exit 2: sandbox not enabled. Exit 3: sandbox unavailable.
 */
export async function handleSandboxExec(args: string[]): Promise<void> {
    let parsed: ExecArgs;
    try {
        parsed = parseExecArgs(args);
    } catch (error) {
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        console.error('Usage: happy sandbox exec [--agent <agent>] [--cwd DIR] -- <cmd> [args...]');
        process.exit(1);
    }

    const settings = await readSettings();
    const config = settings.sandboxConfig;
    if (!config?.enabled) {
        console.error('sandbox not enabled');
        process.exit(SANDBOX_EXEC_EXIT_NOT_ENABLED);
    }

    // The runtime derives the mandatory write-denies (.bashrc, .git/hooks, ...) from process.cwd(), not
    // from the session path: run from the directory the command runs in, or they protect the wrong tree.
    try {
        process.chdir(parsed.cwd);
    } catch (error) {
        console.error(`cannot enter ${parsed.cwd}: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }

    let sandbox;
    try {
        sandbox = await startSessionSandbox(
            config,
            parsed.cwd,
            parsed.agent,
            parsed.agent === 'pi' ? { piModel: piModelFromCommand(parsed.command) } : {},
        );
    } catch (error) {
        if (error instanceof SandboxUnavailableError) {
            console.error(error.reason);
            process.exit(SANDBOX_EXEC_EXIT_UNAVAILABLE);
        }
        throw error;
    }
    if (!sandbox) {
        console.error('sandbox not enabled');
        process.exit(SANDBOX_EXEC_EXIT_NOT_ENABLED);
    }

    const active = sandbox;
    let wrapped: string;
    try {
        wrapped = await active.wrap(parsed.command.map(shellQuote).join(' '));
    } catch (error) {
        await active.cleanup();
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(SANDBOX_EXEC_EXIT_UNAVAILABLE);
    }

    // After the sandbox is up and before anything runs: no ticket means no Happy session, and the
    // command must not then start unsandboxed or with no way to reach the phone.
    let ticketEnv: Record<string, string> | null;
    try {
        ticketEnv = await terminalTicketEnv(parsed.command, parsed.cwd);
    } catch (error) {
        await active.cleanup();
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(SANDBOX_EXEC_EXIT_UNAVAILABLE);
    }

    const child = spawn('sh', ['-c', wrapped], {
        cwd: parsed.cwd,
        env: ticketEnv ? active.env(process.env, ticketEnv) : active.env(process.env),
        stdio: 'inherit',
    });

    const forwarded: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = forwarded.map((signal) => {
        const handler = (): void => {
            child.kill(signal);
        };
        process.on(signal, handler);
        return [signal, handler] as const;
    });

    const exitCode = await new Promise<number>((resolveExit) => {
        child.on('error', (error) => {
            console.error(`failed to start command: ${error.message}`);
            resolveExit(127);
        });
        child.on('close', (code, signal) => {
            resolveExit(code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 1));
        });
    });

    for (const [signal, handler] of handlers) {
        process.off(signal, handler);
    }
    await active.cleanup();
    process.exit(exitCode);
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
    const numbers: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
    return numbers[signal];
}

export function handleSandboxHelp(): void {
    console.log(`
${chalk.bold('happy sandbox')} - Sandbox management

${chalk.bold('Usage:')}
  happy sandbox configure      Configure sandbox settings interactively
  happy sandbox status         Show current sandbox configuration (incl. the secret env file and its variable names)
  happy sandbox disable        Disable sandboxing
  happy sandbox selftest       Probe a real sandbox (--json, --config <json>, --use-settings)
  happy sandbox exec [--agent <agent>] [--cwd DIR] -- <cmd> [args...]
                               Run a command inside the configured sandbox
                               (exit 2: sandbox not enabled, 3: cannot be enforced)
                               A "pi --happy" command gets a daemon session ticket (the sandbox cannot read ~/.happy)
  happy sandbox help           Show this help

${chalk.bold('Secrets:')}
  settings.json sandboxConfig.secretEnvFile names one mode-600 file of NAME=VALUE lines, e.g.
  "secretEnvFile": "~/.config/happy-sandbox/env". The host reads it before each launch and
  injects the variables into the sandboxed child only; the file itself is unreadable inside.
  Add a variable by editing the file; no settings change or daemon restart is needed.
`);
}
