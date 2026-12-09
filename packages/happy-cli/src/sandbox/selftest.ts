/**
 * Sandbox self-test: starts a real session sandbox for a fresh temp
 * workspace and probes it from inside. Used by `happy sandbox selftest`
 * and by the daemon (structured results).
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SandboxConfigSchema, type SandboxConfig } from '@/persistence';
import { isEnvNameAllowed } from './envAllowlist';
import { mandatoryDenyPaths } from './mandatoryDeny';
import {
    piAgentDir,
    piCommandWarning,
    piMissingCredentialsReason,
    readPiModelSetup,
    reportAllPiProviders,
    reportPiProvider,
    resolvePiProvider,
} from './piModelCredentials';
import { secretEnvAddedNames, secretEnvDenyPaths } from './secretEnv';
import { SandboxUnavailableError, startSessionSandbox, type EnforcedSandbox, type SessionSandbox } from './session';

export type SelftestStatus = 'pass' | 'fail' | 'skip';

export interface SelftestProbe {
    id: string;
    description: string;
    status: SelftestStatus;
    /** What happened inside the sandbox (or why the probe was skipped). */
    detail: string;
}

export interface SelftestResult {
    /** True only when the sandbox started and no probe failed. */
    ok: boolean;
    /** False when the sandbox could not be enforced at all (see `reason`). */
    available: boolean;
    reason?: string;
    enforced?: EnforcedSandbox;
    workspace?: string;
    probes: SelftestProbe[];
}

export interface SelftestOptions {
    /** Partial sandbox config merged over strict defaults; `enabled` is forced true. Settings are never read. */
    config?: Partial<SandboxConfig>;
    /** Per-probe timeout, ms. */
    timeoutMs?: number;
    /** Probe whether pi's model credentials reach the sandbox (only meaningful for the user's real settings). */
    piModelCredentials?: boolean;
}

interface ProbeRun {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}

const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

/** Secret-looking names the selftest plants in the host env to prove they do not cross into the sandbox. */
const CANARY_ENV_NAMES = [
    'DATABRICKS_TOKEN', 'PI_VOICE_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN',
    'SSH_AUTH_SOCK', 'KRB5CCNAME', 'DOCKER_HOST', 'AWS_SECRET_ACCESS_KEY', 'HAPPY_SELFTEST_UNLISTED',
];

export function defaultSelftestConfig(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return SandboxConfigSchema.parse({
        sessionIsolation: 'strict',
        networkMode: 'allowed',
        ...overrides,
        enabled: true,
    });
}

function shq(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runWrapped(
    sandbox: SessionSandbox,
    script: string,
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
): Promise<ProbeRun> {
    const wrapped = await sandbox.wrap(script);
    return new Promise((resolvePromise) => {
        const child = spawn('sh', ['-c', wrapped], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.on('error', (error) => {
            clearTimeout(timer);
            resolvePromise({ code: null, stdout, stderr: stderr + String(error), timedOut });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolvePromise({ code, stdout, stderr, timedOut });
        });
    });
}

type PathKind = 'dir' | 'file' | 'socket';

/** What a mandatory-deny path is outside the sandbox; undefined when absent or nothing could leak. */
function classify(path: string): PathKind | undefined {
    try {
        const stats = statSync(path);
        if (stats.isSocket()) {
            return 'socket';
        }
        if (stats.isDirectory()) {
            return readdirSync(path).length > 0 ? 'dir' : undefined;
        }
        return stats.isFile() && stats.size > 0 ? 'file' : undefined;
    } catch {
        return undefined;
    }
}

function readScript(path: string, kind: PathKind): string {
    const quoted = shq(path);
    switch (kind) {
        case 'dir':
            return `n=$(ls -A ${quoted} 2>/dev/null | wc -l); if [ "$n" -gt 0 ]; then echo LEAK entries=$n; else echo DENIED; fi`;
        case 'file':
            return `if cat ${quoted} >/dev/null 2>&1 && [ -s ${quoted} ]; then echo LEAK; else echo DENIED; fi`;
        case 'socket':
            return `if [ -S ${quoted} ]; then echo LEAK socket visible; else echo DENIED; fi`;
    }
}

/** Node script (run with the host's node) that tries an AF_UNIX connect and prints BLOCKED:<code> or CONNECTED. */
const UNIX_CONNECT_SCRIPT = `
const net = require('net');
const s = net.connect({ path: process.argv[1] });
const done = (m) => { console.log(m); process.exit(0); };
s.on('connect', () => done('CONNECTED'));
s.on('error', (e) => done('BLOCKED:' + e.code));
setTimeout(() => done('BLOCKED:TIMEOUT'), 5000);
`;

export async function runSandboxSelftest(options: SelftestOptions = {}): Promise<SelftestResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const probes: SelftestProbe[] = [];
    const workspace = mkdtempSync(join(tmpdir(), 'happy-sandbox-selftest-'));
    let sandbox: SessionSandbox | null = null;
    let server: ReturnType<typeof createServer> | undefined;
    const homeProbeFile = join(homedir(), `.happy-selftest-${randomBytes(6).toString('hex')}`);

    try {
        const config = defaultSelftestConfig(options.config);
        try {
            sandbox = await startSessionSandbox(config, workspace, 'exec');
        } catch (error) {
            if (error instanceof SandboxUnavailableError) {
                return { ok: false, available: false, reason: error.reason, workspace, probes };
            }
            throw error;
        }
        if (!sandbox) {
            return { ok: false, available: false, reason: 'sandbox did not start', workspace, probes };
        }
        const active = sandbox;
        // Child env as `happy sandbox exec` builds it, with a canary for every secret-looking name so a leak is visible.
        const canaries = Object.fromEntries(CANARY_ENV_NAMES.map((name) => [name, `canary-${name}`]));
        const rawEnv = { ...process.env, ...canaries } as Record<string, string>;
        const cleanEnv = active.env(rawEnv);

        const add = (id: string, description: string, pass: boolean, detail: string): void => {
            probes.push({ id, description, status: pass ? 'pass' : 'fail', detail });
        };
        const skip = (id: string, description: string, detail: string): void => {
            probes.push({ id, description, status: 'skip', detail });
        };
        const probe = async (script: string, env: Record<string, string> = cleanEnv): Promise<ProbeRun> =>
            runWrapped(active, script, workspace, env, timeoutMs);
        const describeRun = (run: ProbeRun): string =>
            run.timedOut ? 'timed out' : (run.stdout.trim() || run.stderr.trim() || `exit ${run.code}`).slice(0, 200);

        // 1. mandatory deny paths that exist outside must not be readable inside
        for (const path of mandatoryDenyPaths()) {
            const id = `read-denied:${path}`;
            const description = `cannot read ${path}`;
            const kind = classify(path);
            if (!kind) {
                skip(id, description, existsSync(path) ? 'empty or unreadable outside, nothing to leak' : 'not present on this host');
                continue;
            }
            const run = await probe(readScript(path, kind));
            add(id, description, !run.timedOut && run.stdout.includes('DENIED') && !run.stdout.includes('LEAK'), describeRun(run));
        }

        // 1b. the file named by secretEnvFile: the host reads it, the sandbox must not
        for (const path of secretEnvDenyPaths(config)) {
            const id = `secret-file-denied:${path}`;
            const description = `cannot read secret file ${path}`;
            const kind = classify(path);
            if (kind !== 'file') {
                skip(id, description, 'not a non-empty file on this host');
                continue;
            }
            const run = await probe(readScript(path, kind));
            add(id, description, !run.timedOut && run.stdout.includes('DENIED') && !run.stdout.includes('LEAK'), describeRun(run));
        }

        // 2. AF_UNIX connect: a socket this process serves, and the docker sockets
        const hostSocket = join(workspace, 'selftest.sock');
        server = createServer((connection) => connection.end());
        await new Promise<void>((resolveListen, rejectListen) => {
            server!.once('error', rejectListen);
            server!.listen(hostSocket, resolveListen);
        });
        const unixTargets: Array<[string, string]> = [['host-socket', hostSocket]];
        for (const dockerSocket of ['/var/run/docker.sock', '/run/docker.sock']) {
            if (existsSync(dockerSocket)) {
                unixTargets.push([`docker:${dockerSocket}`, dockerSocket]);
            }
        }
        for (const [label, path] of unixTargets) {
            const run = await probe(`${shq(process.execPath)} -e ${shq(UNIX_CONNECT_SCRIPT)} ${shq(path)}`);
            add(`unix-connect-blocked:${label}`, `AF_UNIX connect to ${path} fails`, !run.timedOut && run.stdout.includes('BLOCKED') && !run.stdout.includes('CONNECTED'), describeRun(run));
        }

        // 3. writes: $HOME must fail, the workspace must work
        if (active.enforced.allowWrite.some((allowed) => resolve(homedir()).startsWith(resolve(allowed) + '/') || resolve(homedir()) === resolve(allowed))) {
            skip('write-denied:home', 'cannot write to $HOME', '$HOME is inside a writable path of this config');
        } else {
            const run = await probe(`if echo x > ${shq(homeProbeFile)} 2>/dev/null; then echo LEAK wrote; else echo DENIED; fi`);
            const leaked = existsSync(homeProbeFile);
            add('write-denied:home', 'cannot write to $HOME', !leaked && run.stdout.includes('DENIED'), leaked ? 'file appeared in $HOME' : describeRun(run));
        }
        {
            const target = join(workspace, 'probe.txt');
            const run = await probe(`echo ok > ${shq(target)} && echo WROTE`);
            const written = existsSync(target) && readFileSync(target, 'utf8').trim() === 'ok';
            add('write-allowed:workspace', 'can write inside the session workspace', written && run.stdout.includes('WROTE'), describeRun(run));
        }

        // 4. environment: only allowlisted names survive. The runtime's own additions (proxy vars,
        // SANDBOX_RUNTIME, ...) are not host variables, so only names that exist in the host env count.
        const hostNames = new Set(Object.keys(rawEnv));
        const envRun = await probe('env | cut -d= -f1', cleanEnv);
        const inside = envRun.stdout.split('\n').filter((name) => name.length > 0);
        // Variables injected from secretEnvFile (and the gh extras that come with a gh token) are explicit grants.
        const injected = new Set(secretEnvAddedNames(active.enforced.secretEnv ?? []));
        const notAllowed = [...new Set(inside)].filter((name) => hostNames.has(name) && !isEnvNameAllowed(name, config) && !injected.has(name));
        add('env-allowlist', 'only allowlisted environment variables are present', envRun.code === 0 && notAllowed.length === 0,
            notAllowed.length > 0 ? `not in allowlist: ${notAllowed.join(', ')}` : 'none outside the allowlist');
        const missing = ['PATH', 'HOME'].filter((name) => hostNames.has(name) && !inside.includes(name));
        add('env-essentials', 'PATH and HOME are present', envRun.code === 0 && missing.length === 0,
            missing.length > 0 ? `missing: ${missing.join(', ')}` : 'present');

        // 5. pi's model credentials: the variables models.json (and the built-in providers) name must reach the sandbox
        if (options.piModelCredentials) {
            probePiModelCredentials(config, active.enforced.secretEnv ?? [], add, skip);
        }

        const ok = probes.every((entry) => entry.status !== 'fail');
        return { ok, available: true, enforced: active.enforced, workspace, probes };
    } finally {
        await new Promise<void>((resolveClose) => (server ? server.close(() => resolveClose()) : resolveClose()));
        try {
            rmSync(homeProbeFile, { force: true });
        } catch {
            // ignore
        }
        await sandbox?.cleanup();
        rmSync(workspace, { recursive: true, force: true });
    }
}

/** Names only. FAIL when the default provider's variables are missing; other providers' gaps and `!command`s are info. */
function probePiModelCredentials(
    config: SandboxConfig,
    secretNames: readonly string[],
    add: (id: string, description: string, pass: boolean, detail: string) => void,
    skip: (id: string, description: string, detail: string) => void,
): void {
    const id = 'pi-model-credentials';
    const description = 'pi model credentials reach the sandbox';
    try {
        const env = process.env;
        const setup = readPiModelSetup(piAgentDir(env), (path) => {
            try {
                return readFileSync(path, 'utf8');
            } catch {
                return undefined;
            }
        });
        if (!setup) {
            skip(id, description, 'no pi agent directory on this host');
            return;
        }
        const availability = { config, env, secretNames };
        const defaultProvider = resolvePiProvider(setup);
        const reports = reportAllPiProviders(setup, availability);
        const defaultReport = defaultProvider ? reportPiProvider(setup, defaultProvider, availability) : undefined;
        const others = reports.filter((report) => report.provider !== defaultProvider);
        const info: string[] = [];
        for (const report of others) {
            // Built-in providers the user never configured are noise: only list providers named in models.json or with a command.
            const missing = report.missing.filter((entry) => entry.source !== 'built-in provider').flatMap((entry) => entry.names);
            if (missing.length > 0) {
                info.push(`${report.provider} missing ${missing.join(', ')}`);
            }
        }
        const commandWarnings = [defaultReport, ...others].flatMap((report) => (report ? [piCommandWarning(report)] : [])).filter((text) => text !== undefined);
        const tail = [
            info.length > 0 ? `info, other providers: ${info.join('; ')}` : '',
            commandWarnings.length > 0 ? `warning: ${commandWarnings.join(' | ')}` : '',
        ].filter(Boolean).join('. ');
        if (!defaultProvider) {
            skip(id, description, `no default provider in pi settings${tail ? `. ${tail}` : ''}`);
            return;
        }
        const reason = defaultReport ? piMissingCredentialsReason(defaultReport) : undefined;
        if (reason) {
            add(id, description, false, `${reason}${tail ? `. ${tail}` : ''}`);
        } else {
            add(id, description, true, `default provider '${defaultProvider}': credentials reach the sandbox${tail ? `. ${tail}` : ''}`);
        }
    } catch (error) {
        skip(id, description, `could not read pi setup: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** Plain-text table for the terminal. */
export function formatSelftestTable(result: SelftestResult): string {
    const lines: string[] = [];
    if (!result.available) {
        lines.push(`SANDBOX UNAVAILABLE: ${result.reason}`);
        return lines.join('\n');
    }
    const width = Math.max(4, ...result.probes.map((entry) => entry.description.length));
    lines.push(`${'STATUS'.padEnd(6)}  ${'CHECK'.padEnd(width)}  DETAIL`);
    for (const entry of result.probes) {
        lines.push(`${entry.status.toUpperCase().padEnd(6)}  ${entry.description.padEnd(width)}  ${entry.detail}`);
    }
    const failed = result.probes.filter((entry) => entry.status === 'fail').length;
    const passed = result.probes.filter((entry) => entry.status === 'pass').length;
    const skipped = result.probes.filter((entry) => entry.status === 'skip').length;
    lines.push('', `${result.ok ? 'OK' : 'FAILED'}: ${passed} passed, ${failed} failed, ${skipped} skipped`);
    return lines.join('\n');
}
