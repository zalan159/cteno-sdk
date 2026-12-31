/**
 * The SDK's own daemon.
 *
 * `@cteno/sdk` ships a headless `cteno-host-cli` per platform (as an optional
 * dependency `@cteno/sdk-<os>-<arch>`, the esbuild/biome pattern). `open()`
 * attaches to the instance this user already started, or starts one.
 *
 * The instance is ISOLATED from an installed Cteno desktop app, by
 * construction rather than by convention:
 *
 * - data, host root (socket), logs, home data (chat/memory/skills) and the
 *   vault all live under one instance root, `CTENO_ISOLATED_ROOT`, which the
 *   daemon honours as a single switch;
 * - the daemon runs in local mode (`CTENO_ENV=host`), never logs in, and gets
 *   no cloud server URL unless the caller supplies one;
 * - discovery never scans the app's `.d*` host roots. Reaching any daemon
 *   other than the SDK's own takes an explicit `socketPath`.
 *
 * Lifetime: the daemon is detached and shared by every SDK process of the
 * same instance root (like a language server). It stays up after your
 * process exits so the next `open()` is instant; `stopDaemon()` ends it.
 * Concurrent first starts are serialised by the daemon's own host lock: the
 * loser exits and both callers attach to the winner.
 *
 * Upgrade: a running daemon OLDER than the bundled one is stopped and the
 * bundled one started; an equal or newer one is kept. `CTENO_SDK_KEEP_DAEMON=1`
 * always keeps the running daemon.
 */
import { spawn } from 'node:child_process';
import { compareSemver } from './semver.js';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, platform as osPlatform, arch as osArch } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { connectNodeIpc } from './node.js';
import { SdkError } from './index.js';

/** Platform package for a Node `process.platform`/`process.arch` pair. */
export function platformPackageName(platform: string = osPlatform(), arch: string = osArch()): string | null {
  const key = `${platform}-${arch}`;
  return PLATFORM_PACKAGES[key] ?? null;
}

const PLATFORM_PACKAGES: Record<string, string> = {
  'darwin-arm64': '@cteno/sdk-darwin-arm64',
  'darwin-x64': '@cteno/sdk-darwin-x64',
  'linux-x64': '@cteno/sdk-linux-x64',
  'linux-arm64': '@cteno/sdk-linux-arm64',
  'win32-x64': '@cteno/sdk-win32-x64',
};

/** Where the bundled daemon came from, for diagnostics. */
export interface DaemonBinary {
  /** Absolute path to `cteno-host-cli[.exe]`. */
  path: string;
  /** Directory holding the binary and its sidecars (`rg`, `cteno-wiki`, …). */
  binDir: string;
  /** Resource root with `tools/`, `skills/`, `agents/`. */
  resourceDir: string;
  /** Daemon version the platform package declares. */
  version: string | null;
  source: 'env' | 'package';
}

/**
 * Locate the bundled daemon.
 *
 * `CTENO_SDK_DAEMON_PATH` wins (a custom build, or an air-gapped install that
 * ships the binary separately); otherwise the platform package npm installed.
 */
export function resolveDaemonBinary(): DaemonBinary {
  const exe = osPlatform() === 'win32' ? 'cteno-host-cli.exe' : 'cteno-host-cli';
  const explicit = process.env.CTENO_SDK_DAEMON_PATH;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new SdkError('TRANSPORT', `CTENO_SDK_DAEMON_PATH points at a missing file: ${explicit}`);
    }
    const binDir = dirname(explicit);
    const root = existsSync(join(binDir, '..', 'skills')) ? join(binDir, '..') : binDir;
    return { path: explicit, binDir, resourceDir: root, version: null, source: 'env' };
  }
  const name = platformPackageName();
  if (!name) {
    throw new SdkError('TRANSPORT',
      `No bundled Cteno daemon for ${osPlatform()}-${osArch()}. Supported: ${Object.keys(PLATFORM_PACKAGES).join(', ')}. ` +
      'Set CTENO_SDK_DAEMON_PATH to a cteno-host-cli you built, or pass socketPath to use a daemon you run yourself.');
  }
  const require = createRequire(import.meta.url);
  let manifestPath: string;
  try {
    manifestPath = require.resolve(`${name}/package.json`);
  } catch {
    throw new SdkError('TRANSPORT',
      `The platform package ${name} is not installed. It is an optional dependency of @cteno/sdk; ` +
      'reinstall without --no-optional / --omit=optional, or install it explicitly: npm install ' + name);
  }
  const root = dirname(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string; cteno?: { daemonVersion?: string } };
  const binDir = join(root, 'bin');
  const path = join(binDir, exe);
  if (!existsSync(path)) {
    throw new SdkError('TRANSPORT', `${name} is installed but has no ${exe} (corrupt install?): ${path}`);
  }
  return { path, binDir, resourceDir: root, version: manifest.cteno?.daemonVersion ?? manifest.version ?? null, source: 'package' };
}

/**
 * Root of the SDK's daemon instance. One root = one daemon.
 *
 * Deliberately NOT the desktop app's directory (`~/Library/Application
 * Support/com.cteno-host.gui`, `%APPDATA%\com.cteno-host.gui`, …): this root
 * holds the SDK daemon's own database, machine id, credentials and sockets.
 */
export function defaultInstanceRoot(): string {
  if (process.env.CTENO_SDK_HOME) return process.env.CTENO_SDK_HOME;
  const home = homedir();
  switch (osPlatform()) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'cteno-sdk');
    case 'win32':
      return join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'cteno-sdk');
    default:
      return join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'cteno-sdk');
  }
}

/** Fixed layout under an instance root. The daemon reads the same three env vars. */
export interface InstanceLayout {
  root: string;
  /** `CTENO_APP_DATA_DIR`: db, profiles.json, machine_id.txt, auth.json. */
  dataDir: string;
  /** `CTENO_HOST_ROOT`: the owner socket and lock files. */
  hostRoot: string;
  /** Daemon stdout/stderr. */
  logFile: string;
  /** Owner endpoint the daemon binds (Unix socket path or Windows pipe name). */
  endpoint: string;
}

/** Endpoint tag of `CTENO_ENV=host`; the socket is `host.host.sock`. */
const ENV_TAG = 'host';

export function instanceLayout(root: string = defaultInstanceRoot()): InstanceLayout {
  const dataDir = join(root, 'data');
  const hostRoot = join(root, 'run');
  return {
    root,
    dataDir,
    hostRoot,
    logFile: join(root, 'logs', 'daemon.log'),
    endpoint: osPlatform() === 'win32' ? isolatedPipeName(root, ENV_TAG) : join(hostRoot, `host.${ENV_TAG}.sock`),
  };
}

/**
 * Windows pipe name of an isolated instance. Mirrors the daemon's
 * `isolated_pipe_name` (FNV-1a 64 of the root string): pipes share one
 * machine-wide namespace, so the root has to be in the name.
 */
export function isolatedPipeName(root: string, envTag = ''): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(root, 'utf8')) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  const hex = hash.toString(16).padStart(16, '0');
  return envTag ? `\\\\.\\pipe\\cteno-sdk-${hex}-${envTag}` : `\\\\.\\pipe\\cteno-sdk-${hex}`;
}

export interface DaemonOptions {
  /** Instance root. Default: {@link defaultInstanceRoot}. */
  home?: string;
  /** How long to wait for a freshly spawned daemon to answer. Default 60s. */
  startTimeoutMs?: number;
  /**
   * Extra environment for a daemon this call starts (ignored when attaching
   * to one that is already running). Useful for `CTENO_HAPPY_SERVER_URL`
   * when you deliberately want cloud features.
   */
  env?: Record<string, string>;
  /**
   * Multi-user mode (docs/design/public-agents-node-protocol.md §6). Omit for
   * the default single-user daemon. When set, the daemon verifies a tenant
   * assertion on every call and refuses to start if the configuration is
   * incomplete.
   */
  tenancy?: MultiUserTenancy;
  signal?: AbortSignal;
}

/** `--tenancy=multi-user --tenant-auth=required` and its knobs (protocol §6.1). */
export interface MultiUserTenancy {
  mode: 'multi-user';
  /** Path of the tenant-assertion public key set (JSON, protocol §6.2). */
  tenantKeys: string;
  /** Assertion audience: this daemon's id. */
  daemonId: string;
  /** Assertion audience: the node this daemon runs on. */
  nodeId: string;
  /** Default `public`. */
  tenantId?: string;
  /** Global hard cap on running turns. Default 5. */
  maxConcurrentTurns?: number;
  /** Bounded FIFO behind the cap; full = `busy`. Default 30. */
  maxQueuedTurns?: number;
  /** Per-scenario caps. Default `{"code-video": 1}`. */
  scenarioLimits?: Record<string, number>;
  /** Heavy pool: the one space this daemon serves (`{"spaceId", "ownerType"}` file). */
  spaceBinding?: string;
  /** Heavy pool: prove OS isolation at start (needs `spaceBinding`). */
  osPerSpace?: 'off' | 'required';
}

/** Environment a multi-user daemon reads its configuration from. */
export function tenancyEnvironment(t: MultiUserTenancy): Record<string, string> {
  if (t.mode !== 'multi-user') throw new SdkError('CONFIG', `unknown tenancy mode '${String(t.mode)}'`);
  for (const [k, v] of [['tenantKeys', t.tenantKeys], ['daemonId', t.daemonId], ['nodeId', t.nodeId]] as const) {
    if (typeof v !== 'string' || !v.trim()) throw new SdkError('CONFIG', `tenancy.${k} is required for multi-user mode`);
  }
  if (t.osPerSpace === 'required' && !t.spaceBinding) {
    throw new SdkError('CONFIG', 'tenancy.osPerSpace=required needs tenancy.spaceBinding');
  }
  const positive = (name: string, n: number | undefined) => {
    if (n === undefined) return undefined;
    if (!Number.isInteger(n) || n < 1) throw new SdkError('CONFIG', `tenancy.${name} must be a positive integer`);
    return String(n);
  };
  const env: Record<string, string | undefined> = {
    CTENO_TENANCY: 'multi-user',
    CTENO_TENANT_AUTH: 'required',
    CTENO_TENANT_KEYS: t.tenantKeys,
    CTENO_DAEMON_ID: t.daemonId,
    CTENO_NODE_ID: t.nodeId,
    CTENO_TENANT_ID: t.tenantId,
    CTENO_MAX_CONCURRENT_TURNS: positive('maxConcurrentTurns', t.maxConcurrentTurns),
    CTENO_MAX_QUEUED_TURNS: positive('maxQueuedTurns', t.maxQueuedTurns),
    CTENO_SCENARIO_LIMITS: t.scenarioLimits ? JSON.stringify(t.scenarioLimits) : undefined,
    CTENO_SPACE_BINDING: t.spaceBinding,
    CTENO_OS_PER_SPACE: t.osPerSpace,
  };
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

export interface DaemonHandle {
  layout: InstanceLayout;
  binary: DaemonBinary | null;
  /** True when this call spawned the process; false when it attached. */
  started: boolean;
  pid: number | null;
  /** Version the daemon reports (`__rpc.hello` `daemon_version`), when known. */
  version: string | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findAdvertisedMethod(methods: unknown, bare: string): string | null {
  if (!Array.isArray(methods)) return null;
  if (methods.includes(bare)) return bare;
  const suffix = `:${bare}`;
  const scoped = methods.find((m): m is string => typeof m === 'string' && m.endsWith(suffix));
  return scoped ?? null;
}

function describeRpcError(error: unknown): string {
  if (error instanceof SdkError) {
    if (typeof error.detail === 'string' && error.detail.trim()) return error.detail.trim();
    if (error.detail instanceof Error && error.detail.message) return error.detail.message;
    if (isObject(error.detail) && typeof error.detail.message === 'string' && error.detail.message.trim()) {
      return error.detail.message.trim();
    }
    if (error.detail != null && typeof error.detail === 'object') {
      try { return JSON.stringify(error.detail); } catch { /* fall through */ }
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

type ProbeResult =
  | { status: 'unreachable'; reason: string }
  | { status: 'ready'; version: string | null }
  | { status: 'not-ready'; version: string | null; reason: string; ending: boolean }
  | { status: 'failed'; version: string | null; error: string };

/** Does something answer on this endpoint at all (even while shutting down)? Used by stopDaemon. */
async function socketAnswers(endpoint: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const transport = await connectNodeIpc(endpoint, { timeoutMs });
    try {
      await transport.request('list-local-rpc-methods', {}, { timeoutMs });
      return true;
    } finally {
      transport.close();
    }
  } catch {
    return false;
  }
}

/**
 * Probe a daemon endpoint for both liveness and startup readiness.
 *
 * Beyond `list-local-rpc-methods` + `__rpc.hello`, checks the daemon's two
 * read-only readiness signals when advertised:
 * - `ping` (Track A: `bootComplete && startupSucceeded && !ending`, failing
 *   fast on `startupSucceeded === false` with `startupError`);
 * - `list_available_vendors` (Track B: executor registry & local services).
 *
 * Backwards-compatible: daemons that do not advertise `ping` /
 * `list_available_vendors` (or whose `ping` omits `bootComplete`) are treated
 * as ready as soon as `list-local-rpc-methods` responds.
 */
async function probeEndpoint(
  endpoint: string,
  timeoutMs = 1500,
  options: { signal?: AbortSignal; readVersion?: boolean } = {},
): Promise<ProbeResult> {
  if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon readiness check cancelled');
  let transport;
  try {
    transport = await connectNodeIpc(endpoint, { timeoutMs, signal: options.signal });
  } catch (error) {
    if (options.signal?.aborted || (error instanceof SdkError && error.code === 'CANCELLED')) throw error;
    return { status: 'unreachable', reason: `socket unreachable: ${describeRpcError(error)}` };
  }
  try {
    let info: unknown;
    try {
      info = await transport.request('list-local-rpc-methods', {}, { timeoutMs, signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted || (error instanceof SdkError && error.code === 'CANCELLED')) throw error;
      return { status: 'unreachable', reason: `list-local-rpc-methods failed: ${describeRpcError(error)}` };
    }
    let version: string | null = null;
    if (options.readVersion !== false) {
      try {
        const hello = await transport.request('__rpc.hello', {}, { timeoutMs, signal: options.signal }) as { daemon_version?: unknown } | null;
        if (hello && typeof hello.daemon_version === 'string') version = hello.daemon_version;
      } catch { /* very old daemon: no version */ }
    }
    const methods = isObject(info) ? info.methods : null;

    const pingMethod = findAdvertisedMethod(methods, 'ping');
    if (pingMethod) {
      let pong: unknown;
      try {
        pong = await transport.request(pingMethod, {}, { timeoutMs, signal: options.signal });
      } catch (error) {
        if (options.signal?.aborted || (error instanceof SdkError && error.code === 'CANCELLED')) throw error;
        if (error instanceof SdkError && (error.code === 'CLOSED' || error.code === 'TRANSPORT')) {
          return { status: 'unreachable', reason: `ping failed: ${describeRpcError(error)}` };
        }
        return { status: 'not-ready', version, reason: `ping: ${describeRpcError(error)}`, ending: false };
      }
      if (isObject(pong)) {
        if (pong.ending === true) {
          return { status: 'not-ready', version, reason: 'ping.ending=true', ending: true };
        }
        if (typeof pong.bootComplete === 'boolean') {
          if (!pong.bootComplete) {
            return { status: 'not-ready', version, reason: 'ping.bootComplete=false', ending: false };
          }
          if (pong.startupSucceeded === false) {
            const startupError = typeof pong.startupError === 'string' && pong.startupError.trim()
              ? pong.startupError.trim()
              : 'daemon startup failed';
            return { status: 'failed', version, error: startupError };
          }
        }
      }
    }

    const vendorsMethod = findAdvertisedMethod(methods, 'list_available_vendors');
    if (vendorsMethod) {
      try {
        await transport.request(vendorsMethod, {}, { timeoutMs, signal: options.signal });
      } catch (error) {
        if (options.signal?.aborted || (error instanceof SdkError && error.code === 'CANCELLED')) throw error;
        if (error instanceof SdkError && (error.code === 'CLOSED' || error.code === 'TRANSPORT')) {
          return { status: 'unreachable', reason: `list_available_vendors failed: ${describeRpcError(error)}` };
        }
        return { status: 'not-ready', version, reason: `list_available_vendors: ${describeRpcError(error)}`, ending: false };
      }
    }

    return { status: 'ready', version };
  } finally {
    transport.close();
  }
}

/**
 * Wait until a daemon already listening at `endpoint` finishes startup.
 *
 * Fails immediately with TRANSPORT if nothing is listening on the first probe
 * or if `ping` reports `startupSucceeded === false`. Times out with the exact
 * readiness condition still pending.
 */
export async function waitForEndpointReady(
  endpoint: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const budget = () => Math.min(1500, Math.max(50, deadline - Date.now()));
  let res = await probeEndpoint(endpoint, budget(), { signal: options.signal, readVersion: false });
  if (res.status === 'ready') return;
  if (res.status === 'unreachable') {
    throw new SdkError('TRANSPORT', `Could not reach a Cteno daemon at ${endpoint} (${res.reason})`);
  }
  if (res.status === 'failed') {
    throw new SdkError('TRANSPORT', `Cteno daemon at ${endpoint} failed during startup: ${res.error}`);
  }
  let lastReason = res.reason;
  let sawEnding = res.ending;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon readiness wait cancelled');
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(50, remaining));
    if (Date.now() >= deadline) break;
    res = await probeEndpoint(endpoint, budget(), { signal: options.signal, readVersion: false });
    if (res.status === 'ready') return;
    if (res.status === 'failed') {
      throw new SdkError('TRANSPORT', `Cteno daemon at ${endpoint} failed during startup: ${res.error}`);
    }
    if (res.status === 'not-ready') {
      lastReason = res.reason;
      sawEnding = sawEnding || res.ending;
    } else {
      lastReason = sawEnding ? `socket unreachable after ping.ending=true (${res.reason})` : res.reason;
    }
  }
  throw new SdkError('TIMEOUT',
    `Cteno daemon at ${endpoint} did not become ready within ${timeoutMs}ms (last state: ${lastReason})`);
}

/**
 * Compare two SemVer 2.0.0 strings (`2.12.1-rc.4` < `2.12.1-rc.10` < `2.12.1`;
 * `+build` metadata ignored). Throws on invalid SemVer. Exported for tests.
 */
export function compareVersions(a: string, b: string): number {
  const res = compareSemver(a, b);
  if (res === null) {
    throw new Error(`Invalid SemVer comparison: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  return res;
}

/**
 * Should a running daemon be replaced by the bundled one? Only when it is
 * strictly OLDER (or reports no/unparseable version): a newer daemon already speaks every
 * RPC this SDK uses (backward compatibility), and replacing it would make two
 * SDK versions sharing one instance root restart each other forever.
 */
export function needsUpgrade(running: string | null, bundled: string | null): boolean {
  if (!bundled) return false;
  if (!running) return true;
  const cmp = compareSemver(running, bundled);
  if (cmp === null) return false;
  return cmp < 0;
}

/** Environment for the bundled daemon. Exported for tests. */
export function daemonEnvironment(
  layout: InstanceLayout,
  binary: DaemonBinary,
  base: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    // Nothing the parent inherited from a Cteno app may steer this daemon:
    // its data dir, host root, owner pid, vault, cloud URL, edition. The
    // daemon gets exactly the CTENO_* this function sets below.
    if (/^CTENO_/i.test(key) || /^EXPO_PUBLIC_CTENO_/i.test(key)) continue;
    if (key === 'SECRET_VAULT_DIR' || key === 'FNOX_AGE_KEY' || key === 'FNOX_AGE_KEY_FILE') continue;
    env[key] = value;
  }
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = [binary.binDir, env[pathKey]].filter(Boolean).join(delimiter);
  Object.assign(env, {
    CTENO_ISOLATED_ROOT: layout.root,
    CTENO_APP_DATA_DIR: layout.dataDir,
    CTENO_HOST_ROOT: layout.hostRoot,
    CTENO_ENV: ENV_TAG,
    CTENO_DAEMON_LOG: layout.logFile,
    CTENO_BUILTIN_TOOLS_DIR: join(binary.resourceDir, 'tools'),
    CTENO_BUILTIN_SKILLS_DIR: join(binary.resourceDir, 'skills'),
    CTENO_BUILTIN_AGENTS_DIR: join(binary.resourceDir, 'agents'),
    CTENO_BUILTIN_PLUGINS_DIR: join(binary.resourceDir, 'plugins'),
    CTENO_SDK_MANAGED: '1',
  });
  // No account: this daemon is never logged in, so it has no cloud identity,
  // no relay and no machine registration. A server URL inherited from a
  // Cteno app was stripped above; pass one in `extra` only if you mean it.
  Object.assign(env, extra);
  return env;
}

/**
 * Attach to the SDK's daemon for `home`, starting it if needed.
 *
 * Never connects to, inspects, or reuses the desktop app's daemon.
 */
/**
 * Usable bytes of a Unix socket path (`sun_path` minus its NUL): 103 on macOS,
 * 107 on Linux. `null` where the endpoint is not a filesystem path (Windows).
 */
export function socketPathLimit(platform: NodeJS.Platform = osPlatform()): number | null {
  if (platform === 'win32') return null;
  return platform === 'darwin' || platform.endsWith('bsd') ? 103 : 107;
}

/** Throw CONFIG when the daemon could never bind `layout.endpoint`. */
export function assertEndpointBindable(layout: InstanceLayout, platform: NodeJS.Platform = osPlatform()): void {
  const limit = socketPathLimit(platform);
  if (limit === null) return;
  const bytes = Buffer.byteLength(layout.endpoint);
  if (bytes > limit) {
    throw new SdkError('CONFIG',
      `daemon home too long: socket path ${layout.endpoint} is ${bytes} bytes, max ${limit} on ${platform}; use a shorter daemon home`);
  }
}

/** Prefix of the line a daemon prints when it exits on a fatal startup error. */
export const DAEMON_FATAL_PREFIX = 'CTENO_DAEMON_FATAL';

export async function ensureDaemon(options: DaemonOptions = {}): Promise<DaemonHandle> {
  const layout = instanceLayout(options.home);
  // Fail in milliseconds, not after a start timeout: a path the kernel cannot
  // bind means the daemon would start and never be reachable.
  assertEndpointBindable(layout);
  const startTimeoutMs = options.startTimeoutMs ?? 60_000;
  let deadline = Date.now() + startTimeoutMs;
  const probeBudget = () => Math.min(1500, Math.max(50, deadline - Date.now()));
  const locks = [join(layout.hostRoot, 'host.lock'), join(layout.dataDir, 'host.owner.lock')];

  const running = await probeEndpoint(layout.endpoint, probeBudget(), { signal: options.signal });
  let binary: DaemonBinary | null = null;
  if (running.status !== 'unreachable') {
    // Upgrade: a daemon left behind by an older SDK version is replaced by
    // the bundled one. Sessions and data persist on disk; clients attached
    // to the old process reconnect on their next open().
    try { binary = resolveDaemonBinary(); } catch { binary = null; }
    const keep = process.env.CTENO_SDK_KEEP_DAEMON === '1';
    if (!keep && binary && needsUpgrade(running.version, binary.version)) {
      await stopDaemon({ home: options.home });
      deadline = Date.now() + startTimeoutMs;
    } else {
      // Attach path: wait until the running daemon finishes startup (Track A +
      // Track B), fail fast on startupError, or fall through to spawn if an
      // ending daemon exits while we wait.
      let attached: ProbeResult = running;
      let sawEnding = attached.status === 'not-ready' && attached.ending;
      let lastReason = attached.status === 'not-ready' ? attached.reason : '';
      while (true) {
        if (attached.status === 'ready') {
          return { layout, binary: null, started: false, pid: null, version: attached.version };
        }
        if (attached.status === 'failed') {
          throw new SdkError('TRANSPORT', `The Cteno daemon at ${layout.endpoint} failed during startup: ${attached.error}`);
        }
        if (attached.status === 'unreachable') {
          // If the daemon was shutting down (`ping.ending=true`), wait briefly
          // for its host lock to release before spawning a replacement.
          while (sawEnding && locks.some(lockHeld) && Date.now() < deadline) {
            if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon start cancelled');
            await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
          }
          break;
        }
        lastReason = attached.reason;
        sawEnding = sawEnding || attached.ending;
        if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon start cancelled');
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new SdkError('TIMEOUT',
            `The Cteno daemon at ${layout.endpoint} did not become ready within ${startTimeoutMs}ms (last state: ${lastReason})`);
        }
        await sleep(Math.min(50, remaining));
        if (Date.now() >= deadline) {
          throw new SdkError('TIMEOUT',
            `The Cteno daemon at ${layout.endpoint} did not become ready within ${startTimeoutMs}ms (last state: ${lastReason})`);
        }
        attached = await probeEndpoint(layout.endpoint, probeBudget(), { signal: options.signal });
      }
    }
  }

  binary ??= resolveDaemonBinary();
  for (const dir of [layout.dataDir, layout.hostRoot, dirname(layout.logFile)]) mkdirSync(dir, { recursive: true });
  // Nothing answers, so a lock whose pid is dead is stale (a daemon that
  // exited without cleanup). Older daemons cannot always tell on their own
  // (no `ps` in minimal containers), so clear it here.
  for (const lock of locks) {
    if (existsSync(lock) && !lockHeld(lock)) rmSync(lock, { force: true });
  }
  // Rotate a runaway log before handing it to a new process; the daemon also
  // caps the file it is told about (CTENO_DAEMON_LOG).
  const log = openSync(layout.logFile, 'a');
  // Only what THIS spawn writes explains its failure; older runs share the file.
  const logStart = fstatSync(log).size;
  let child;
  try {
    child = spawn(binary.path, ['serve'], {
      env: daemonEnvironment(layout, binary, process.env, {
        ...(options.tenancy ? tenancyEnvironment(options.tenancy) : {}),
        ...options.env,
      }),
      cwd: layout.root,
      detached: true,
      stdio: ['ignore', log, log],
      windowsHide: true,
    });
  } finally {
    closeSync(log);
  }
  let exited: { code: number | null; signal: string | null } | null = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  child.once('error', () => { exited = { code: null, signal: 'spawn-error' }; });
  child.unref();

  let lastReason = 'socket unreachable';
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon start cancelled');
    const res = await probeEndpoint(layout.endpoint, probeBudget(), { signal: options.signal });
    if (res.status === 'ready') {
      // `exited` set here means we lost a start race and the winner became ready.
      return { layout, binary, started: exited === null, pid: exited === null ? child.pid ?? null : null, version: res.version ?? binary.version };
    }
    if (res.status === 'failed') {
      throw new SdkError('TRANSPORT',
        `The bundled Cteno daemon failed during startup: ${res.error}. Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
    }
    lastReason = res.reason;
    const fatal = fatalLine(layout.logFile, logStart);
    if (fatal) {
      // The daemon said why it cannot serve; a concurrent winner is not
      // coming either (same endpoint), so do not wait for one.
      throw new SdkError('TRANSPORT',
        `The bundled Cteno daemon failed to start: ${fatal}${exited ? ` (${describeExit(exited)})` : ''}. Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
    }
    if (exited) {
      // Lost the host-lock race to a concurrent open() (or to a daemon still
      // shutting down): wait up to 15s for a winner to answer; once a live
      // booting winner is seen (`not-ready` and `!ending`), honor the full
      // `startTimeoutMs` (`deadline`) and report TIMEOUT if it never finishes.
      let sawBootingWinner = res.status === 'not-ready' && !res.ending;
      let deadlineForWinner = sawBootingWinner ? deadline : Math.min(deadline, Date.now() + 15_000);
      while (Date.now() < deadlineForWinner) {
        if (options.signal?.aborted) throw new SdkError('CANCELLED', 'Daemon start cancelled');
        const winnerRes = await probeEndpoint(layout.endpoint, Math.min(1500, Math.max(50, deadlineForWinner - Date.now())), { signal: options.signal });
        if (winnerRes.status === 'ready') return { layout, binary, started: false, pid: null, version: winnerRes.version };
        if (winnerRes.status === 'failed') {
          throw new SdkError('TRANSPORT',
            `The bundled Cteno daemon failed during startup: ${winnerRes.error}. Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
        }
        if (winnerRes.status === 'not-ready' && !winnerRes.ending) {
          sawBootingWinner = true;
          deadlineForWinner = deadline;
        }
        lastReason = winnerRes.reason;
        const remaining = deadlineForWinner - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(50, remaining));
      }
      if (sawBootingWinner && Date.now() >= deadline) {
        throw new SdkError('TIMEOUT',
          `The bundled Cteno daemon did not become ready within ${startTimeoutMs}ms (last state: ${lastReason}). Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
      }
      throw new SdkError('TRANSPORT',
        `The bundled Cteno daemon exited during startup (${describeExit(exited)}; last state: ${lastReason}). Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(res.status === 'not-ready' ? 50 : 100, remaining));
  }
  throw new SdkError('TIMEOUT',
    `The bundled Cteno daemon did not become ready within ${startTimeoutMs}ms (last state: ${lastReason}). Log: ${layout.logFile}\n${startupLog(layout.logFile, logStart)}`);
}

/** Ask the SDK's daemon for `home` to exit. Resolves false when none was running. */
export async function stopDaemon(options: { home?: string; timeoutMs?: number } = {}): Promise<boolean> {
  const layout = instanceLayout(options.home);
  const owner = join(layout.dataDir, 'host.owner.lock');
  // `.next`: during an account switch the locks are free, but the daemon comes back.
  const locks = [join(layout.hostRoot, 'host.lock'), owner, `${owner}.next`];
  const ask = async (): Promise<boolean> => {
    let transport;
    try {
      transport = await connectNodeIpc(layout.endpoint, { timeoutMs: 1500 });
    } catch {
      return false;
    }
    try {
      await transport.request('__rpc.shutdown', { reason: 'cteno-sdk stopDaemon' }, { timeoutMs: 5000 });
    } catch { /* The daemon may close the connection as it exits. */ } finally {
      transport.close();
    }
    return true;
  };
  if (!(await ask()) && !locks.some(lockHeld)) return false;
  // Stopped means the PROCESS is gone, not just the socket: after closing the
  // socket the daemon still drains subprocesses while holding its host lock,
  // and a daemon started in that window would lose the lock and exit.
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  let asked = Date.now();
  while (Date.now() < deadline) {
    if (!(await socketAnswers(layout.endpoint, 500)) && !locks.some(lockHeld)) return true;
    await sleep(200);
    // The request can have met a daemon that was just handing over to its next self.
    if (Date.now() - asked >= 1000) {
      await ask();
      asked = Date.now();
    }
  }
  throw new SdkError('TIMEOUT', `The SDK daemon at ${layout.endpoint} did not stop`);
}

/** Is `host.lock` held by a live process? A stale file (dead pid) is not held. */
export function lockHeld(lockPath: string): boolean {
  let pid: number;
  try { pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10); } catch { return false; }
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  // A zombie (exited, not yet reaped by its parent) is not a lock holder.
  try {
    const state = readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop()!.trim().split(/\s+/)[0];
    return state !== 'Z' && state !== 'X';
  } catch { return true; }
}

function describeExit(exit: { code: number | null; signal: string | null }): string {
  return exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code}`;
}

/** Log text written since byte `start` (this spawn's output). */
function logSince(path: string, start: number): string {
  try {
    const all = readFileSync(path);
    return all.subarray(Math.min(start, all.length)).toString('utf8');
  } catch { return ''; }
}

function fatalLine(path: string, start: number): string | null {
  const line = logSince(path, start).split(/\r?\n/).find(l => l.includes(DAEMON_FATAL_PREFIX));
  return line ? line.slice(line.indexOf(DAEMON_FATAL_PREFIX)).trim() : null;
}

/**
 * This spawn's log for an error message: fatal/error lines first (they are
 * easily pushed out of a plain tail by later startup chatter), then the tail.
 */
export function startupLog(path: string, start: number, bytes = 2000): string {
  const text = logSince(path, start);
  if (!text) return logTail(path, bytes);
  const important = text.split(/\r?\n/)
    .filter(l => l.includes(DAEMON_FATAL_PREFIX) || /\b(ERROR|FATAL)\b/.test(l) || /Failed to bind/.test(l))
    .slice(-20);
  const tail = text.slice(Math.max(0, text.length - bytes));
  return important.length ? `Errors:\n${important.join('\n')}\n--- log tail ---\n${tail}` : tail;
}

function logTail(path: string, bytes = 2000): string {
  try {
    const size = statSync(path).size;
    const text = readFileSync(path, 'utf8');
    return text.slice(Math.max(0, text.length - bytes)) || `(log empty, ${size} bytes)`;
  } catch {
    return '(no log)';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
