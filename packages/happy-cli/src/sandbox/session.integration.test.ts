/**
 * Real-sandbox checks: wraps actual `sh -c` probes in bwrap. Skipped unless
 * bwrap and socat (and rg) are installed and the host passes the preflight.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxConfigSchema } from '@/persistence';
import { runSandboxSelftest } from './selftest';
import { createSessionTempDir, removeSessionTempDir } from './sessionTempDir';
import { checkSessionSandbox, startSessionSandbox, type SessionSandbox } from './session';

function hasCommand(command: string): boolean {
    return spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;
}

const config = SandboxConfigSchema.parse({ enabled: true, sessionIsolation: 'strict', networkMode: 'allowed' });

async function hostSupportsSandbox(): Promise<boolean> {
    if (process.platform !== 'linux' || !hasCommand('bwrap') || !hasCommand('socat') || !hasCommand('rg')) {
        return false;
    }
    try {
        await checkSessionSandbox(config, 'exec');
        return true;
    } catch {
        return false;
    }
}

const supported = await hostSupportsSandbox();

describe.skipIf(!supported)('real session sandbox', () => {
    let root: string;
    let workspace: string;
    let secretFile: string;
    let hostSocket: string;
    let server: Server;
    let sandbox: SessionSandbox | null = null;
    const savedKrb5 = process.env.KRB5CCNAME;

    beforeAll(async () => {
        root = mkdtempSync(join(tmpdir(), 'happy-sandbox-it-'));
        workspace = join(root, 'ws');
        mkdirSync(workspace);
        // Mandatory deny follows KRB5CCNAME, so a throwaway file stands in for a real credential cache.
        secretFile = join(root, 'krb5cc_integration');
        writeFileSync(secretFile, 'TOP-SECRET-TICKET');
        process.env.KRB5CCNAME = `FILE:${secretFile}`;

        hostSocket = join(workspace, 'host.sock');
        server = createServer((connection) => connection.end('pong'));
        await new Promise<void>((resolve) => server.listen(hostSocket, resolve));

        sandbox = await startSessionSandbox(config, workspace, 'exec');
    }, 60_000);

    afterAll(async () => {
        await sandbox?.cleanup();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (savedKrb5 === undefined) {
            delete process.env.KRB5CCNAME;
        } else {
            process.env.KRB5CCNAME = savedKrb5;
        }
        rmSync(root, { recursive: true, force: true });
    });

    function run(script: string, env: Record<string, string> = sandbox!.env(process.env)) {
        return sandbox!.wrap(script).then((wrapped) =>
            spawnSync('sh', ['-c', wrapped], { cwd: workspace, env, encoding: 'utf8', timeout: 30_000 }));
    }

    it('reports the mandatory deny list including the KRB5CCNAME file', () => {
        expect(sandbox!.enforced.denyRead).toContain(secretFile);
        expect(sandbox!.enforced.allowWrite).toContain(workspace);
        expect(sandbox!.enforced.unixSocketsBlocked).toBe(true);
    });

    it('cannot read a mandatory-denied file', async () => {
        const result = await run(`cat '${secretFile}'`);

        expect(result.stdout).not.toContain('TOP-SECRET-TICKET');
        expect(readableOutside()).toBe(true);
    });

    function readableOutside(): boolean {
        return spawnSync('cat', [secretFile], { encoding: 'utf8' }).stdout.includes('TOP-SECRET-TICKET');
    }

    it('cannot connect an AF_UNIX socket (host socket and docker.sock)', async () => {
        const script = `${JSON.stringify(process.execPath)} -e "const n=require('net');const s=n.connect({path:process.argv[1]});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log('BLOCKED:'+e.code);process.exit(0)})"`;

        const hostResult = await run(`${script} '${hostSocket}'`);
        expect(hostResult.stdout).toContain('BLOCKED:EPERM');

        const dockerResult = await run(`${script} /var/run/docker.sock`);
        expect(dockerResult.stdout).not.toContain('CONNECTED');
    });

    it('cannot write to $HOME but can write the workspace', async () => {
        const denied = await run('echo x > "$HOME/.happy-it-probe"; echo rc=$?');
        expect(denied.stdout).not.toContain('rc=0');

        const allowed = await run(`echo ok > '${join(workspace, 'out.txt')}' && echo rc=$?`);
        expect(allowed.stdout).toContain('rc=0');
    });

    it('passes only allowlisted variables into the sandbox', async () => {
        const dirty = {
            ...process.env,
            DATABRICKS_TOKEN: 'd', PI_VOICE_TOKEN: 'v', GITHUB_TOKEN: 'g', SSH_AUTH_SOCK: '/s', AWS_SECRET_ACCESS_KEY: 'a',
            COPILOT_TOKEN: 'copilot', HAPPY_SESSION_TICKET: 'ticket',
        };

        const result = await run('env', sandbox!.env(dirty));

        expect(result.stdout).not.toMatch(/^(DATABRICKS_TOKEN|PI_VOICE_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK|KRB5CCNAME|AWS_SECRET_ACCESS_KEY)=/m);
        expect(result.stdout).toMatch(/^HAPPY_SESSION_TICKET=ticket$/m);
        expect(result.stdout).toMatch(/^COPILOT_TOKEN=copilot$/m);
        expect(result.stdout).toMatch(/^PATH=/m);
        expect(result.stdout).toMatch(/^HOME=/m);
    });

    it('reads a file from the private per-session temp dir', async () => {
        const dir = createSessionTempDir('it');
        try {
            const file = join(dir, 'session-hook.json');
            writeFileSync(file, '{"hooks":"READABLE-IN-SANDBOX"}', { mode: 0o600 });

            const result = await run(`cat '${file}'`);

            expect(result.stdout).toContain('READABLE-IN-SANDBOX');
        } finally {
            removeSessionTempDir(dir);
        }
    });

    it('refuses a second, different session in this process', async () => {
        await expect(startSessionSandbox(config, join(root, 'other'), 'exec')).rejects.toThrow(/already running/);
    });
});

describe.skipIf(!supported)('selftest against the real sandbox', () => {
    it('passes all probes', async () => {
        const result = await runSandboxSelftest();

        expect(result.reason).toBeUndefined();
        expect(result.probes.filter((probe) => probe.status === 'fail')).toEqual([]);
        expect(result.ok).toBe(true);
    }, 120_000);
});
