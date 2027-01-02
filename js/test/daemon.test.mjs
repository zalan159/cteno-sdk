/**
 * Bundled-daemon unit tests: platform mapping, isolation layout, the
 * environment the daemon gets (nothing inherited from a Cteno app), pipe-name
 * parity with the Rust daemon, upgrade policy, and approval-row parsing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const daemon = await import('../dist/daemon.js');
const core = await import('../dist/core.js');

test('platform package per os/arch, null when unsupported', () => {
  assert.equal(daemon.platformPackageName('darwin', 'arm64'), '@cteno/sdk-darwin-arm64');
  assert.equal(daemon.platformPackageName('darwin', 'x64'), '@cteno/sdk-darwin-x64');
  assert.equal(daemon.platformPackageName('linux', 'x64'), '@cteno/sdk-linux-x64');
  assert.equal(daemon.platformPackageName('linux', 'arm64'), '@cteno/sdk-linux-arm64');
  assert.equal(daemon.platformPackageName('win32', 'x64'), '@cteno/sdk-win32-x64');
  assert.equal(daemon.platformPackageName('freebsd', 'x64'), null);
  assert.equal(daemon.platformPackageName('win32', 'arm64'), null);
});

test('instance layout lives under one root, never the GUI data dir @os-all', () => {
  const root = join('/tmp', 'sdk-root');
  const layout = daemon.instanceLayout(root);
  assert.equal(layout.dataDir, join(root, 'data'));
  assert.equal(layout.hostRoot, join(root, 'run'));
  assert.equal(layout.logFile, join(root, 'logs', 'daemon.log'));
  if (process.platform !== 'win32') assert.equal(layout.endpoint, join(root, 'run', 'host.host.sock'));
  assert.ok(!daemon.defaultInstanceRoot().includes('com.cteno-host'));
});

test('CTENO_SDK_HOME overrides the default root', () => {
  const saved = process.env.CTENO_SDK_HOME;
  process.env.CTENO_SDK_HOME = '/tmp/custom-sdk-home';
  try { assert.equal(daemon.defaultInstanceRoot(), '/tmp/custom-sdk-home'); }
  finally { if (saved === undefined) delete process.env.CTENO_SDK_HOME; else process.env.CTENO_SDK_HOME = saved; }
});

test('daemon environment strips everything a Cteno app could leak', () => {
  const layout = daemon.instanceLayout('/tmp/r');
  const binary = { path: '/x/bin/cteno-host-cli', binDir: '/x/bin', resourceDir: '/x', version: '1', source: 'package' };
  const env = daemon.daemonEnvironment(layout, binary, {
    PATH: '/usr/bin', HOME: '/u',
    CTENO_APP_DATA_DIR: '/gui/data', CTENO_HOST_ROOT: '/gui/run', cteno_env: 'dev',
    CTENO_HAPPY_SERVER_URL: 'https://cloud', EXPO_PUBLIC_CTENO_X: '1',
    SECRET_VAULT_DIR: '/gui/vault', FNOX_AGE_KEY: 'k', FNOX_AGE_KEY_FILE: '/k',
  });
  assert.equal(env.HOME, '/u');
  assert.ok(env.PATH.startsWith('/x/bin'));
  assert.equal(env.CTENO_ISOLATED_ROOT, '/tmp/r');
  assert.equal(env.CTENO_APP_DATA_DIR, layout.dataDir);
  assert.equal(env.CTENO_HOST_ROOT, layout.hostRoot);
  assert.equal(env.CTENO_ENV, 'host');
  assert.equal(env.CTENO_SDK_MANAGED, '1');
  for (const k of ['CTENO_HAPPY_SERVER_URL', 'cteno_env', 'EXPO_PUBLIC_CTENO_X', 'SECRET_VAULT_DIR', 'FNOX_AGE_KEY', 'FNOX_AGE_KEY_FILE']) {
    assert.equal(env[k], undefined, k);
  }
  const withExtra = daemon.daemonEnvironment(layout, binary, {}, { CTENO_HAPPY_SERVER_URL: 'https://mine' });
  assert.equal(withExtra.CTENO_HAPPY_SERVER_URL, 'https://mine');
});

test('stopDaemon does not miss a daemon that is handing over to its next self @os-all', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'sdk-'));
  try {
    assert.equal(await daemon.stopDaemon({ home, timeoutMs: 300 }), false);
    const { dataDir } = daemon.instanceLayout(home);
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'host.owner.lock.next'), `${process.pid} 1\n`);
    await assert.rejects(daemon.stopDaemon({ home, timeoutMs: 300 }), { code: 'TIMEOUT' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('pipe name matches the Rust daemon test vectors', () => {
  assert.equal(daemon.isolatedPipeName(''), '\\\\.\\pipe\\cteno-sdk-cbf29ce484222325');
  assert.equal(daemon.isolatedPipeName('a'), '\\\\.\\pipe\\cteno-sdk-af63dc4c8601ec8c');
  assert.equal(daemon.isolatedPipeName('C:\\Users\\x\\AppData\\Local\\cteno-sdk', 'host'),
    '\\\\.\\pipe\\cteno-sdk-91d1e156813077ec-host');
});

test('upgrade only replaces a strictly older daemon', () => {
  assert.equal(daemon.compareVersions('2.10.10', '2.9.28'), 1);
  assert.equal(daemon.compareVersions('2.10.10', '2.10.10'), 0);
  assert.equal(daemon.compareVersions('2.12.0', '2.12.1-rc.1'), -1);
  assert.equal(daemon.compareVersions('2.12.1-rc.1', '2.12.1-rc.4'), -1);
  assert.equal(daemon.compareVersions('2.12.1-rc.4', '2.12.1-rc.10'), -1);
  assert.equal(daemon.compareVersions('2.12.1-rc.10', '2.12.1'), -1);
  assert.equal(daemon.compareVersions('2.12.1-alpha.1', '2.12.1-beta.1'), -1);
  assert.equal(daemon.compareVersions('2.12.1+build.1', '2.12.1+build.2'), 0);
  assert.equal(daemon.compareVersions('2.12.1-rc.1+sha.1', '2.12.1'), -1);
  assert.equal(daemon.needsUpgrade('2.10.9', '2.10.10'), true);
  assert.equal(daemon.needsUpgrade('2.12.1-rc.4', '2.12.1-rc.10'), true);
  assert.equal(daemon.needsUpgrade('2.12.1-rc.10', '2.12.1'), true);
  assert.equal(daemon.needsUpgrade('2.12.1', '2.12.1-rc.10'), false);
  assert.equal(daemon.needsUpgrade('2.10.10', '2.10.10'), false);
  assert.equal(daemon.needsUpgrade('2.11.0', '2.10.10'), false);
  assert.equal(daemon.needsUpgrade(null, '2.10.10'), true);
  assert.equal(daemon.needsUpgrade('2.10.9', null), false);
});

test('lockHeld: live pid holds, dead pid or garbage does not @os-all', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'cteno-lock-'));
  const lock = join(dir, 'host.lock');
  assert.equal(daemon.lockHeld(lock), false);
  writeFileSync(lock, `${process.pid}\n`);
  assert.equal(daemon.lockHeld(lock), true);
  writeFileSync(lock, '2147483646\n');
  assert.equal(daemon.lockHeld(lock), false);
  writeFileSync(lock, 'junk');
  assert.equal(daemon.lockHeld(lock), false);
});

test('over-long daemon home fails at once with CONFIG, bytes and the limit @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdko-'));
  const spawnedFlag = join(dir, 'spawned');
  const fake = join(dir, 'cteno-host-cli');
  writeFileSync(fake, `#!/bin/sh\necho 1 > ${JSON.stringify(spawnedFlag)}\nexit 0\n`);
  chmodSync(fake, 0o755);
  const home = join('/tmp', 'x'.repeat(130));
  const saved = process.env.CTENO_SDK_DAEMON_PATH;
  process.env.CTENO_SDK_DAEMON_PATH = fake;
  try {
    await assert.rejects(daemon.ensureDaemon({ home, startTimeoutMs: 20_000 }), error => {
      assert.equal(error.code, 'CONFIG');
      assert.match(error.message, /socket path .*host\.host\.sock is \d+ bytes, max 10[37]/);
      return true;
    });
    assert.equal(existsSync(spawnedFlag), false, 'must fail before spawning daemon or waiting for startTimeoutMs');
  } finally {
    if (saved === undefined) delete process.env.CTENO_SDK_DAEMON_PATH; else process.env.CTENO_SDK_DAEMON_PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(daemon.socketPathLimit('darwin'), 103);
  assert.equal(daemon.socketPathLimit('linux'), 107);
  assert.equal(daemon.socketPathLimit('win32'), null);
});

test('a daemon that prints CTENO_DAEMON_FATAL and exits fails ensureDaemon fast with that line @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdkf-'));
  const fake = join(dir, 'cteno-host-cli');
  // 200 lines of startup chatter with the fatal line in the middle: a 2000
  // byte tail alone would lose it.
  writeFileSync(fake, [
    '#!/bin/sh',
    'i=0; while [ $i -lt 90 ]; do echo "[inbox] startup chatter line $i"; i=$((i+1)); done',
    'echo "[LocalRPC] Failed to bind /x/run/host.host.sock: Address already in use" ',
    'echo "CTENO_DAEMON_FATAL bind_failed: Failed to bind /x/run/host.host.sock: Address already in use" >&2',
    'i=0; while [ $i -lt 110 ]; do echo "[scheduler] more chatter $i"; i=$((i+1)); done',
    'exit 78',
  ].join('\n'));
  chmodSync(fake, 0o755);
  const saved = process.env.CTENO_SDK_DAEMON_PATH;
  process.env.CTENO_SDK_DAEMON_PATH = fake;
  try {
    await assert.rejects(daemon.ensureDaemon({ home: join(dir, 'h'), startTimeoutMs: 20_000 }), error => {
      assert.equal(error.code, 'TRANSPORT');
      assert.match(error.message, /CTENO_DAEMON_FATAL bind_failed: Failed to bind \/x\/run\/host\.host\.sock: Address already in use/);
      return true;
    });
  } finally {
    if (saved === undefined) delete process.env.CTENO_SDK_DAEMON_PATH; else process.env.CTENO_SDK_DAEMON_PATH = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-user tenancy maps to the daemon flag environment and refuses half configs', () => {
  const t = { mode: 'multi-user', tenantKeys: '/k.json', daemonId: 'd1', nodeId: 'n1' };
  assert.deepEqual(daemon.tenancyEnvironment(t), {
    CTENO_TENANCY: 'multi-user', CTENO_TENANT_AUTH: 'required',
    CTENO_TENANT_KEYS: '/k.json', CTENO_DAEMON_ID: 'd1', CTENO_NODE_ID: 'n1',
  });
  const full = daemon.tenancyEnvironment({ ...t, maxConcurrentTurns: 5, maxQueuedTurns: 30,
    scenarioLimits: { 'code-video': 1 }, spaceBinding: '/b.json', osPerSpace: 'required' });
  assert.equal(full.CTENO_SCENARIO_LIMITS, '{"code-video":1}');
  assert.equal(full.CTENO_OS_PER_SPACE, 'required');
  assert.throws(() => daemon.tenancyEnvironment({ ...t, nodeId: '' }), /nodeId/);
  assert.throws(() => daemon.tenancyEnvironment({ ...t, osPerSpace: 'required' }), /spaceBinding/);
  assert.throws(() => daemon.tenancyEnvironment({ ...t, maxConcurrentTurns: 0 }), /positive/);
  assert.throws(() => daemon.tenancyEnvironment({ ...t, mode: 'shared' }), /tenancy mode/);
});

test('single-user daemon environment carries no tenancy variable', () => {
  const layout = daemon.instanceLayout('/tmp/r');
  const binary = { path: '/x/bin/cteno-host-cli', binDir: '/x/bin', resourceDir: '/x', version: '1', source: 'package' };
  const env = daemon.daemonEnvironment(layout, binary, { CTENO_TENANCY: 'multi-user', PATH: '/usr/bin' });
  assert.equal(env.CTENO_TENANCY, undefined, 'an inherited CTENO_TENANCY never turns a desktop daemon multi-user');
});

async function startReadinessServer(socketPath, state) {
  const { createServer } = await import('node:net');
  const { mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  mkdirSync(dirname(socketPath), { recursive: true });
  const connections = new Set();
  const machineId = state.machineId ?? 'cteno-test-machine';
  let connectionCount = 0;
  const server = createServer(socket => {
    socket.on('error', () => {});
    connectionCount += 1;
    if (state.dropConnections && connectionCount <= state.dropConnections) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        const reply = payload => socket.write(JSON.stringify({ requestId: req.requestId, ...payload }) + '\n');
        const method = req.method;
        if (method === 'list-local-rpc-methods') {
          reply({ result: { machineId, methods: state.methods } });
        } else if (method === '__rpc.hello') {
          reply({ result: { daemon_version: state.version ?? '2.15.1' } });
        } else if (method === 'ping' || method === `${machineId}:ping`) {
          const pong = typeof state.ping === 'function' ? state.ping() : state.ping;
          reply({ result: pong });
          state.onPing?.();
        } else if (method === 'list_available_vendors' || method === `${machineId}:list_available_vendors`) {
          const res = typeof state.vendors === 'function' ? state.vendors() : state.vendors;
          if (res?.error) reply({ error: res.error });
          else reply({ result: res ?? { vendors: [{ name: 'cteno', available: true }] } });
          state.onVendors?.();
        } else {
          reply({ error: `Unknown method: ${method}` });
        }
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    async close() {
      for (const s of connections) s.destroy();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

test('ensureDaemon waits on spawn until ping.bootComplete and list_available_vendors succeed @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { createServer } = await import('node:net');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdkr-'));
  const home = join(dir, 'h');
  const ctlPath = join(dir, 'ctl.sock');
  const scriptPath = join(dir, 'fake-daemon.mjs');
  const wrapperPath = join(dir, 'cteno-host-cli');

  writeFileSync(scriptPath, `
import { createServer, createConnection } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const hostRoot = process.env.CTENO_HOST_ROOT;
const sockPath = join(hostRoot, 'host.host.sock');
mkdirSync(hostRoot, { recursive: true });
const state = { bootComplete: false, startupSucceeded: false, vendorsReady: false };
const ctl = createConnection(process.env.FAKE_CTL_SOCK);
let ctlBuf = '';
ctl.on('data', chunk => {
  ctlBuf += chunk;
  let i;
  while ((i = ctlBuf.indexOf('\\n')) >= 0) {
    const cmd = ctlBuf.slice(0, i).trim();
    ctlBuf = ctlBuf.slice(i + 1);
    if (cmd === 'boot_complete') { state.bootComplete = true; state.startupSucceeded = true; }
    if (cmd === 'vendors_ready') { state.vendorsReady = true; }
    if (cmd === 'exit') process.exit(0);
  }
});
const machineId = 'cteno-spawn-test';
const server = createServer(socket => {
  let buf = '';
  socket.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const reply = p => socket.write(JSON.stringify({ requestId: req.requestId, ...p }) + '\\n');
      if (req.method === 'list-local-rpc-methods') {
        reply({ result: { machineId, methods: ['ping', machineId + ':ping', machineId + ':list_available_vendors', machineId + ':create-thread'] } });
      } else if (req.method === '__rpc.hello') {
        reply({ result: { daemon_version: '2.15.1' } });
      } else if (req.method === 'ping' || req.method === machineId + ':ping') {
        reply({ result: { ok: true, pid: process.pid, version: '2.15.1', bootComplete: state.bootComplete, ending: false, startupSucceeded: state.startupSucceeded } });
        if (!state.bootComplete) ctl.write('ping_booting\\n');
      } else if (req.method === 'list_available_vendors' || req.method === machineId + ':list_available_vendors') {
        if (!state.vendorsReady) {
          reply({ error: 'ExecutorRegistry not installed' });
          ctl.write('vendors_not_ready\\n');
        } else {
          reply({ result: { vendors: [{ name: 'cteno', available: true }] } });
        }
      } else {
        reply({ error: 'Unknown method: ' + req.method });
      }
    }
  });
});
server.listen(sockPath);
`);
  writeFileSync(wrapperPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(wrapperPath, 0o755);

  let childCtl = null;
  let onEvent = null;
  const events = [];
  const ctlServer = createServer(sock => {
    childCtl = sock;
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const ev = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (ev) { events.push(ev); onEvent?.(); }
      }
    });
  });
  await new Promise(resolve => ctlServer.listen(ctlPath, resolve));
  const waitForEvent = (name, earlyPromise) => new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => { if (!done) { done = true; onEvent = null; clearTimeout(timer); fn(arg); } };
    const check = () => { if (events.includes(name)) finish(resolve); };
    const timer = setTimeout(() => finish(reject, new Error(`timed out waiting for child event ${name}; seen: ${events.join(',')}`)), 5000);
    earlyPromise?.then(
      () => finish(reject, new Error(`ensureDaemon resolved before child event ${name}; seen: ${events.join(',')}`)),
      err => finish(reject, err),
    );
    onEvent = check;
    check();
  });

  const saved = process.env.CTENO_SDK_DAEMON_PATH;
  process.env.CTENO_SDK_DAEMON_PATH = wrapperPath;
  let childPid = null;
  try {
    let settled = false;
    const ensuring = daemon.ensureDaemon({ home, startTimeoutMs: 10_000, env: { FAKE_CTL_SOCK: ctlPath } })
      .then(h => { settled = true; return h; });
    await waitForEvent('ping_booting', ensuring);
    assert.equal(settled, false, 'ensureDaemon must not resolve while ping.bootComplete is false');
    childCtl.write('boot_complete\n');

    await waitForEvent('vendors_not_ready', ensuring);
    assert.equal(settled, false, 'ensureDaemon must not resolve while list_available_vendors fails');
    childCtl.write('vendors_ready\n');

    const handle = await ensuring;
    childPid = handle.pid;
    assert.equal(handle.started, true);
    assert.ok(handle.pid && handle.pid > 0);
  } finally {
    if (saved === undefined) delete process.env.CTENO_SDK_DAEMON_PATH; else process.env.CTENO_SDK_DAEMON_PATH = saved;
    try { childCtl?.write('exit\n'); } catch { /* ignore */ }
    if (childPid) { try { process.kill(childPid, 'SIGTERM'); } catch { /* ignore */ } }
    childCtl?.destroy();
    await new Promise(resolve => ctlServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureDaemon waits when attaching to an already-running booting daemon (started: false) @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdka-'));
  const home = join(dir, 'h');
  const layout = daemon.instanceLayout(home);
  const machineId = 'cteno-attach-test';
  let settled = false;
  let bootComplete = false;
  let vendorsReady = false;
  let sawBootingPing = false;
  let sawNotReadyVendors = false;

  const srv = await startReadinessServer(layout.endpoint, {
    machineId,
    methods: ['ping', `${machineId}:ping`, `${machineId}:list_available_vendors`],
    ping: () => ({ ok: true, pid: process.pid, version: '2.15.1', bootComplete, ending: false, startupSucceeded: bootComplete }),
    onPing: () => {
      if (!bootComplete) {
        assert.equal(settled, false, 'must stay pending while ping.bootComplete=false');
        sawBootingPing = true;
        bootComplete = true;
      }
    },
    vendors: () => (vendorsReady ? { vendors: [{ name: 'cteno', available: true }] } : { error: 'ExecutorRegistry not installed' }),
    onVendors: () => {
      if (!vendorsReady) {
        assert.equal(settled, false, 'must stay pending while list_available_vendors fails');
        sawNotReadyVendors = true;
        vendorsReady = true;
      }
    },
  });

  const savedKeep = process.env.CTENO_SDK_KEEP_DAEMON;
  process.env.CTENO_SDK_KEEP_DAEMON = '1';
  try {
    const handle = await daemon.ensureDaemon({ home, startTimeoutMs: 5000 }).then(h => { settled = true; return h; });
    assert.equal(handle.started, false);
    assert.equal(handle.version, '2.15.1');
    assert.equal(sawBootingPing, true);
    assert.equal(sawNotReadyVendors, true);
  } finally {
    if (savedKeep === undefined) delete process.env.CTENO_SDK_KEEP_DAEMON; else process.env.CTENO_SDK_KEEP_DAEMON = savedKeep;
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureDaemon fails fast when ping reports startupSucceeded=false with startupError @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdke-'));
  const home = join(dir, 'h');
  const layout = daemon.instanceLayout(home);
  const machineId = 'cteno-fail-test';
  const srv = await startReadinessServer(layout.endpoint, {
    machineId,
    methods: ['ping', `${machineId}:ping`, `${machineId}:list_available_vendors`],
    ping: () => ({ ok: true, pid: process.pid, version: '2.15.1', bootComplete: true, ending: false, startupSucceeded: false, startupError: 'profile store corrupt' }),
    vendors: () => ({ error: 'ExecutorRegistry not installed' }),
  });

  const savedKeep = process.env.CTENO_SDK_KEEP_DAEMON;
  process.env.CTENO_SDK_KEEP_DAEMON = '1';
  const t0 = Date.now();
  try {
    await assert.rejects(daemon.ensureDaemon({ home, startTimeoutMs: 20_000 }), error => {
      assert.equal(error.code, 'TRANSPORT');
      assert.match(error.message, /profile store corrupt/);
      return true;
    });
    assert.ok(Date.now() - t0 < 20_000, 'must fail fast without waiting out startTimeoutMs');
  } finally {
    if (savedKeep === undefined) delete process.env.CTENO_SDK_KEEP_DAEMON; else process.env.CTENO_SDK_KEEP_DAEMON = savedKeep;
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureDaemon does not attach to an ending daemon and spawns a fresh one once it exits @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdkx-'));
  const home = join(dir, 'h');
  const layout = daemon.instanceLayout(home);
  const machineId = 'cteno-ending-test';
  let settled = false;
  let endingClosed = false;

  const scriptPath = join(dir, 'ready-daemon.mjs');
  const wrapperPath = join(dir, 'cteno-host-cli');
  writeFileSync(scriptPath, `
import { createServer } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const hostRoot = process.env.CTENO_HOST_ROOT;
mkdirSync(hostRoot, { recursive: true });
const m = 'cteno-replacement';
const server = createServer(socket => {
  let buf = '';
  socket.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\\n')) >= 0) {
      const req = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const reply = p => socket.write(JSON.stringify({ requestId: req.requestId, ...p }) + '\\n');
      if (req.method === 'list-local-rpc-methods') reply({ result: { machineId: m, methods: ['ping', m + ':list_available_vendors'] } });
      else if (req.method === '__rpc.hello') reply({ result: { daemon_version: '2.15.1' } });
      else if (req.method === 'ping') reply({ result: { ok: true, pid: process.pid, version: '2.15.1', bootComplete: true, ending: false, startupSucceeded: true } });
      else if (req.method === m + ':list_available_vendors') reply({ result: { vendors: [{ name: 'cteno', available: true }] } });
      else if (req.method === '__rpc.shutdown') { reply({ result: { ok: true } }); setImmediate(() => process.exit(0)); }
      else reply({ error: 'Unknown method: ' + req.method });
    }
  });
});
server.listen(join(hostRoot, 'host.host.sock'));
`);
  writeFileSync(wrapperPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
  chmodSync(wrapperPath, 0o755);

  const endingSrv = await startReadinessServer(layout.endpoint, {
    machineId,
    methods: ['ping', `${machineId}:list_available_vendors`],
    ping: () => ({ ok: true, pid: process.pid, version: '2.15.1', bootComplete: true, ending: true, startupSucceeded: true }),
    onPing: () => {
      if (!endingClosed) {
        assert.equal(settled, false, 'must not attach while ping.ending=true');
        endingClosed = true;
        void endingSrv.close().then(() => rmSync(layout.endpoint, { force: true })).catch(() => {});
      }
    },
    vendors: () => ({ vendors: [{ name: 'cteno', available: true }] }),
  });

  const savedBin = process.env.CTENO_SDK_DAEMON_PATH;
  const savedKeep = process.env.CTENO_SDK_KEEP_DAEMON;
  process.env.CTENO_SDK_DAEMON_PATH = wrapperPath;
  process.env.CTENO_SDK_KEEP_DAEMON = '1';
  let childPid = null;
  try {
    const handle = await daemon.ensureDaemon({ home, startTimeoutMs: 10_000 }).then(h => { settled = true; return h; });
    childPid = handle.pid;
    assert.equal(endingClosed, true);
    assert.equal(handle.started, true, 'must spawn a replacement daemon after ending daemon exits');
  } finally {
    if (savedBin === undefined) delete process.env.CTENO_SDK_DAEMON_PATH; else process.env.CTENO_SDK_DAEMON_PATH = savedBin;
    if (savedKeep === undefined) delete process.env.CTENO_SDK_KEEP_DAEMON; else process.env.CTENO_SDK_KEEP_DAEMON = savedKeep;
    if (childPid) { try { process.kill(childPid, 'SIGTERM'); } catch { /* ignore */ } }
    await endingSrv.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureDaemon timeout message states the exact pending readiness condition @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const savedKeep = process.env.CTENO_SDK_KEEP_DAEMON;
  process.env.CTENO_SDK_KEEP_DAEMON = '1';
  const cases = [
    {
      name: 'bootComplete=false',
      ping: { ok: true, pid: 1, version: '2.15.1', bootComplete: false, ending: false, startupSucceeded: false },
      vendors: { error: 'ExecutorRegistry not installed' },
      expect: /ping\.bootComplete=false/,
    },
    {
      name: 'ending=true',
      ping: { ok: true, pid: 1, version: '2.15.1', bootComplete: true, ending: true, startupSucceeded: true },
      vendors: { vendors: [] },
      expect: /ping\.ending=true/,
    },
    {
      name: 'list_available_vendors error',
      ping: { ok: true, pid: 1, version: '2.15.1', bootComplete: true, ending: false, startupSucceeded: true },
      vendors: { error: 'ExecutorRegistry not installed' },
      expect: /list_available_vendors.*ExecutorRegistry not installed/,
    },
  ];
  try {
    for (const c of cases) {
      const dir = mkdtempSync(join(tmpdir(), 'sdkt-'));
      const home = join(dir, 'h');
      const layout = daemon.instanceLayout(home);
      const srv = await startReadinessServer(layout.endpoint, {
        machineId: 'm1',
        methods: ['ping', 'm1:list_available_vendors'],
        ping: c.ping,
        vendors: c.vendors,
      });
      try {
        await assert.rejects(daemon.ensureDaemon({ home, startTimeoutMs: 250 }), error => {
          assert.equal(error.code, 'TIMEOUT', c.name);
          assert.match(error.message, c.expect, c.name);
          return true;
        });
      } finally {
        await srv.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    if (savedKeep === undefined) delete process.env.CTENO_SDK_KEEP_DAEMON; else process.env.CTENO_SDK_KEEP_DAEMON = savedKeep;
  }
});

test('ensureDaemon stays backwards-compatible with legacy daemons lacking ping/vendors or bootComplete @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const savedKeep = process.env.CTENO_SDK_KEEP_DAEMON;
  process.env.CTENO_SDK_KEEP_DAEMON = '1';
  try {
    for (const cfg of [
      { methods: [], ping: null },
      { methods: ['ping'], ping: { ok: true } },
    ]) {
      const dir = mkdtempSync(join(tmpdir(), 'sdkl-'));
      const home = join(dir, 'h');
      const layout = daemon.instanceLayout(home);
      const srv = await startReadinessServer(layout.endpoint, {
        machineId: 'm-legacy',
        methods: cfg.methods,
        ping: cfg.ping,
      });
      try {
        const handle = await daemon.ensureDaemon({ home, startTimeoutMs: 2000 });
        assert.equal(handle.started, false);
      } finally {
        await srv.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    if (savedKeep === undefined) delete process.env.CTENO_SDK_KEEP_DAEMON; else process.env.CTENO_SDK_KEEP_DAEMON = savedKeep;
  }
});

test('ensureDaemon lock-race loser waits for booting winner and reports TIMEOUT with pending state on deadline @os-unix', { skip: process.platform === 'win32' }, async () => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'sdkw-'));
  const home = join(dir, 'h');
  const layout = daemon.instanceLayout(home);
  // Use a pre-existing OS binary that exits 0 immediately (simulating a daemon
  // that lost the host-lock race) without paying macOS first-exec provenance
  // latency on a newly written script under CI load.
  const loserBin = ['/usr/bin/true', '/bin/true'].find(p => existsSync(p));
  assert.ok(loserBin, 'expected /usr/bin/true or /bin/true on Unix');

  const savedBin = process.env.CTENO_SDK_DAEMON_PATH;
  process.env.CTENO_SDK_DAEMON_PATH = loserBin;
  let winnerPings = 0;
  // Drop the initial pre-spawn probe so ensureDaemon enters the spawn path
  // (not the attach path), then answer subsequent probes as a booting winner
  // that never finishes bootComplete before the 400ms deadline.
  const winnerSrv = await startReadinessServer(layout.endpoint, {
    machineId: 'm-win',
    dropConnections: 1,
    methods: ['ping', 'm-win:list_available_vendors'],
    ping: { ok: true, pid: process.pid, version: '2.15.1', bootComplete: false, ending: false, startupSucceeded: false },
    onPing: () => { winnerPings += 1; },
    vendors: { error: 'ExecutorRegistry not installed' },
  });
  try {
    await assert.rejects(daemon.ensureDaemon({ home, startTimeoutMs: 400 }), error => {
      assert.equal(error.code, 'TIMEOUT', `expected TIMEOUT (not TRANSPORT exited), got ${error.code}: ${error.message}`);
      assert.match(error.message, /ping\.bootComplete=false/);
      return true;
    });
    assert.equal(existsSync(layout.logFile), true, 'ensureDaemon must have entered the spawn path');
    assert.ok(winnerPings >= 1, 'ensureDaemon must have probed the booting winner after losing the lock race');
  } finally {
    if (savedBin === undefined) delete process.env.CTENO_SDK_DAEMON_PATH; else process.env.CTENO_SDK_DAEMON_PATH = savedBin;
    await winnerSrv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
