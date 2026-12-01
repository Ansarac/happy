#!/usr/bin/env node
// Smoke test of the built package in dist/package/ (run `pnpm run bundle` first).
//
//  (a) In process: import dist/package/index.js and run its default factory
//      against a structural fake of pi's extension API. Asserts the flags and
//      commands are registered, and that the extension is dormant: no network
//      connection, no UI call, no credential file touched, over a whole
//      session lifecycle. Then --happy with no credentials activates it
//      without any network (the footer says "Not logged in").
//  (b) Real pi: `pi --mode rpc --no-session -e dist/package` loads the bundle
//      (no model or network needed), `get_commands` must list the three happy
//      commands, and `/happy-status` must answer "dormant" (and, with --happy,
//      "Not logged in"). Skipped with a notice when `pi` is not on PATH, unless
//      --require-pi is given (CI does).
//
// Everything runs on a copy of the package in a temp dir, against a throwaway
// HAPPY_HOME_DIR and PI_CODING_AGENT_DIR.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const builtDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'package');
const requirePi = process.argv.includes('--require-pi');
const DORMANT = 'Happy is dormant: start with --happy or run /happy-connect';

assert.ok(existsSync(join(builtDir, 'index.js')), `${builtDir}/index.js is missing: run \`pnpm --filter pi-happy run bundle\` first`);

const scratch = mkdtempSync(join(tmpdir(), 'pi-happy-smoke-'));
// Test a copy outside the monorepo: if the bundle still needed anything from the
// workspace's node_modules it would fail to load here, as it would for a user.
const packageDir = join(scratch, 'package');
cpSync(builtDir, packageDir, { recursive: true });
const bundle = join(packageDir, 'index.js');
const happyHome = join(scratch, 'happy');
const agentDir = join(scratch, 'agent');

// ---------------------------------------------------------------------------
// (a) in process
// ---------------------------------------------------------------------------

async function inProcess() {
  delete process.env.PI_HAPPY;
  process.env.HAPPY_HOME_DIR = happyHome;
  process.env.HAPPY_SERVER_URL = 'http://127.0.0.1:9';

  const connections = [];
  const realConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    connections.push(args);
    return realConnect.apply(this, args);
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => {
    connections.push(args);
    return realFetch(...args);
  };

  const { default: factory } = await import(pathToFileURL(bundle).href);
  assert.equal(typeof factory, 'function', 'default export is the extension factory');

  function fakePi(flagValues) {
    const handlers = {};
    const commands = {};
    const flags = {};
    const values = {};
    return {
      handlers, commands, flags,
      parse: () => Object.assign(values, flagValues),
      api: {
        on: (name, handler) => { handlers[name] = handler; },
        sendUserMessage: () => {},
        getAllTools: () => [{ name: 'read' }],
        getCommands: () => [{ name: 'help' }],
        registerFlag: (name, options) => { flags[name] = options; values[name] = options.default; },
        getFlag: name => values[name],
        registerCommand: (name, options) => { commands[name] = options; },
      },
    };
  }
  function fakeCtx() {
    const calls = [];
    const record = name => (...args) => { calls.push([name, ...args]); };
    return {
      calls,
      hasUI: true,
      ui: { setStatus: record('setStatus'), setWidget: record('setWidget'), notify: record('notify') },
      cwd: scratch,
      model: { id: 'x', provider: 'y', name: 'x' },
      isIdle: () => true,
      abort: () => {},
      shutdown: () => {},
    };
  }
  const lastNotice = ctx => ctx.calls.filter(call => call[0] === 'notify').at(-1)?.[1];

  // Dormant over a whole lifecycle.
  {
    const pi = fakePi({});
    factory(pi.api);
    pi.parse();
    assert.equal(pi.flags.happy?.type, 'boolean', '--happy is registered');
    assert.equal(pi.flags['no-happy']?.type, 'boolean', '--no-happy is registered');
    for (const name of ['happy-status', 'happy-connect', 'happy-disconnect']) {
      assert.ok(pi.commands[name], `/${name} is registered`);
    }
    const ctx = fakeCtx();
    await pi.handlers.session_start({ reason: 'startup' }, ctx);
    await pi.handlers.agent_start({}, ctx);
    await pi.handlers.message_update({ assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }, ctx);
    await pi.handlers.agent_end({ messages: [] }, ctx);
    await pi.commands['happy-status'].handler('', ctx);
    assert.equal(lastNotice(ctx), DORMANT);
    await pi.handlers.session_shutdown({ reason: 'quit' }, ctx);
    assert.deepEqual(ctx.calls.map(call => call[0]), ['notify'], 'dormant: the only UI call is the /happy-status answer');
    assert.equal(connections.length, 0, 'dormant: no network connection attempted');
    assert.equal(existsSync(happyHome), false, 'dormant: nothing created in HAPPY_HOME_DIR');
  }

  // --happy activates (no credentials here, so still no network).
  {
    // A new pi process: the runtime lives on globalThis, one per process.
    delete globalThis[Symbol.for('pi-happy.process-runtime')];
    const pi = fakePi({ happy: true });
    factory(pi.api);
    pi.parse();
    const ctx = fakeCtx();
    await pi.handlers.session_start({ reason: 'startup' }, ctx);
    assert.ok(
      ctx.calls.some(call => call[0] === 'setStatus' && String(call[2]).includes('Not logged in')),
      '--happy activates the extension',
    );
    await pi.handlers.session_shutdown({ reason: 'quit' }, ctx);
    assert.equal(connections.length, 0, 'no credentials: still no network connection');
  }

  net.Socket.prototype.connect = realConnect;
  globalThis.fetch = realFetch;
  console.log('smoke (a) in-process fake pi API: ok');
}

// ---------------------------------------------------------------------------
// (b) real pi, RPC mode
// ---------------------------------------------------------------------------

function rpc(extraArgs, requests, wantMessage) {
  return new Promise((resolvePromise, reject) => {
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, HAPPY_HOME_DIR: happyHome, HAPPY_SERVER_URL: 'http://127.0.0.1:9' };
    delete env.PI_HAPPY;
    delete env.HAPPY_STARTED_BY;
    const child = spawn('pi', ['--mode', 'rpc', '--no-session', '-e', packageDir, ...extraArgs], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const records = [];
    let buffered = '';
    let stderr = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Resolve once pi is gone: it may still be writing into the scratch dir.
      child.once('close', () => (error ? reject(error) : resolvePromise(records)));
      child.kill('SIGTERM');
    };
    const timer = setTimeout(() => finish(new Error(`pi did not answer within 60s\nstderr: ${stderr}\nrecords: ${JSON.stringify(records).slice(0, 500)}`)), 60_000);
    child.on('error', error => finish(error));
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.on('data', chunk => {
      buffered += chunk;
      let index;
      while ((index = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, index).replace(/\r$/, '');
        buffered = buffered.slice(index + 1);
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch { /* not a protocol record */ }
      }
      if (wantMessage(records)) finish();
    });
    child.on('exit', code => finish(new Error(`pi exited early (code ${code})\nstderr: ${stderr}`)));
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}

const notices = records => records.filter(r => r.type === 'extension_ui_request' && r.method === 'notify').map(r => r.message);

async function realPi() {
  const probe = spawn('pi', ['--version'], { stdio: 'ignore' });
  const available = await new Promise(done => { probe.on('error', () => done(false)); probe.on('exit', code => done(code === 0)); });
  if (!available) {
    if (requirePi) throw new Error('pi is not on PATH and --require-pi was given');
    console.log('smoke (b) real pi: skipped (pi is not on PATH)');
    return;
  }

  const dormant = await rpc([], [
    { id: 'cmds', type: 'get_commands' },
    { id: 'status', type: 'prompt', message: '/happy-status' },
  ], records => notices(records).length > 0 && records.some(r => r.id === 'cmds'));
  const commands = dormant.find(r => r.id === 'cmds')?.data?.commands ?? [];
  for (const name of ['happy-status', 'happy-connect', 'happy-disconnect']) {
    assert.ok(commands.some(c => c.name === name && c.source === 'extension'), `pi lists /${name}`);
  }
  assert.deepEqual(notices(dormant), [DORMANT], 'real pi: dormant by default');
  assert.equal(dormant.some(r => r.method === 'setStatus' || r.method === 'setWidget'), false, 'real pi: dormant sets no status or widget');

  const active = await rpc(['--happy'], [{ id: 'status', type: 'prompt', message: '/happy-status' }], records => notices(records).length > 0);
  assert.ok(notices(active)[0].includes('Not logged in'), 'real pi: --happy activates the extension');

  const forcedOff = await rpc(['--happy', '--no-happy'], [{ id: 'status', type: 'prompt', message: '/happy-status' }], records => notices(records).length > 0);
  assert.ok(notices(forcedOff)[0].includes('--no-happy'), 'real pi: --no-happy wins over --happy');

  assert.equal(existsSync(happyHome) && readdirSync(happyHome).length > 0, false, 'real pi: nothing written to HAPPY_HOME_DIR');
  console.log('smoke (b) real pi (--mode rpc -e dist/package): ok');
}

try {
  await inProcess();
  await realPi();
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
