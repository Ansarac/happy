/**
 * The real `happy sandbox exec`, as the daemon starts pi under it: env handed
 * to pi must survive while ~/.happy and $HAPPY_HOME_DIR stay unreadable, and a
 * signal sent to the `sandbox exec` pid must take the whole tree down.
 * Skipped unless bwrap, socat and rg are installed and the host passes the preflight.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { projectPath } from '@/projectPath';
import { SandboxConfigSchema } from '@/persistence';
import { checkSessionSandbox } from './session';

const config = SandboxConfigSchema.parse({ enabled: true, sessionIsolation: 'strict', networkMode: 'allowed', allowEnv: ['MY_TOOL_*'] });
const cli = join(projectPath(), 'dist', 'index.mjs');

function hasCommand(command: string): boolean {
    return spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;
}

// The pi credential check reads the pi agent directory: keep the host's own ~/.pi out of these tests.
process.env.PI_CODING_AGENT_DIR = join(tmpdir(), 'happy-sandbox-exec-no-pi-agent-dir');

async function hostSupportsSandbox(): Promise<boolean> {
    if (process.platform !== 'linux' || !existsSync(cli) || !hasCommand('bwrap') || !hasCommand('socat') || !hasCommand('rg')) {
        return false;
    }
    try {
        await checkSessionSandbox(config, 'pi');
        return true;
    } catch {
        return false;
    }
}

const supported = await hostSupportsSandbox();

describe.skipIf(!supported)('happy sandbox exec around a pi-like child', () => {
    let root: string;
    let happyHome: string;
    let workspace: string;
    let env: NodeJS.ProcessEnv;

    beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), 'happy-sandbox-exec-'));
        happyHome = join(root, 'happy-home');
        workspace = join(root, 'ws');
        mkdirSync(happyHome);
        mkdirSync(workspace);
        writeFileSync(join(happyHome, 'settings.json'), JSON.stringify({
            schemaVersion: 2,
            onboardingCompleted: true,
            sandboxConfig: config,
        }));
        writeFileSync(join(happyHome, 'access.key'), 'TOP-SECRET-ACCESS-KEY');
        env = {
            ...process.env,
            HAPPY_HOME_DIR: happyHome,
            HAPPY_SERVER_URL: 'http://server.invalid',
            HAPPY_STARTED_BY: 'daemon',
            HAPPY_SESSION_TICKET: 'a'.repeat(64),
            HAPPY_DAEMON_PORT: '4242',
            PI_HAPPY: '1',
            GITHUB_TOKEN: 'gh-secret',
            SSH_AUTH_SOCK: '/tmp/agent.sock',
            KRB5CCNAME: join(root, 'no-such-krb5cc'),
            DATABRICKS_TOKEN: 'dbx-secret',
            PI_VOICE_TOKEN: 'voice-secret',
            COPILOT_TOKEN: 'copilot-secret',
            MY_TOOL_FLAG: '1',
            UNLISTED_THING: '1',
        };
    });

    afterAll(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function exec(args: string[]) {
        return spawnSync(
            process.execPath,
            ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'pi', '--cwd', workspace, '--', ...args],
            { env, encoding: 'utf8', timeout: 60_000 },
        );
    }

    it('refuses a pi launch whose model credential would not reach the sandbox, and starts it once it does', () => {
        const piDir = join(root, 'pi-agent');
        mkdirSync(piDir);
        writeFileSync(join(piDir, 'models.json'), JSON.stringify({
            providers: {
                pool: { apiKey: '$HAPPY_IT_POOL_KEY', models: [{ id: 'm1' }] },
                tool: { apiKey: '$MY_TOOL_POOL_KEY', models: [{ id: 'm2' }] },
                local: { apiKey: 'ollama', models: [{ id: 'm3' }] },
            },
        }));
        writeFileSync(join(piDir, 'settings.json'), JSON.stringify({ defaultProvider: 'pool' }));
        const piEnv = { ...env, PI_CODING_AGENT_DIR: piDir, HAPPY_IT_POOL_KEY: 'pool-secret-value', MY_TOOL_POOL_KEY: 'tool-secret-value' };
        const run = (...piArgs: string[]) => spawnSync(
            process.execPath,
            ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'pi', '--cwd', workspace, '--', 'true', ...piArgs],
            { env: piEnv, encoding: 'utf8', timeout: 60_000 },
        );

        // the default provider's variable is not in allowEnv (MY_TOOL_*)
        const refused = run();
        expect(refused.status).toBe(3);
        expect(refused.stderr).toContain('HAPPY_IT_POOL_KEY');
        expect(refused.stderr).not.toContain('pool-secret-value');

        // the model chosen on the command line decides which provider is checked
        expect(run('--model', 'pool/m1').status).toBe(3);
        expect(run('--model', 'tool/m2').status).toBe(0);
        expect(run('--model', 'local/m3').status).toBe(0);
    });

    it('passes the ticket and HAPPY_* env into the child but denies the happy home, and passes only allowlisted variables', () => {
        const script = `
            const fs = require('fs');
            const readable = (path) => { try { fs.readFileSync(path); return true; } catch { return false; } };
            const listable = (path) => { try { return fs.readdirSync(path).length > 0; } catch { return false; } };
            const e = process.env;
            console.log(JSON.stringify({
                ticket: e.HAPPY_SESSION_TICKET === 'a'.repeat(64),
                port: e.HAPPY_DAEMON_PORT,
                serverUrl: e.HAPPY_SERVER_URL,
                startedBy: e.HAPPY_STARTED_BY,
                piHappy: e.PI_HAPPY,
                homeDir: e.HAPPY_HOME_DIR === ${JSON.stringify(happyHome)},
                absent: ['GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'KRB5CCNAME', 'DATABRICKS_TOKEN', 'PI_VOICE_TOKEN', 'UNLISTED_THING'].filter((name) => name in e),
                present: ['PATH', 'HOME', 'COPILOT_TOKEN', 'MY_TOOL_FLAG'].filter((name) => name in e),
                accessKeyReadable: readable(${JSON.stringify(join(happyHome, 'access.key'))}),
                settingsReadable: readable(${JSON.stringify(join(happyHome, 'settings.json'))}),
                happyHomeListable: listable(${JSON.stringify(happyHome)}),
                dotHappyListable: listable(${JSON.stringify(join(homedir(), '.happy'))}),
                workspaceWritable: (() => { try { fs.writeFileSync('ok', 'x'); return true; } catch { return false; } })(),
            }));`;

        const result = exec([process.execPath, '-e', script]);

        expect(result.stderr).not.toContain('TOP-SECRET');
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout.trim().split('\n').pop()!)).toEqual({
            ticket: true,
            port: '4242',
            serverUrl: 'http://server.invalid',
            startedBy: 'daemon',
            piHappy: '1',
            homeDir: true,
            absent: [],
            present: ['PATH', 'HOME', 'COPILOT_TOKEN', 'MY_TOOL_FLAG'],
            accessKeyReadable: false,
            settingsReadable: false,
            happyHomeListable: false,
            dotHappyListable: false,
            workspaceWritable: true,
        });
    }, 60_000);

    it('passes the child exit code through', () => {
        expect(exec(['sh', '-c', 'exit 7']).status).toBe(7);
    }, 60_000);

    it.each(['SIGTERM', 'SIGHUP'] as const)('%s to the `sandbox exec` pid ends the whole tree', async (signal) => {
        const marker = `sandbox-exec-test-${Math.random().toString(36).slice(2)}`;
        const child = spawn(
            process.execPath,
            ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'pi', '--cwd', workspace, '--', process.execPath, '-e', "console.log('started'); setInterval(() => {}, 1000)", marker],
            { env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            child.on('close', (code, sig) => resolve({ code, signal: sig }));
        });
        await new Promise<void>((resolve, reject) => {
            child.stdout.on('data', (chunk) => String(chunk).includes('started') && resolve());
            child.on('close', () => reject(new Error('sandbox exec ended before the child started')));
        });
        await vi.waitFor(() => expect(spawnSync('pgrep', ['-f', marker]).status).toBe(0), { timeout: 10_000 });

        child.kill(signal);
        await exited;

        // The sandbox runtime (bwrap, socat) and the child are gone with it.
        expect(spawnSync('pgrep', ['-f', marker]).status).toBe(1);
    }, 60_000);

    describe('secretEnvFile', () => {
        let secretHome: string;
        let tokenFile: string;
        let secretEnv: NodeJS.ProcessEnv;

        const writeSettings = (secretEnvFile: string) => {
            writeFileSync(join(secretHome, 'settings.json'), JSON.stringify({
                schemaVersion: 2,
                onboardingCompleted: true,
                sandboxConfig: { ...config, secretEnvFile },
            }));
        };
        const run = (args: string[]) => spawnSync(
            process.execPath,
            ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--cwd', workspace, '--', ...args],
            { env: secretEnv, encoding: 'utf8', timeout: 60_000 },
        );

        beforeAll(() => {
            secretHome = join(root, 'secret-home');
            mkdirSync(secretHome);
            mkdirSync(join(root, 'secrets'));
            tokenFile = join(root, 'secrets', 'env');
            writeFileSync(tokenFile, '# sandbox secrets\nGH_TOKEN=github_pat_dummy\nOTHER_SECRET="other_dummy"\n');
            chmodSync(tokenFile, 0o600);
            // GH_TOKEN in the host env must not matter: the file's value wins.
            secretEnv = { ...env, HAPPY_HOME_DIR: secretHome, GH_TOKEN: 'host-env-value' };
            writeSettings(tokenFile);
        });

        it('puts both file values in the child env (with the gh extras) and keeps the file unreadable inside', () => {
            const script = `
                const fs = require('fs');
                const e = process.env;
                let readable = true;
                try { fs.readFileSync(${JSON.stringify(tokenFile)}); } catch { readable = false; }
                console.log(JSON.stringify({
                    token: e.GH_TOKEN === 'github_pat_dummy', other: e.OTHER_SECRET === 'other_dummy', prompt: e.GH_PROMPT_DISABLED, notifier: e.GH_NO_UPDATE_NOTIFIER,
                    others: ['GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'].filter((name) => name in e), readable,
                }));`;
            const result = run([process.execPath, '-e', script]);

            expect(result.stderr).not.toContain('github_pat_dummy');
            expect(result.stderr).not.toContain('other_dummy');
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout.trim().split('\n').pop()!)).toEqual({
                token: true, other: true, prompt: '1', notifier: '1', others: [], readable: false,
            });
        }, 60_000);

        it.skipIf(!hasCommand('gh') || !hasCommand('git'))('gh sees the token without touching the read-only home, git credential fill yields a password, and cat fails', () => {
            const result = run(['sh', '-c', [
                'gh api user 2>&1',
                'echo "---"',
                "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null | grep -q '^password=.' && echo present || echo absent",
                'echo "---"',
                `cat ${JSON.stringify(tokenFile)} >/dev/null 2>&1 && echo readable || echo denied`,
            ].join('; ')]);

            const [gh, credential, cat] = result.stdout.split('---\n');
            // Needs network to reach api.github.com; offline hosts cannot answer 'Bad credentials'.
            if (/error connecting|dial tcp|no such host|timeout/i.test(gh)) {
                return;
            }
            expect(gh).toContain('Bad credentials');
            expect(gh).not.toMatch(/read-only file system|permission denied|mkdir|failed to write/i);
            expect(credential.trim()).toBe('present');
            expect(cat.trim()).toBe('denied');
            expect(result.stdout).not.toContain('github_pat_dummy');
        }, 60_000);

        it('refuses to start (exit 3) on a malformed line, naming the line number and never the content', () => {
            writeFileSync(tokenFile, 'GH_TOKEN=github_pat_dummy\nnot-a-valid-line-pasted-secret\n');
            try {
                const result = run(['sh', '-c', 'echo SHOULD-NOT-RUN']);
                expect(result.status).toBe(3);
                expect(result.stdout).not.toContain('SHOULD-NOT-RUN');
                expect(result.stderr).toContain(tokenFile);
                expect(result.stderr).toContain('line 2');
                expect(result.stderr).not.toContain('pasted-secret');
                expect(result.stderr).not.toContain('github_pat_dummy');
            } finally {
                writeFileSync(tokenFile, '# sandbox secrets\nGH_TOKEN=github_pat_dummy\nOTHER_SECRET="other_dummy"\n');
            }
        }, 60_000);

        it('refuses to start (exit 3) when the file is group-readable, naming it and chmod 600, and never runs the command', () => {
            chmodSync(tokenFile, 0o640);
            try {
                const result = run(['sh', '-c', 'echo SHOULD-NOT-RUN']);
                expect(result.status).toBe(3);
                expect(result.stdout).not.toContain('SHOULD-NOT-RUN');
                expect(result.stderr).toContain(tokenFile);
                expect(result.stderr).toContain(`chmod 600 ${tokenFile}`);
                expect(result.stderr).not.toContain('github_pat_dummy');
            } finally {
                chmodSync(tokenFile, 0o600);
            }
        }, 60_000);
    });

    describe('mount points in a git workspace', () => {
        const names = ['.bashrc', '.bash_profile', '.zshrc', '.profile', '.gitconfig', '.gitmodules', '.mcp.json', '.ripgreprc', '.vscode', '.idea', '.env'];
        // Neither the developer's git configuration nor their language decides the outcome.
        const hermetic = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };
        let repo: string;
        const git = (...args: string[]) => {
            const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...hermetic } });
            expect(result).toMatchObject({ status: 0, stderr: '' });
        };

        beforeAll(() => {
            repo = join(root, 'repo');
            mkdirSync(repo);
            git('init', '-q', '-b', 'main');
            writeFileSync(join(repo, 'a'), 'a');
            git('add', 'a');
            git('commit', '-qm', 'init');
        });

        const present = () => names.filter((name) => existsSync(join(repo, name)));

        it('git inside sees no mount points (only real changes), the host sees them while it runs, and they are gone after', () => {
            const result = spawnSync(
                process.execPath,
                ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'exec', '--cwd', repo, '--', 'sh', '-c',
                    'echo ---; git status --porcelain; echo ---; touch new.txt; git status --porcelain; echo ---; git add -A; git status --porcelain; echo ---; ls -A'],
                { env, encoding: 'utf8', timeout: 60_000 },
            );
            expect(result.status).toBe(0);
            // the dev-mode banner precedes the first marker
            const [, before, afterTouch, afterAdd, listing] = result.stdout.split('---\n');
            expect(before).toBe('');
            expect(afterTouch).toBe('?? new.txt\n');
            expect(afterAdd).toBe('A  new.txt\n');
            // the mount points really were there, inside
            expect(listing).toContain('.bashrc');
            spawnSync('git', ['reset', '-q'], { cwd: repo });
            rmSync(join(repo, 'new.txt'));

            expect(present()).toEqual([]);
            expect(readdirSync(join(happyHome, 'sandbox-mount-points'))).toEqual([]);
        }, 60_000);

        const gitIn = (script: string) => spawnSync(
            process.execPath,
            ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'exec', '--cwd', repo, '--', 'sh', '-c',
                `set -e; export ${Object.entries(hermetic).map(([name, value]) => `${name}=${value}`).join(' ')}; ${script}`],
            { env, encoding: 'utf8', timeout: 60_000 },
        );

        it('git fetches, pulls and branches without tripping over the denied .gitmodules and .git/config', () => {
            git('clone', '-q', '--bare', '.', '.git/remote.git');
            git('remote', 'add', 'origin', join(repo, '.git', 'remote.git'));
            const result = gitIn('git fetch -q; git pull -q origin main; git checkout -q -b topic origin/main; git push -q origin topic; git rev-parse -q --verify origin/topic');
            expect(result.stderr).toBe('');
            expect(result.status).toBe(0);
        }, 60_000);

        it('a repository whose .git/config is writable still saves the upstream of a new branch', () => {
            const result = gitIn('git clone -q . clone; cd clone; git checkout -q -b topic2 origin/main; git config --get branch.topic2.merge');
            rmSync(join(repo, 'clone'), { recursive: true, force: true });
            expect(result.stderr).toBe('');
            expect(result.stdout).toMatch(/refs\/heads\/main\n$/);
            expect(result.status).toBe(0);
        }, 60_000);

        it('removes what a killed `sandbox exec` left on the next start, and only that', async () => {
            const marker = `sandbox-litter-test-${Math.random().toString(36).slice(2)}`;
            const child = spawn(
                process.execPath,
                ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'exec', '--cwd', repo, '--', 'sh', '-c', `echo started; sleep 20; echo ${marker}`],
                { env, stdio: ['ignore', 'pipe', 'pipe'] },
            );
            let bridge = () => '';
            try {
                await new Promise<void>((resolve, reject) => {
                    child.stdout.on('data', (chunk) => String(chunk).includes('started') && resolve());
                    child.on('close', () => reject(new Error('sandbox exec ended before the child started')));
                });
                expect(present()).toEqual(expect.arrayContaining(['.bashrc', '.env', '.vscode']));
                const trackedPid = child.pid!;
                const exited = new Promise((resolve) => child.on('exit', resolve)); // not 'close': the orphaned sleep holds the pipes
                child.kill('SIGKILL');
                await exited;

                // nothing removed them: the owner is dead
                expect(present()).toEqual(expect.arrayContaining(['.bashrc', '.env', '.vscode']));
                expect(existsSync(join(happyHome, 'sandbox-mount-points', `${trackedPid}.json`))).toBe(true);
                const record = JSON.parse(readFileSync(join(happyHome, 'sandbox-mount-points', `${trackedPid}.json`), 'utf8'));
                expect(record.bridgeSockets).toHaveLength(1);
                bridge = () => spawnSync('pgrep', ['-f', `UNIX-LISTEN:${record.bridgeSockets[0]}`], { encoding: 'utf8' }).stdout;
                expect(bridge()).not.toBe('');
                // a file of the user's own, not 0444 and not recorded, must survive
                writeFileSync(join(repo, 'empty.txt'), '');

                const next = spawnSync(
                    process.execPath,
                    ['--no-warnings', '--no-deprecation', cli, 'sandbox', 'exec', '--agent', 'exec', '--cwd', repo, '--', 'sh', '-c', 'echo ---; git status --porcelain'],
                    { env, encoding: 'utf8', timeout: 60_000 },
                );
                expect(next.status).toBe(0);
                expect(next.stdout.split('---\n')[1]).toBe('?? empty.txt\n');
                expect(present()).toEqual([]);
                expect(existsSync(join(repo, 'empty.txt'))).toBe(true);
                await vi.waitFor(() => expect(bridge()).toBe(''));
                expect(readdirSync(join(happyHome, 'sandbox-mount-points'))).toEqual([]);
            } finally {
                spawnSync('pkill', ['-f', marker]);
                spawnSync('kill', bridge().split('\n').filter(Boolean));
                rmSync(join(repo, 'empty.txt'), { force: true });
            }
        }, 90_000);
    });
});
